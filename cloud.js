// Accès au "cloud" privé (Cloudflare Worker + R2) : bibliothèque, lecture par morceaux, envoi des CBZ.
const Cloud = (() => {
  const KEY = "bd-cloud";
  const cfg = () => { try { return JSON.parse(localStorage.getItem(KEY)) || null; } catch { return null; } };
  const set = c => c ? localStorage.setItem(KEY, JSON.stringify(c)) : localStorage.removeItem(KEY);
  const on = () => { const c = cfg(); return !!(c && c.url && c.pw); };
  const base = () => cfg().url.replace(/\/+$/, "");

  async function api(path, opts = {}, c = cfg()) {
    let r;
    try { r = await fetch(c.url.replace(/\/+$/, "") + path, { ...opts, headers: { Authorization: "Bearer " + c.pw, ...(opts.headers || {}) } }); }
    catch { throw new Error("cloud injoignable (pas de connexion ?)"); }
    if (r.status === 401) throw new Error("mot de passe du cloud incorrect");
    if (!r.ok) throw new Error("erreur du cloud (" + r.status + ")");
    return r;
  }
  const send = (path, method, body, extra = {}) =>
    api(path, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body), ...extra });

  async function test(c) { await api("/ping", {}, c); }

  async function library() {
    const d = await (await api("/api/library")).json();
    const k = encodeURIComponent(cfg().pw);
    return d.books.map(b => ({
      page: 0, frac: 0, lastReadAt: null, folder: null, ...b, ...(d.progress[b.id] || {}),
      cloud: true, ratios: [], coverUrl: `${base()}/cover/${b.id}?k=${k}`,
    }));
  }

  // Un "faux fichier" qui ne télécharge que les octets demandés (requêtes Range).
  function remoteFile(id, size) {
    const url = `${base()}/file/${id}`, headers = { Authorization: "Bearer " + cfg().pw };
    const part = (a, b) => ({
      size: b - a,
      async arrayBuffer() {
        let r;
        try { r = await fetch(url, { headers: { ...headers, Range: `bytes=${a}-${b - 1}` } }); }
        catch { throw new Error("cloud injoignable (pas de connexion ?)"); }
        if (r.status !== 206 && r.status !== 200) throw new Error("erreur du cloud (" + r.status + ")");
        return r.arrayBuffer();
      },
      stream() {
        const ts = new TransformStream();
        fetch(url, { headers: { ...headers, Range: `bytes=${a}-${b - 1}` } })
          .then(r => { if (r.status !== 206 && r.status !== 200) throw new Error("cloud " + r.status); return r.body.pipeTo(ts.writable); })
          .catch(e => ts.writable.abort(e));
        return ts.readable;
      },
    });
    return { size, slice: (a = 0, b = size) => part(a, Math.min(b, size)) };
  }

  const PART = 16 * 1024 * 1024;
  async function upload(file, meta, cover, ratios, onProgress) {
    const id = meta.id;
    const { uploadId } = await (await api(`/api/upload/${id}`, { method: "POST" })).json();
    try {
      const parts = [], n = Math.max(1, Math.ceil(file.size / PART));
      for (let i = 0; i < n; i++) {
        let tries = 0;
        for (;;) {
          try {
            const r = await api(`/api/upload/${id}/${uploadId}/${i + 1}`, { method: "PUT", body: file.slice(i * PART, Math.min(file.size, (i + 1) * PART)) });
            parts.push(await r.json()); break;
          } catch (e) { if (++tries >= 3) throw e; await new Promise(r => setTimeout(r, 1500 * tries)); }
        }
        onProgress && onProgress((i + 1) / n);
      }
      await send(`/api/upload/${id}/${uploadId}/complete`, "POST", { parts });
    } catch (e) {
      api(`/api/upload/${id}/${uploadId}`, { method: "DELETE" }).catch(() => {});
      throw e;
    }
    if (cover) await api(`/api/cover/${id}`, { method: "PUT", body: cover });
    if (ratios && ratios.length) await send(`/api/ratios/${id}`, "PUT", ratios);
    await send("/api/books", "POST", meta);   // la BD n'apparaît dans la liste qu'une fois bien envoyée
  }

  const patch = (id, o) => send(`/api/books/${id}`, "PATCH", o);
  const remove = id => api(`/api/books/${id}`, { method: "DELETE" });
  const progress = (id, v) => send(`/api/progress/${id}`, "PUT", v, { keepalive: true });
  const getRatios = async id => (await api(`/api/ratios/${id}`)).json();
  const putRatios = (id, r) => send(`/api/ratios/${id}`, "PUT", r);

  // Lien de configuration pour le téléphone (le mot de passe reste dans la partie # : jamais envoyé à un serveur).
  const linkFor = c => location.origin + location.pathname + "#/setup/" + btoa(unescape(encodeURIComponent(JSON.stringify({ url: c.url, pw: c.pw }))));
  const parseLink = s => JSON.parse(decodeURIComponent(escape(atob(s))));

  return { cfg, set, on, test, library, remoteFile, upload, patch, remove, progress, getRatios, putRatios, linkFor, parseLink };
})();
