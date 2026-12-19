// Serveur privé de "Mes BD" pour Railway (ou n'importe quel hébergeur Node) : mêmes routes que worker/worker.js,
// mais les fichiers sont stockés sur un disque (volume). Aucune dépendance.
// Réglages : PASSWORD (obligatoire, 8+ caractères) et un volume monté (RAILWAY_VOLUME_MOUNT_PATH ou DATA_DIR).
const http = require("http");
const fs = require("fs");
const fsp = fs.promises;
const path = require("path");
const crypto = require("crypto");
const { pipeline } = require("stream/promises");

const DATA = path.resolve(process.env.DATA_DIR || process.env.RAILWAY_VOLUME_MOUNT_PATH || "./data");
const PASSWORD = process.env.PASSWORD || "";
const PORT = +process.env.PORT || 3000;
for (const d of ["files", "covers", "ratios", "tmp"]) fs.mkdirSync(path.join(DATA, d), { recursive: true });

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "authorization,content-type,range",
  "access-control-allow-methods": "GET,PUT,POST,PATCH,DELETE,OPTIONS",
  "access-control-expose-headers": "content-range,content-length,accept-ranges",
  "access-control-max-age": "86400",
};
const ID = /^[\w-]+$/, UPLOAD_ID = /^[\w.~=-]+$/;
const P = (...a) => path.join(DATA, ...a);

const send = (res, status, obj) => {
  const b = JSON.stringify(obj);
  res.writeHead(status, { ...CORS, "content-type": "application/json", "content-length": Buffer.byteLength(b) });
  res.end(b);
};
const readJson = (f, def) => { try { return JSON.parse(fs.readFileSync(P(f), "utf8")); } catch { return def; } };
const writeJson = (f, v) => { const t = P(f) + ".tmp"; fs.writeFileSync(t, JSON.stringify(v)); fs.renameSync(t, P(f)); };

async function body(req, max = 5 * 1024 * 1024) {
  const chunks = []; let n = 0;
  for await (const c of req) { n += c.length; if (n > max) throw new Error("corps trop gros"); chunks.push(c); }
  return Buffer.concat(chunks);
}
const jsonBody = async req => JSON.parse((await body(req, 1024 * 1024)).toString("utf8") || "null");

function authed(req, url) {
  if (PASSWORD.length < 8) return false;
  const t = (req.headers.authorization || "").replace(/^Bearer /, "") || url.searchParams.get("k") || "";
  const a = Buffer.from(t), b = Buffer.from(PASSWORD);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

async function serveFile(req, res, file, type, extra = {}) {
  let st;
  try { st = await fsp.stat(file); } catch { return send(res, 404, { error: "not found" }); }
  const h = { ...CORS, "content-type": type, "accept-ranges": "bytes", ...extra };
  const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || "");
  if (m && (m[1] || m[2])) {
    let a = m[1] ? +m[1] : Math.max(0, st.size - +m[2]);
    let b = m[1] && m[2] ? Math.min(+m[2], st.size - 1) : st.size - 1;
    if (a > b || a >= st.size) { res.writeHead(416, { ...CORS, "content-range": `bytes */${st.size}` }); return res.end(); }
    res.writeHead(206, { ...h, "content-range": `bytes ${a}-${b}/${st.size}`, "content-length": b - a + 1 });
    return pipeline(fs.createReadStream(file, { start: a, end: b }), res).catch(() => {});
  }
  res.writeHead(200, { ...h, "content-length": st.size });
  return pipeline(fs.createReadStream(file), res).catch(() => {});
}

async function route(req, res) {
  const url = new URL(req.url, "http://x"), p = url.pathname.split("/").filter(Boolean), m = req.method;
  if (!authed(req, url)) return send(res, 401, { error: "unauthorized" });
  const id = p[p[0] === "api" ? 2 : 1];
  if (id && !ID.test(id)) return send(res, 400, { error: "bad id" });

  if (p[0] === "ping") return send(res, 200, { ok: true });
  if (p[0] === "cover" && m === "GET")
    return serveFile(req, res, P("covers", id + ".jpg"), "image/jpeg", { "cache-control": "private, max-age=31536000, immutable" });
  if (p[0] === "file" && m === "GET")
    return serveFile(req, res, P("files", id + ".cbz"), "application/vnd.comicbook+zip");
  if (p[0] !== "api") return send(res, 404, { error: "not found" });

  // ----- bibliothèque -----
  if (p[1] === "library" && m === "GET")
    return send(res, 200, { books: readJson("library.json", []), progress: readJson("progress.json", {}) });

  if (p[1] === "books" && m === "POST") {
    const b = await jsonBody(req);
    if (!b || !b.id || !ID.test(b.id)) return send(res, 400, { error: "bad id" });
    const lib = readJson("library.json", []), i = lib.findIndex(x => x.id === b.id);
    if (i >= 0) lib[i] = b; else lib.push(b);
    writeJson("library.json", lib);
    return send(res, 200, { ok: true });
  }
  if (p[1] === "books" && id && m === "PATCH") {
    const patch = await jsonBody(req), lib = readJson("library.json", []), b = lib.find(x => x.id === id);
    if (!b) return send(res, 404, { error: "not found" });
    for (const k of ["title", "folder"]) if (patch && k in patch) b[k] = patch[k];
    writeJson("library.json", lib);
    return send(res, 200, { ok: true });
  }
  if (p[1] === "books" && id && m === "DELETE") {
    writeJson("library.json", readJson("library.json", []).filter(x => x.id !== id));
    const pr = readJson("progress.json", {});
    if (id in pr) { delete pr[id]; writeJson("progress.json", pr); }
    for (const f of [P("files", id + ".cbz"), P("covers", id + ".jpg"), P("ratios", id + ".json")]) await fsp.rm(f, { force: true });
    return send(res, 200, { ok: true });
  }

  // ----- progression de lecture -----
  if (p[1] === "progress" && id && m === "PUT") {
    const v = await jsonBody(req), pr = readJson("progress.json", {});
    if (v === null) delete pr[id];
    else pr[id] = { page: v.page | 0, frac: +v.frac || 0, lastReadAt: +v.lastReadAt || Date.now() };
    writeJson("progress.json", pr);
    return send(res, 200, { ok: true });
  }
  if (p[1] === "ratios" && id) {
    if (m === "GET") return send(res, 200, readJson(path.join("ratios", id + ".json"), []));
    if (m === "PUT") { writeJson(path.join("ratios", id + ".json"), await jsonBody(req)); return send(res, 200, { ok: true }); }
  }

  // ----- envoi d'un CBZ par morceaux -----
  if (p[1] === "upload" && id) {
    if (m === "POST" && !p[3]) {
      const uploadId = crypto.randomBytes(12).toString("hex");
      await fsp.mkdir(P("tmp", uploadId), { recursive: true });
      return send(res, 200, { uploadId });
    }
    const uploadId = p[3];
    if (!uploadId || !UPLOAD_ID.test(uploadId)) return send(res, 400, { error: "bad upload" });
    const dir = P("tmp", uploadId);
    if (m === "PUT" && p[4]) {
      const n = +p[4];
      if (!Number.isInteger(n) || n < 1) return send(res, 400, { error: "bad part" });
      if (!fs.existsSync(dir)) return send(res, 404, { error: "upload inconnu" });
      await pipeline(req, fs.createWriteStream(path.join(dir, String(n) + ".part")));
      return send(res, 200, { partNumber: n, etag: String(n) });
    }
    if (m === "POST" && p[4] === "complete") {
      const { parts } = await jsonBody(req);
      const nums = (parts || []).map(x => x.partNumber).sort((a, b) => a - b);
      if (!nums.length || !fs.existsSync(dir)) return send(res, 400, { error: "envoi incomplet" });
      const out = P("files", id + ".cbz"), tmp = out + ".tmp";
      const ws = fs.createWriteStream(tmp);
      try {
        for (const n of nums) await pipeline(fs.createReadStream(path.join(dir, n + ".part")), ws, { end: false });
        await new Promise((ok, ko) => ws.end(e => (e ? ko(e) : ok())));
        await fsp.rename(tmp, out);
      } catch (e) { ws.destroy(); await fsp.rm(tmp, { force: true }); throw e; }
      await fsp.rm(dir, { recursive: true, force: true });
      return send(res, 200, { ok: true });
    }
    if (m === "DELETE") { await fsp.rm(dir, { recursive: true, force: true }); return send(res, 200, { ok: true }); }
  }
  if (p[1] === "cover" && id && m === "PUT") {
    await fsp.writeFile(P("covers", id + ".jpg"), await body(req));
    return send(res, 200, { ok: true });
  }
  return send(res, 404, { error: "not found" });
}

http.createServer((req, res) => {
  if (req.method === "OPTIONS") { res.writeHead(204, CORS); return res.end(); }
  route(req, res).catch(e => { if (!res.headersSent) send(res, 500, { error: String((e && e.message) || e) }); else res.destroy(); });
}).listen(PORT, () => console.log(`Mes BD : serveur prêt sur le port ${PORT}, données dans ${DATA}` + (PASSWORD.length < 8 ? " — ATTENTION : PASSWORD manquant ou trop court" : "")));

// Nettoie les envois abandonnés (plus de 24 h).
setInterval(async () => {
  for (const d of await fsp.readdir(P("tmp")).catch(() => [])) {
    const st = await fsp.stat(P("tmp", d)).catch(() => null);
    if (st && Date.now() - st.mtimeMs > 864e5) fsp.rm(P("tmp", d), { recursive: true, force: true });
  }
}, 36e5).unref();
