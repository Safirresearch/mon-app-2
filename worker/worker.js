// Serveur privé de "Mes BD" (Cloudflare Worker + stockage R2).
// Il garde tes CBZ et les envoie par morceaux : le téléphone ne télécharge que les pages qu'il affiche.
// Réglages nécessaires : un stockage R2 lié sous le nom BUCKET, et un secret PASSWORD (ton mot de passe).

const J = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "authorization,content-type,range",
  "access-control-allow-methods": "GET,PUT,POST,PATCH,DELETE,OPTIONS",
  "access-control-expose-headers": "content-range,content-length,accept-ranges",
  "access-control-max-age": "86400",
};

export default {
  async fetch(req, env) {
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    let res;
    try { res = await route(req, env); } catch (e) { res = J({ error: String((e && e.message) || e) }, 500); }
    const h = new Headers(res.headers);
    for (const k in CORS) h.set(k, CORS[k]);
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
  },
};

async function authed(req, url, env) {
  const pw = env.PASSWORD || "";
  if (pw.length < 8) return false;
  const t = (req.headers.get("authorization") || "").replace(/^Bearer /, "") || url.searchParams.get("k") || "";
  const enc = new TextEncoder(), a = enc.encode(t), b = enc.encode(pw);
  if (a.length !== b.length) return false;
  return crypto.subtle.timingSafeEqual(a, b);
}

async function route(req, env) {
  const url = new URL(req.url), p = url.pathname.split("/").filter(Boolean), m = req.method, B = env.BUCKET;
  if (!(await authed(req, url, env))) return J({ error: "unauthorized" }, 401);
  if (!B) return J({ error: "Stockage R2 non lié (nom BUCKET)." }, 500);
  const id = p[p[0] === "api" ? 2 : 1];
  if (id && !/^[\w-]+$/.test(id)) return J({ error: "bad id" }, 400);

  const readJson = async (k, def) => { const o = await B.get(k); return o ? o.json() : def; };
  const writeJson = (k, v) => B.put(k, JSON.stringify(v), { httpMetadata: { contentType: "application/json" } });

  if (p[0] === "ping") return J({ ok: true });

  // ----- lecture directe (images de couverture, fichier CBZ avec Range) -----
  if (p[0] === "cover" && m === "GET") {
    const o = await B.get(`covers/${id}.jpg`);
    if (!o) return J({ error: "not found" }, 404);
    return new Response(o.body, { headers: { "content-type": "image/jpeg", "cache-control": "private, max-age=31536000, immutable" } });
  }
  if (p[0] === "file" && m === "GET") {
    const rh = req.headers.get("range");
    const o = await B.get(`files/${id}.cbz`, rh ? { range: req.headers } : {});
    if (!o) return J({ error: "not found" }, 404);
    const h = new Headers({ "accept-ranges": "bytes", "content-type": "application/vnd.comicbook+zip", etag: o.httpEtag });
    if (rh && o.range) {
      const { offset, length } = o.range;
      h.set("content-range", `bytes ${offset}-${offset + length - 1}/${o.size}`);
      h.set("content-length", String(length));
      return new Response(o.body, { status: 206, headers: h });
    }
    h.set("content-length", String(o.size));
    return new Response(o.body, { headers: h });
  }

  if (p[0] !== "api") return J({ error: "not found" }, 404);

  // ----- bibliothèque -----
  if (p[1] === "library" && m === "GET")
    return J({ books: await readJson("library.json", []), progress: await readJson("progress.json", {}) });

  if (p[1] === "books" && m === "POST") {
    const b = await req.json();
    if (!b.id || !/^[\w-]+$/.test(b.id)) return J({ error: "bad id" }, 400);
    const lib = await readJson("library.json", []);
    const i = lib.findIndex(x => x.id === b.id);
    if (i >= 0) lib[i] = b; else lib.push(b);
    await writeJson("library.json", lib);
    return J({ ok: true });
  }
  if (p[1] === "books" && id && m === "PATCH") {
    const patch = await req.json();
    const lib = await readJson("library.json", []);
    const b = lib.find(x => x.id === id);
    if (!b) return J({ error: "not found" }, 404);
    for (const k of ["title", "folder"]) if (k in patch) b[k] = patch[k];
    await writeJson("library.json", lib);
    return J({ ok: true });
  }
  if (p[1] === "books" && id && m === "DELETE") {
    const lib = (await readJson("library.json", [])).filter(x => x.id !== id);
    await writeJson("library.json", lib);
    const pr = await readJson("progress.json", {});
    if (id in pr) { delete pr[id]; await writeJson("progress.json", pr); }
    await B.delete([`files/${id}.cbz`, `covers/${id}.jpg`, `ratios/${id}.json`]);
    return J({ ok: true });
  }

  // ----- progression de lecture -----
  if (p[1] === "progress" && id && m === "PUT") {
    const v = await req.json();
    const pr = await readJson("progress.json", {});
    if (v === null) delete pr[id];
    else pr[id] = { page: v.page | 0, frac: +v.frac || 0, lastReadAt: +v.lastReadAt || Date.now() };
    await writeJson("progress.json", pr);
    return J({ ok: true });
  }
  if (p[1] === "ratios" && id) {
    if (m === "GET") return J(await readJson(`ratios/${id}.json`, []));
    if (m === "PUT") { await writeJson(`ratios/${id}.json`, await req.json()); return J({ ok: true }); }
  }

  // ----- envoi d'un CBZ par morceaux -----
  if (p[1] === "upload" && id) {
    const key = `files/${id}.cbz`;
    if (m === "POST" && !p[3]) {
      const u = await B.createMultipartUpload(key, { httpMetadata: { contentType: "application/vnd.comicbook+zip" } });
      return J({ uploadId: u.uploadId });
    }
    const uploadId = p[3];
    if (uploadId && !/^[\w.~=-]+$/.test(uploadId)) return J({ error: "bad upload" }, 400);
    if (m === "PUT" && p[4]) {
      const part = await B.resumeMultipartUpload(key, uploadId).uploadPart(+p[4], req.body);
      return J({ partNumber: part.partNumber, etag: part.etag });
    }
    if (m === "POST" && p[4] === "complete") {
      const { parts } = await req.json();
      await B.resumeMultipartUpload(key, uploadId).complete(parts);
      return J({ ok: true });
    }
    if (m === "DELETE") { await B.resumeMultipartUpload(key, uploadId).abort(); return J({ ok: true }); }
  }
  if (p[1] === "cover" && id && m === "PUT") {
    await B.put(`covers/${id}.jpg`, await req.arrayBuffer(), { httpMetadata: { contentType: "image/jpeg" } });
    return J({ ok: true });
  }
  return J({ error: "not found" }, 404);
}
