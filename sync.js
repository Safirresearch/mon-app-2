// Synchro automatique de "Mes BD" :
//  1. allège les CBZ (images recompressées en WebP, réduites à 1400 px de large) avant l'envoi dans le cloud ;
//  2. envoie tout seul dans le cloud les BD restées sur l'appareil ;
//  3. rafraîchit la liste quand on revient sur l'app, pour voir ce qui a été ajouté depuis un autre appareil.
(() => {
  const MAXW = 1400, QUALITY = 0.72, SKIP_ABOVE = 3.5 * 1024 ** 3;
  const RECODE = ["jpg", "jpeg", "png", "webp", "bmp"];

  /* ---------- petit écrivain ZIP (sans compression : les images le sont déjà) ---------- */
  const crcTable = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
    return t;
  })();
  const crc32 = u8 => { let c = 0xFFFFFFFF; for (let i = 0; i < u8.length; i++) c = crcTable[(c ^ u8[i]) & 255] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; };

  // files : [{ name, blob, crc, size }] → Blob (ou null si l'archive dépasse les limites du ZIP classique)
  function zipStore(files) {
    if (files.length > 65535) return null;
    const enc = new TextEncoder(), parts = [], cd = [];
    let off = 0;
    for (const f of files) {
      const name = enc.encode(f.name);
      const h = new DataView(new ArrayBuffer(30));
      h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x0800, true);
      h.setUint16(12, 0x21, true);
      h.setUint32(14, f.crc, true); h.setUint32(18, f.size, true); h.setUint32(22, f.size, true);
      h.setUint16(26, name.length, true);
      parts.push(h.buffer, name, f.blob);
      const c = new DataView(new ArrayBuffer(46));
      c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint16(8, 0x0800, true);
      c.setUint16(14, 0x21, true);
      c.setUint32(16, f.crc, true); c.setUint32(20, f.size, true); c.setUint32(24, f.size, true);
      c.setUint16(28, name.length, true); c.setUint32(42, off, true);
      cd.push(c.buffer, name);
      off += 30 + name.length + f.size;
    }
    const cdSize = cd.reduce((n, p) => n + (p.byteLength !== undefined ? p.byteLength : p.length), 0);
    if (off + cdSize > 0xFFFFFFFF - 1024) return null;
    const e = new DataView(new ArrayBuffer(22));
    e.setUint32(0, 0x06054b50, true); e.setUint16(8, files.length, true); e.setUint16(10, files.length, true);
    e.setUint32(12, cdSize, true); e.setUint32(16, off, true);
    return new Blob([...parts, ...cd, e.buffer], { type: "application/vnd.comicbook+zip" });
  }

  /* ---------- allègement ---------- */
  async function slimImage(blob) {
    const bmp = await createImageBitmap(blob);
    const s = Math.min(1, MAXW / bmp.width);
    const w = Math.max(1, Math.round(bmp.width * s)), h = Math.max(1, Math.round(bmp.height * s));
    const c = typeof OffscreenCanvas !== "undefined" ? new OffscreenCanvas(w, h) : Object.assign(document.createElement("canvas"), { width: w, height: h });
    c.getContext("2d").drawImage(bmp, 0, 0, w, h);
    bmp.close && bmp.close();
    const out = c.convertToBlob ? await c.convertToBlob({ type: "image/webp", quality: QUALITY })
                                : await new Promise(r => c.toBlob(r, "image/webp", QUALITY));
    return out && out.type === "image/webp" ? out : null;
  }

  // Renvoie un CBZ plus léger, ou le fichier d'origine si l'allègement échoue ou ne gagne rien.
  async function slim(file, onProgress) {
    if (file.size > SKIP_ABOVE) return file;
    try {
      const zip = await Zip.open(file), pages = listPages(zip.entries);
      if (!pages.length) return file;
      const pad = Math.max(4, String(pages.length).length), out = [];
      for (let i = 0; i < pages.length; i++) {
        const en = pages[i];
        let ext = extOf(en.name), blob = await zip.read(en, mimeOf(en.name));
        if (RECODE.includes(ext)) {
          try {
            const p = await slimImage(blob);
            if (p && p.size < blob.size * 0.9) { blob = p; ext = "webp"; }
          } catch { /* on garde l'image d'origine */ }
        }
        const crc = crc32(new Uint8Array(await blob.arrayBuffer()));
        out.push({ name: String(i + 1).padStart(pad, "0") + "." + ext, blob, crc, size: blob.size });
        onProgress && onProgress((i + 1) / pages.length);
      }
      const z = zipStore(out);
      if (!z || z.size >= file.size * 0.95) return file;
      return new File([z], file.name, { type: file.type, lastModified: file.lastModified });
    } catch { return file; }
  }

  /* ---------- ajout manuel : on allège avant d'envoyer ---------- */
  const origImport = importOne;
  importOne = async function (file) {
    if (Cloud.on() && (Cloud.cfg().dest || "cloud") === "cloud" && /\.(cbz|zip)$/i.test(file.name)) {
      const before = file.size;
      file = await slim(file, p => toast(`Allègement de « ${file.name} » : ${Math.round(p * 100)} %`, true));
      if (file.size < before) toast(`Allégé : ${fmtSize(before)} → ${fmtSize(file.size)}`, true);
    }
    return origImport(file);
  };

  /* ---------- BD restées sur l'appareil → cloud, automatiquement ---------- */
  let busy = false;
  async function migrate() {
    if (busy || !Cloud.on()) return;
    busy = true;
    try {
      const local = (await DB.all("books")).filter(b => !b.offloaded);
      if (!local.length) return;
      let remote;
      try { remote = await Cloud.library(); } catch { return; }
      let n = 0;
      for (const b of local) {
        const file = await DB.get("files", b.id);
        if (!file) continue;
        n++;
        if (!remote.some(r => r.fileName === b.fileName)) {
          const f = await slim(file, p => toast(`Allègement (${n}/${local.length}) « ${b.title} » : ${Math.round(p * 100)} %`, true));
          const meta = { id: b.id, title: b.title, fileName: b.fileName, size: f.size, pages: b.pages, folder: b.folder || null, addedAt: b.addedAt };
          await Cloud.upload(f, meta, b.cover, b.ratios || [], p => toast(`Envoi dans le cloud (${n}/${local.length}) « ${b.title} » : ${Math.round(p * 100)} %`, true));
          if (b.lastReadAt) await Cloud.progress(b.id, { page: b.page, frac: b.frac || 0, lastReadAt: b.lastReadAt });
        }
        await DB.remove(b.id);   // seulement après un envoi réussi
      }
      toast("Tes BD sont toutes dans le cloud ✓");
      if (!location.hash.startsWith("#/read/")) renderLibrary(++routeToken);
    } catch (e) { toast("☁ " + (e.message || e)); }
    finally { busy = false; }
  }

  /* ---------- liste toujours à jour ---------- */
  const refresh = () => {
    if (document.hidden || busy || !Cloud.on()) return;
    if (location.hash.startsWith("#/read/") || document.querySelector("dialog[open]")) return;
    renderLibrary(++routeToken);
  };
  document.addEventListener("visibilitychange", refresh);
  setInterval(refresh, 60000);
  addEventListener("load", () => setTimeout(migrate, 1500));
  addEventListener("hashchange", () => setTimeout(migrate, 1500));

  /* ---------- dossiers libres : on peut en créer un vide, il est partagé PC ↔ téléphone ---------- */
  // La liste des dossiers est gardée dans le cloud (ou sur l'appareil si le cloud n'est pas connecté).
  const Folders = (() => {
    const LS = "bd-folders";
    const local = () => { try { return JSON.parse(localStorage.getItem(LS)) || []; } catch { return []; } };
    const clean = a => [...new Set(a.filter(Boolean))].sort(collator.compare);
    async function list() {
      if (!Cloud.on()) return clean(local());
      let remote = [];
      try { remote = await Cloud.getRatios("_folders"); } catch { return clean(local()); }
      const loc = local();
      if (loc.length) { remote = clean([...remote, ...loc]); await Cloud.putRatios("_folders", remote); localStorage.removeItem(LS); }
      return clean(remote);
    }
    async function save(a) { a = clean(a); if (Cloud.on()) await Cloud.putRatios("_folders", a); else localStorage.setItem(LS, JSON.stringify(a)); }
    return { list, add: async n => save([...(await list()), n]), remove: async n => save((await list()).filter(x => x !== n)) };
  })();

  async function newFolder() {
    try {
      const n = prompt("Nom du nouveau dossier :");
      if (!n || !n.trim()) return;
      await Folders.add(n.trim());
      renderLibrary(++routeToken);
    } catch (e) { toast(e.message || String(e)); }
  }

  // Versions de l'écran bibliothèque, du choix de dossier et du menu dossier qui tiennent compte des dossiers vides.
  renderLibrary = async function renderLibrary(token) {
  const [books, extra] = await Promise.all([loadBooks(), Folders.list()]);
  if (token !== routeToken) return;
  document.body.classList.remove("reading");
  freeUrls();
  const app = $("#app"); app.replaceChildren();
  app.className = "lib";

  const pick = () => $("#picker").click();
  const hashFolder = (location.hash.match(/^#\/f\/(.+)$/) || [])[1];
  if (hashFolder && !books.some(b => b.folder === decodeURIComponent(hashFolder)) && !extra.includes(decodeURIComponent(hashFolder))) { location.hash = "#/"; return; }
  const fm = location.hash.match(/^#\/f\/(.+)$/);
  const folder = fm ? decodeURIComponent(fm[1]) : null;
  app.append(el("div", { class: "lib-head" },
    folder ? el("button", { class: "ibtn", "aria-label": "Retour", onclick: () => (location.hash = "#/") }, "←") : null,
    el("h1", {}, folder ? "📁 " + folder : "📚 Mes BD"),
    el("button", { class: "ibtn", "aria-label": "Réglages", onclick: settings }, Cloud.on() ? "☁⚙" : "⚙"),
    folder ? null : el("button", { class: "ibtn", "aria-label": "Nouveau dossier", title: "Nouveau dossier", onclick: newFolder }, "📁+"),
    el("button", { class: "btn", onclick: pick }, "+ Ajouter")));

  if (!books.length && !extra.length) {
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
        extra.forEach(n => { if (!groups.has(n)) groups.set(n, []); });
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
};

  pickFolder = async function pickFolder(b) {
  const names = [...new Set([...(await loadBooks()).map(x => x.folder).filter(Boolean), ...(await Folders.list())])].sort(collator.compare);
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
};

  folderMenu = function folderMenu(name, list) {
  const d = el("dialog", { class: "sheet" }, el("h3", {}, "📁 " + name));
  const add = (label, fn, cls) => d.append(el("button", { class: cls || "", onclick: async () => { d.close(); try { await fn(); } catch (e) { toast(e.message || String(e)); } } }, label));
  add("✏️  Renommer le dossier", async () => {
    const t = prompt("Nouveau nom :", name);
    if (t && t.trim() && t.trim() !== name) {
      for (const b of list) { b.folder = t.trim(); await persist(b); }
      await Folders.remove(name); await Folders.add(t.trim());
      renderLibrary(++routeToken);
    }
  });
  add("📤  Vider le dossier (les BD sont conservées)", async () => {
    if (confirm(`Sortir les ${list.length} BD du dossier « ${name} » ? Elles restent dans la bibliothèque.`)) {
      for (const b of list) { b.folder = null; await persist(b); }
      if (location.hash.startsWith("#/f/")) location.hash = "#/"; else renderLibrary(++routeToken);
    }
  });
  add("🗑  Supprimer le dossier (les BD sont conservées)", async () => {
    if (confirm(`Supprimer le dossier « ${name} » ? Les ${list.length} BD qu'il contient restent dans la bibliothèque.`)) {
      for (const b of list) { b.folder = null; await persist(b); }
      await Folders.remove(name);
      if (location.hash.startsWith("#/f/")) location.hash = "#/"; else renderLibrary(++routeToken);
    }
  }, "danger");
  add("Annuler", () => {});
  d.addEventListener("close", () => d.remove());
  d.addEventListener("click", e => { if (e.target === d) d.close(); });
  document.body.append(d); d.showModal();
};

  // app.js a déjà dessiné une première fois avec l'ancien code : on redessine avec la nouvelle version.
  if (!location.hash.startsWith("#/read/")) renderLibrary(++routeToken);

  globalThis.BDSync = { slim, zipStore, crc32, migrate };
})();
