// Mes BD : bibliothèque + lecteur CBZ, 100 % dans le navigateur.
// Les fichiers CBZ sont stockés sur l'appareil (IndexedDB) : rien n'est envoyé sur internet.

/* ================= Petits outils ================= */
const $ = s => document.querySelector(s);
const el = (tag, attrs = {}, ...kids) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (k === "class") n.className = v;
    else if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
    else if (v !== false && v != null) n.setAttribute(k, v);
  }
  n.append(...kids.flat().filter(k => k != null && k !== false));
  return n;
};
const fmtSize = n => n >= 1073741824 ? (n / 1073741824).toFixed(1) + " Go" : Math.max(1, Math.round(n / 1048576)) + " Mo";
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));

let toastTimer;
function toast(msg, sticky) {
  const t = $("#toast");
  t.textContent = msg; t.classList.add("on");
  clearTimeout(toastTimer);
  if (!sticky) toastTimer = setTimeout(() => t.classList.remove("on"), 3500);
}

/* ================= Stockage (IndexedDB) ================= */
// "books" = fiche de chaque BD (titre, couverture, progression) ; "files" = le fichier CBZ lui-même.
const DB = (() => {
  let db;
  const open = () => db ? Promise.resolve(db) : new Promise((res, rej) => {
    const r = indexedDB.open("mes-bd", 1);
    r.onupgradeneeded = () => { r.result.createObjectStore("books", { keyPath: "id" }); r.result.createObjectStore("files"); };
    r.onsuccess = () => { db = r.result; res(db); };
    r.onerror = () => rej(r.error);
  });
  const run = (stores, mode, fn) => open().then(d => new Promise((res, rej) => {
    const t = d.transaction(stores, mode);
    const r = fn(t);
    t.oncomplete = () => res(r && "result" in r ? r.result : undefined);
    t.onerror = t.onabort = () => rej(t.error);
  }));
  return {
    all: store => run(store, "readonly", t => t.objectStore(store).getAll()),
    get: (store, id) => run(store, "readonly", t => t.objectStore(store).get(id)),
    putBook: (book, file) => run(file ? ["books", "files"] : "books", "readwrite", t => {
      if (file) t.objectStore("files").put(file, book.id);
      return t.objectStore("books").put(book);
    }),
    removeFile: id => run("files", "readwrite", t => t.objectStore("files").delete(id)),
    remove: id => run(["books", "files"], "readwrite", t => {
      t.objectStore("files").delete(id);
      return t.objectStore("books").delete(id);
    }),
  };
})();

/* ================= Local + cloud ================= */
// Les BD "cloud" (b.cloud) vivent sur ton stockage privé ; les autres sont sur cet appareil.
let cloudBooks = [];
async function loadBooks() {
  const local = await DB.all("books");
  cloudBooks = [];
  if (Cloud.on()) {
    try { cloudBooks = await Cloud.library(); } catch (e) { toast("☁ " + e.message); }
  }
  return [...local, ...cloudBooks];
}
// Enregistre une fiche (titre / dossier / progression) au bon endroit.
async function persist(b, progressOnly) {
  if (!b.cloud) return DB.putBook(b);
  const prog = b.lastReadAt ? { page: b.page, frac: b.frac || 0, lastReadAt: b.lastReadAt } : null;
  if (progressOnly) return Cloud.progress(b.id, prog);
  await Cloud.patch(b.id, { title: b.title, folder: b.folder || null });
  await Cloud.progress(b.id, prog);
}
const persistAll = async (list) => { for (const b of list) await persist(b); };
const removeBook = b => b.cloud ? Cloud.remove(b.id) : DB.remove(b.id);
const guard = fn => async (...a) => { try { return await fn(...a); } catch (e) { toast(e.message || String(e)); } };

/* ================= Lecture des CBZ ================= */
const IMG_TYPES = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp",
                    gif: "image/gif", avif: "image/avif", bmp: "image/bmp" };
const extOf = n => (n.split(".").pop() || "").toLowerCase();
const mimeOf = n => IMG_TYPES[extOf(n)] || "image/jpeg";

// Garde les images, ignore les dossiers/fichiers cachés (__MACOSX, .DS_Store…), trie 1,2,10 dans l'ordre naturel.
function listPages(entries) {
  return entries
    .filter(e => IMG_TYPES[extOf(e.name)] && !/(^|\/)(__MACOSX|\.)/.test(e.name) && !e.name.endsWith("/"))
    .sort((a, b) => collator.compare(a.name, b.name));
}

async function makeCover(blob) {
  try {
    const bmp = await createImageBitmap(blob);
    const w = Math.min(360, bmp.width), h = Math.round(bmp.height * w / bmp.width);
    const c = document.createElement("canvas"); c.width = w; c.height = h;
    c.getContext("2d").drawImage(bmp, 0, 0, w, h);
    const ratio = bmp.width / bmp.height;
    bmp.close && bmp.close();
    const cover = await new Promise(r => c.toBlob(r, "image/jpeg", 0.82));
    return { cover, ratio };
  } catch { return { cover: null, ratio: null }; }
}

async function importOne(file) {
  if (/\.(cbr|rar|cb7|7z|pdf|epub)$/i.test(file.name))
    throw new Error("format non géré (seulement .cbz / .zip). Convertis-le en CBZ.");
  const zip = await Zip.open(file);
  const pages = listPages(zip.entries);
  if (!pages.length) throw new Error("aucune image trouvée dans l'archive.");
  const dest = Cloud.on() && (Cloud.cfg().dest || "cloud") === "cloud" ? "cloud" : "local";
  const existing = dest === "cloud" ? (await Cloud.library()) : await DB.all("books");
  const same = existing.find(b => b.fileName === file.name && b.size === file.size);
  if (same && same.offloaded) { same.offloaded = false; await DB.putBook(same, file); return same; } // BD libérée : on remet le fichier
  if (same) throw new Error("déjà dans la bibliothèque.");
  if (dest === "local" && navigator.storage && navigator.storage.estimate) {
    const { usage, quota } = await navigator.storage.estimate();
    if (quota && quota - usage < file.size * 1.05)
      throw new Error(`plus assez de place (${fmtSize(Math.max(0, quota - usage))} libres). Libère de l'espace avec « ⋯ » sur d'autres BD.`);
  }
  const { cover, ratio } = await makeCover(await zip.read(pages[0], mimeOf(pages[0].name)));
  const cloud = dest === "cloud";
  const book = {
    id: uid(), title: file.name.replace(/\.(cbz|zip)$/i, ""), fileName: file.name, size: file.size,
    pages: pages.length, cover, ratios: ratio ? [ratio] : [],
    addedAt: Date.now(), lastReadAt: null, page: 0, frac: 0, folder: null,
  };
  const t = book.title.toLowerCase();
  const f = [...new Set(existing.map(b => b.folder).filter(Boolean))]
    .filter(n => t.startsWith(n.toLowerCase())).sort((a, b) => b.length - a.length)[0];
  if (f) book.folder = f;
  if (cloud) {
    const meta = { id: book.id, title: book.title, fileName: book.fileName, size: book.size, pages: book.pages, folder: book.folder, addedAt: book.addedAt };
    await Cloud.upload(file, meta, book.cover, book.ratios, p => toast(`Envoi vers le cloud « ${file.name} » : ${Math.round(p * 100)} %`, true));
    return book;
  }
  await DB.putBook(book, file);
  return book;
}

async function importFiles(files) {
  files = [...files];
  if (!files.length) return;
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist(); // évite que le navigateur efface les BD
  let ok = 0;
  for (const f of files) {
    toast(`Import de « ${f.name} »…`, true);
    try { await importOne(f); ok++; }
    catch (e) {
      const msg = e && e.name === "QuotaExceededError" ? "plus assez de place sur l'appareil." : (e.message || e);
      toast(`${f.name} : ${msg}`); await new Promise(r => setTimeout(r, 2500)); }
  }
  if (ok) toast(ok === 1 ? "BD ajoutée ✓" : `${ok} BD ajoutées ✓`);
  else $("#toast").classList.remove("on");
  if (!location.hash.startsWith("#/read/")) renderLibrary(++routeToken);
}

/* ================= Écran : bibliothèque ================= */
let urls = [];
const objUrl = b => { const u = URL.createObjectURL(b); urls.push(u); return u; };
const freeUrls = () => { urls.forEach(u => URL.revokeObjectURL(u)); urls = []; };
let query = "";
let moreObs = null;
let libScroll = 0;

const pctOf = b => {
  if (!b.lastReadAt) return 0;
  return clamp(Math.round(((b.page + (b.frac || 0)) / b.pages) * 100), 1, 100);
};

function card(b) {
  const pct = pctOf(b);
  return el("div", { class: "cardw" },
    el("a", { class: "card" + (b.offloaded ? " off" : ""), href: "#/read/" + encodeURIComponent(b.id),
        onclick: b.offloaded ? e => {
          e.preventDefault(); toast(`BD libérée : choisis à nouveau le fichier « ${b.fileName} » pour la relire.`);
          $("#picker").click();
        } : null },
      el("div", { class: "cover" },
        b.cloud ? el("img", { src: b.coverUrl, alt: "", loading: "lazy" }) : b.cover ? el("img", { src: objUrl(b.cover), alt: "", loading: "lazy" }) : "📖",
        b.cloud ? el("span", { class: "badge" }, "☁") : null,
        b.offloaded ? el("span", { class: "badge" }, "☁ libérée") : null,
        pct ? el("div", { class: "bar" }, el("i", { style: `width:${pct}%` })) : null),
      el("div", { class: "ttl" }, b.title),
      el("div", { class: "sub" }, `${b.pages} p. · ${fmtSize(b.size)}` + (pct >= 98 ? " · lu ✓" : pct ? ` · ${pct}%` : ""))),
    el("button", { class: "more", "aria-label": "Options", onclick: () => menu(b) }, "⋯"));
}

function menu(b) {
  const d = el("dialog", { class: "sheet" }, el("h3", {}, b.title));
  const add = (label, fn, cls) => d.append(el("button", { class: cls || "", onclick: async () => { d.close(); try { await fn(); } catch (e) { toast(e.message || String(e)); } } }, label));
  add("✏️  Renommer", async () => {
    const t = prompt("Nouveau titre :", b.title);
    if (t && t.trim()) { b.title = t.trim(); await persist(b); renderLibrary(++routeToken); }
  });
  add("📁  Ranger dans un dossier…", () => pickFolder(b));
  if (b.folder) add("⤴  Sortir du dossier", async () => { b.folder = null; await persist(b); renderLibrary(++routeToken); });
  if (b.lastReadAt) add("↺  Marquer comme non lu", async () => {
    b.lastReadAt = null; b.page = 0; b.frac = 0; await persist(b); renderLibrary(++routeToken);
  });
  if (!b.offloaded && !b.cloud) add("☁️  Libérer l'espace (garde la BD dans la liste)", async () => {
    if (confirm(`Supprimer le fichier de « ${b.title} » (${fmtSize(b.size)}) ? Elle reste dans la liste avec sa progression ; il faudra remettre le fichier pour la relire.`)) {
      b.offloaded = true; await DB.putBook(b); await DB.removeFile(b.id); renderLibrary(++routeToken);
    }
  });
  add(b.cloud ? "🗑  Supprimer du cloud" : "🗑  Supprimer de l'appareil", async () => {
    if (confirm(`Supprimer « ${b.title} » ?`)) { await removeBook(b); renderLibrary(++routeToken); }
  }, "danger");
  add("Annuler", () => {});
  d.addEventListener("close", () => d.remove());
  d.addEventListener("click", e => { if (e.target === d) d.close(); });
  document.body.append(d); d.showModal();
}

function settings() {
  const c = Cloud.cfg() || {};
  const url = el("input", { class: "search", type: "url", placeholder: "Adresse du cloud (https://….workers.dev)", value: c.url || "", autocapitalize: "off" });
  const pw = el("input", { class: "search", type: "password", placeholder: "Mot de passe du cloud", value: c.pw || "" });
  const dest = el("select", { class: "search" }, el("option", { value: "cloud" }, "Nouvelles BD → cloud ☁"), el("option", { value: "local" }, "Nouvelles BD → cet appareil 📱"));
  dest.value = c.dest || "cloud";
  const d = el("dialog", { class: "sheet" }, el("h3", {}, "☁ Cloud privé (lire sur tous tes appareils, PC éteint)"), url, pw, dest);
  const add = (label, fn, cls) => d.append(el("button", { class: cls || "", onclick: fn }, label));
  add("✅  Tester et enregistrer", async () => {
    const n = { url: url.value.trim().replace(/\/+$/, ""), pw: pw.value, dest: dest.value };
    if (!n.url || !n.pw) return toast("Renseigne l'adresse et le mot de passe.");
    try { await Cloud.test(n);  } catch (e) { return toast(e.message); }
    Cloud.set(n); d.close(); toast("Cloud connecté ✓"); renderLibrary(++routeToken);
  });
  if (Cloud.on()) {
    add("📲  Copier le lien pour configurer le téléphone", async () => {
      const l = Cloud.linkFor(Cloud.cfg());
      try { await navigator.clipboard.writeText(l); toast("Lien copié : ouvre-le sur ton téléphone (il contient ton mot de passe, ne le partage pas)."); }
      catch { prompt("Copie ce lien et ouvre-le sur ton téléphone :", l); }
    });
    add("Déconnecter le cloud", () => { Cloud.set(null); d.close(); renderLibrary(++routeToken); }, "danger");
  }
  add("Fermer", () => d.close());
  d.addEventListener("close", () => d.remove());
  document.body.append(d); d.showModal();
}

async function pickFolder(b) {
  const names = [...new Set((await loadBooks()).map(x => x.folder).filter(Boolean))].sort(collator.compare);
  const d = el("dialog", { class: "sheet" }, el("h3", {}, `Ranger « ${b.title} » dans…`));
  const move = async name => { d.close(); b.folder = name; try { await persist(b); } catch (e) { toast(e.message); } renderLibrary(++routeToken); };
  names.filter(n => n !== b.folder).forEach(n => d.append(el("button", { onclick: () => move(n) }, "📁  " + n)));
  d.append(el("button", { onclick: () => {
    const n = prompt("Nom du nouveau dossier (ex : Spirou) :", b.title.replace(/[\s_-]+(?:tome|vol(?:ume)?|t)?[\s._-]*\d+.*$/i, "").trim());
    if (n && n.trim()) move(n.trim());
  } }, "➕  Nouveau dossier…"), el("button", { onclick: () => d.close() }, "Annuler"));
  d.addEventListener("close", () => d.remove());
  d.addEventListener("click", e => { if (e.target === d) d.close(); });
  document.body.append(d); d.showModal();
}

function folderMenu(name, list) {
  const d = el("dialog", { class: "sheet" }, el("h3", {}, "📁 " + name));
  const add = (label, fn, cls) => d.append(el("button", { class: cls || "", onclick: async () => { d.close(); try { await fn(); } catch (e) { toast(e.message || String(e)); } } }, label));
  add("✏️  Renommer le dossier", async () => {
    const t = prompt("Nouveau nom :", name);
    if (t && t.trim() && t.trim() !== name) {
      for (const b of list) { b.folder = t.trim(); await persist(b); }
      renderLibrary(++routeToken);
    }
  });
  add("📤  Vider le dossier (les BD sont conservées)", async () => {
    if (confirm(`Sortir les ${list.length} BD du dossier « ${name} » ? Elles restent dans la bibliothèque.`)) {
      for (const b of list) { b.folder = null; await persist(b); }
      if (location.hash.startsWith("#/f/")) location.hash = "#/"; else renderLibrary(++routeToken);
    }
  });
  add("Annuler", () => {});
  d.addEventListener("close", () => d.remove());
  d.addEventListener("click", e => { if (e.target === d) d.close(); });
  document.body.append(d); d.showModal();
}

function folderCard(name, list) {
  const first = [...list].sort((a, b) => collator.compare(a.title, b.title)).find(b => b.cover || b.cloud);
  const read = list.filter(b => pctOf(b) >= 98).length;
  return el("div", { class: "cardw folder" },
    el("a", { class: "card", href: "#/f/" + encodeURIComponent(name) },
      el("div", { class: "cover" }, first ? el("img", { src: first.cloud ? first.coverUrl : objUrl(first.cover), alt: "", loading: "lazy" }) : "📁",
        el("span", { class: "badge" }, "📁 " + list.length)),
      el("div", { class: "ttl" }, name),
      el("div", { class: "sub" }, `${list.length} BD` + (read ? ` · ${read} lue${read > 1 ? "s" : ""}` : ""))),
    el("button", { class: "more", "aria-label": "Options", onclick: () => folderMenu(name, list) }, "⋯"));
}

async function renderLibrary(token) {
  const books = await loadBooks();
  if (token !== routeToken) return;
  document.body.classList.remove("reading");
  freeUrls();
  const app = $("#app"); app.replaceChildren();
  app.className = "lib";

  const pick = () => $("#picker").click();
  const hashFolder = (location.hash.match(/^#\/f\/(.+)$/) || [])[1];
  if (hashFolder && !books.some(b => b.folder === decodeURIComponent(hashFolder))) { location.hash = "#/"; return; }
  const fm = location.hash.match(/^#\/f\/(.+)$/);
  const folder = fm ? decodeURIComponent(fm[1]) : null;
  app.append(el("div", { class: "lib-head" },
    folder ? el("button", { class: "ibtn", "aria-label": "Retour", onclick: () => (location.hash = "#/") }, "←") : null,
    el("h1", {}, folder ? "📁 " + folder : "📚 Mes BD"),
    el("button", { class: "ibtn", "aria-label": "Réglages", onclick: settings }, Cloud.on() ? "☁⚙" : "⚙"),
    el("button", { class: "btn", onclick: pick }, "+ Ajouter")));

  if (!books.length) {
    app.append(el("div", { class: "empty" }, el("div", { class: "big" }, "📖"),
      el("p", {}, "Ta bibliothèque est vide.", el("br"), "Ajoute un fichier .cbz (ou glisse-le ici sur ordinateur)."),
      el("button", { class: "btn", onclick: pick }, "Ajouter une BD")));
  } else {
    const search = el("input", { class: "search", type: "search", placeholder: "Rechercher…", value: query,
      oninput: e => { query = e.target.value; drawGrid(); } });
    const recentBox = el("div"), gridBox = el("div");
    app.append(search, recentBox, gridBox);

    const recent = folder ? [] : books.filter(b => b.lastReadAt).sort((a, b) => b.lastReadAt - a.lastReadAt).slice(0, 12);
    if (recent.length) recentBox.append(el("h2", {}, "Dernières lectures"), el("div", { class: "row" }, recent.map(card)));

    function drawGrid() {
      const q = query.trim().toLowerCase();
      const byTitle = (a, b) => collator.compare(a.title, b.title);
      let cards, count;
      if (q) { // recherche : dans toutes les BD, dossiers compris
        const list = books.filter(b => b.title.toLowerCase().includes(q) || (b.folder || "").toLowerCase().includes(q)).sort(byTitle);
        cards = list.map(card); count = list.length;
      } else if (folder) {
        const list = books.filter(b => b.folder === folder).sort(byTitle);
        cards = list.map(card); count = list.length;
      } else {
        const groups = new Map();
        books.filter(b => b.folder).forEach(b => groups.set(b.folder, [...(groups.get(b.folder) || []), b]));
        const loose = books.filter(b => !b.folder);
        const all = [...[...groups].map(([n, l]) => ({ t: n, c: folderCard(n, l) })), ...loose.map(b => ({ t: b.title, c: card(b) }))];
        cards = all.sort((a, b) => collator.compare(a.t, b.t)).map(x => x.c); count = all.length;
      }
      const grid = el("div", { class: "grid" });
      gridBox.replaceChildren(el("h2", {}, folder && !q ? `${count} BD` : `Bibliothèque (${count})`),
        count ? grid : el("p", { class: "sub" }, folder && !q ? "Dossier vide." : "Aucun résultat."));
      // Affichage par paquets de 60 : la liste reste fluide même avec des milliers de BD.
      if (moreObs) moreObs.disconnect();
      let shown = 0;
      const sentinel = el("div", { style: "height:1px;grid-column:1/-1" });
      const showMore = () => {
        grid.append(...cards.slice(shown, shown + 60)); shown += 60;
        sentinel.remove();
        if (shown < cards.length) { grid.append(sentinel); moreObs.observe(sentinel); }
      };
      moreObs = new IntersectionObserver(es => es.some(e => e.isIntersecting) && showMore(), { rootMargin: "800px 0px" });
      if (count) showMore();
    }
    drawGrid();
    const foot = el("div", { class: "foot" }, "Tes BD restent sur cet appareil, rien n'est envoyé en ligne.");
    app.append(foot);
    if (navigator.storage && navigator.storage.estimate) navigator.storage.estimate().then(s => {
      if (!s.quota) return;
      const used = books.reduce((n, b) => n + (b.offloaded ? 0 : b.size), 0), pct = Math.min(100, Math.round(s.usage / s.quota * 100));
      foot.prepend(el("div", { class: "store" + (pct > 80 ? " warn" : "") },
        el("div", { class: "meter" }, el("i", { style: `width:${Math.max(1, pct)}%` })),
        `${fmtSize(used)} de BD · ${fmtSize(Math.max(0, s.quota - s.usage))} encore libres` + (pct > 80 ? " ⚠ presque plein" : "")));
    });
  }
  window.scrollTo(0, libScroll);
}

/* ================= Écran : lecteur ================= */
const WIDTHS = [["Étroit", "700px"], ["Moyen", "1000px"], ["Large", "100%"]];

async function openReader(id, token) {
  let book = await DB.get("books", id), file = book && await DB.get("files", id);
  if (!book && Cloud.on()) {
    try {
      book = (cloudBooks.length ? cloudBooks : await Cloud.library()).find(x => x.id === id);
      if (book) { file = Cloud.remoteFile(id, book.size); book.ratios = await Cloud.getRatios(id).catch(() => []); }
    } catch (e) { toast("☁ " + e.message); }
  }
  if (token !== routeToken) return;
  if (!book || !file) { location.hash = "#/"; return; }
  let zip, pages;
  try { zip = await Zip.open(file); pages = listPages(zip.entries); }
  catch (e) { toast(e.message); location.hash = "#/"; return; }
  if (token !== routeToken) return;

  freeUrls();
  document.body.classList.add("reading");
  const app = $("#app"); app.replaceChildren(); app.className = "reader";
  let widthIdx = clamp(+localStorage.getItem("bd-width") || 1, 0, 2);
  const applyWidth = () => app.style.setProperty("--maxw", WIDTHS[widthIdx][1]);
  applyWidth();

  /* --- structure --- */
  const wrap = el("div", { class: "pages" });
  const items = pages.map((en, i) => {
    const w = el("div", { class: "page" });
    if (book.ratios[i]) w.style.setProperty("--r", book.ratios[i]);
    wrap.append(w);
    return { i, en, w, url: null, loading: false, want: false };
  });
  const first = book.ratios.find(Boolean);
  if (first) wrap.style.setProperty("--def", first);

  const title = el("div", { class: "t" }, book.title);
  const widthBtn = el("button", { class: "ibtn", title: "Largeur des pages", onclick: () => {
    widthIdx = (widthIdx + 1) % 3; localStorage.setItem("bd-width", widthIdx); applyWidth();
    widthBtn.textContent = "↔ " + WIDTHS[widthIdx][0]; toast("Largeur : " + WIDTHS[widthIdx][0]);
  } }, "↔ " + WIDTHS[widthIdx][0]);
  const top = el("div", { class: "topbar" }, el("button", { class: "ibtn", "aria-label": "Retour", onclick: () => history.length > 1 ? history.back() : (location.hash = "#/") }, "←"), title, widthBtn);
  const slider = el("input", { type: "range", min: 1, max: pages.length, value: 1, "aria-label": "Page" });
  const counter = el("div", { class: "n" }, `1 / ${pages.length}`);
  const bot = el("div", { class: "botbar" }, slider, counter);
  app.append(top, wrap, bot);

  /* --- chargement paresseux des pages --- */
  let closed = false, cur = 0, active = 0;
  const queue = [];
  const pump = () => {
    while (active < 3 && queue.length) {
      queue.sort((a, b) => Math.abs(a.i - cur) - Math.abs(b.i - cur));
      const it = queue.shift();
      if (!it.want || it.url) { it.loading = false; continue; }
      active++;
      fetchPage(it).finally(() => { active--; it.loading = false; pump(); });
    }
  };
  async function fetchPage(it) {
    try {
      const blob = await zip.read(it.en, mimeOf(it.en.name));
      if (closed || !it.want) return;
      const img = new Image();
      img.decoding = "async"; img.alt = "";
      img.onload = () => {
        const r = img.naturalWidth / img.naturalHeight;
        if (r && book.ratios[it.i] !== r) { book.ratios[it.i] = r; dirty = true; it.w.style.setProperty("--r", r); }
        if (r && !wrap.style.getPropertyValue("--def")) wrap.style.setProperty("--def", r);
      };
      it.url = URL.createObjectURL(blob);
      img.src = it.url;
      it.w.append(img);
    } catch { it.w.classList.add("err"); }
  }
  function unload(it) {
    it.want = false;
    if (it.url) { URL.revokeObjectURL(it.url); it.url = null; it.w.replaceChildren(); }
  }
  const loadObs = new IntersectionObserver(es => es.forEach(e => {
    if (!e.isIntersecting) return;
    const it = items[+e.target.dataset.i];
    it.want = true;
    if (!it.url && !it.loading) { it.loading = true; queue.push(it); }
  }), { rootMargin: "150% 0px" });
  const unloadObs = new IntersectionObserver(es => es.forEach(e => {
    if (!e.isIntersecting) unload(items[+e.target.dataset.i]);
  }), { rootMargin: "600% 0px" });
  items.forEach(it => { it.w.dataset.i = it.i; loadObs.observe(it.w); unloadObs.observe(it.w); });
  const pumpTimer = setInterval(pump, 120);

  /* --- position / sauvegarde --- */
  let dirty = false, saveTimer;
  const posNow = () => {
    const y = scrollY + 8 - wrap.offsetTop;
    let lo = 0, hi = items.length - 1;
    while (lo < hi) { const m = (lo + hi + 1) >> 1; if (items[m].w.offsetTop <= y) lo = m; else hi = m - 1; }
    const w = items[lo].w;
    return { i: lo, f: clamp((y - w.offsetTop) / (w.offsetHeight || 1), 0, 1) };
  };
  const save = () => {
    clearTimeout(saveTimer);
    if (!dirty) return;
    dirty = false;
    persist(book, true).catch(() => {});
    if (book.cloud) Cloud.putRatios(book.id, book.ratios).catch(() => {});
  };
  let lastY = scrollY, ticking = false;
  const onScroll = () => {
    if (ticking) return; ticking = true;
    requestAnimationFrame(() => {
      ticking = false;
      if (closed) return;
      const atEnd = innerHeight + scrollY >= document.documentElement.scrollHeight - 4;
      const p = posNow(), i = atEnd ? pages.length - 1 : p.i, f = p.f;
      cur = i;
      counter.textContent = `${i + 1} / ${pages.length}`; slider.value = i + 1;
      const pg = atEnd ? pages.length - 1 : i, fr = atEnd ? 1 : f;
      if (pg !== book.page || Math.abs(fr - (book.frac || 0)) > 0.02 || !book.lastReadAt) {
        book.page = pg; book.frac = fr; book.lastReadAt = Date.now(); dirty = true;
        clearTimeout(saveTimer); saveTimer = setTimeout(save, 700);
      }
      const dy = scrollY - lastY;
      if (scrollY < 60 || dy < -12) { top.classList.remove("hidden"); bot.classList.remove("hidden"); }
      else if (dy > 12) { top.classList.add("hidden"); bot.classList.add("hidden"); }
      if (Math.abs(dy) > 12) lastY = scrollY;
    });
  };
  const goto = (i, f = 0) => {
    i = clamp(i, 0, items.length - 1);
    const w = items[i].w;
    window.scrollTo(0, wrap.offsetTop + w.offsetTop + f * w.offsetHeight);
  };
  slider.addEventListener("input", () => goto(+slider.value - 1));
  wrap.addEventListener("click", () => { const h = top.classList.toggle("hidden"); bot.classList.toggle("hidden", h); });
  const onKey = e => {
    if (e.target.tagName === "INPUT" && e.target.type !== "range") return;
    if (e.key === "ArrowRight") { goto(posNow().i + 1); e.preventDefault(); }
    else if (e.key === "ArrowLeft") { const p = posNow(); goto(p.f > 0.05 ? p.i : p.i - 1); e.preventDefault(); }
    else if (e.key === "Escape") history.length > 1 ? history.back() : (location.hash = "#/");
  };
  const onHide = () => { if (document.visibilityState === "hidden") save(); };
  addEventListener("scroll", onScroll, { passive: true });
  addEventListener("keydown", onKey);
  document.addEventListener("visibilitychange", onHide);
  addEventListener("pagehide", save);

  closeReader = () => {
    closed = true; save();
    clearInterval(pumpTimer);
    loadObs.disconnect(); unloadObs.disconnect();
    removeEventListener("scroll", onScroll); removeEventListener("keydown", onKey);
    document.removeEventListener("visibilitychange", onHide); removeEventListener("pagehide", save);
    items.forEach(it => it.url && URL.revokeObjectURL(it.url));
    closeReader = () => {};
  };

  // Reprend là où on s'était arrêté (sauf si la BD était terminée : on repart du début).
  const done = book.lastReadAt && book.page >= pages.length - 1 && book.frac > 0.9;
  window.scrollTo(0, 0);
  if (book.lastReadAt && !done) requestAnimationFrame(() => { goto(book.page, book.frac || 0); onScroll(); });
  else onScroll();
}

/* ================= Navigation ================= */
let routeToken = 0;
let closeReader = () => {};
let wasReading = false;

function route() {
  const token = ++routeToken;
  closeReader();
  const su = location.hash.match(/^#\/setup\/(.+)$/);
  if (su) {
    try { const c = Cloud.parseLink(su[1]); Cloud.set({ url: c.url, pw: c.pw, dest: "cloud" }); toast("Cloud connecté ✓"); }
    catch { toast("Lien de configuration invalide."); }
    history.replaceState(null, "", location.pathname + "#/"); // efface le mot de passe de la barre d'adresse
  }
  const m = location.hash.match(/^#\/read\/(.+)$/);
  if (m) {
    if (!wasReading) libScroll = scrollY;
    wasReading = true;
    openReader(decodeURIComponent(m[1]), token);
  } else {
    wasReading = false;
    renderLibrary(token);
  }
}
addEventListener("hashchange", route);

/* ================= Ajout de fichiers ================= */
$("#picker").addEventListener("change", e => { importFiles(e.target.files); e.target.value = ""; });
let dragDepth = 0;
addEventListener("dragenter", e => { if (e.dataTransfer && [...e.dataTransfer.types].includes("Files")) { dragDepth++; $("#drop").classList.add("on"); } });
addEventListener("dragleave", () => { if (--dragDepth <= 0) { dragDepth = 0; $("#drop").classList.remove("on"); } });
addEventListener("dragover", e => e.preventDefault());
addEventListener("drop", e => {
  e.preventDefault(); dragDepth = 0; $("#drop").classList.remove("on");
  if (e.dataTransfer && e.dataTransfer.files.length) importFiles(e.dataTransfer.files);
});

/* ================= Démarrage ================= */
if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js");
route();
