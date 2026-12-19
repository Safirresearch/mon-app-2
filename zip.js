// Lecteur ZIP minimal (assez pour les CBZ). Aucune dépendance : tout se passe dans le navigateur.
// Lit juste l'index de l'archive, puis ne décompresse une image que quand on la demande.
const Zip = (() => {
  const u16 = (v, o) => v.getUint16(o, true);
  const u32 = (v, o) => v.getUint32(o, true);
  const u64 = (v, o) => Number(v.getBigUint64(o, true));
  const MAX32 = 0xFFFFFFFF;

  async function open(blob) {
    if (blob.size < 22) throw new Error("Ce fichier n'est pas une archive ZIP/CBZ valide.");
    // 1. Fin de l'archive (EOCD) : elle dit où est l'index des fichiers.
    const tailStart = Math.max(0, blob.size - (65535 + 22 + 20));
    const tail = new DataView(await blob.slice(tailStart).arrayBuffer());
    let e = -1;
    for (let i = tail.byteLength - 22; i >= 0; i--) {
      if (u32(tail, i) === 0x06054b50) { e = i; break; }
    }
    if (e < 0) throw new Error("Ce fichier n'est pas une archive ZIP/CBZ valide.");
    let count = u16(tail, e + 10), cdSize = u32(tail, e + 12), cdOff = u32(tail, e + 16);

    // Gros fichiers (> 4 Go) : variante ZIP64.
    if (count === 0xFFFF || cdSize === MAX32 || cdOff === MAX32) {
      const l = e - 20;
      if (l >= 0 && u32(tail, l) === 0x07064b50) {
        const at = u64(tail, l + 8);
        const z = new DataView(await blob.slice(at, at + 56).arrayBuffer());
        if (u32(z, 0) === 0x06064b50) { count = u64(z, 32); cdSize = u64(z, 40); cdOff = u64(z, 48); }
      }
    }

    // 2. L'index (central directory) : nom, taille, position de chaque fichier.
    const cd = new DataView(await blob.slice(cdOff, cdOff + cdSize).arrayBuffer());
    const dec = new TextDecoder();
    const entries = [];
    let p = 0;
    while (p + 46 <= cd.byteLength && u32(cd, p) === 0x02014b50) {
      const flags = u16(cd, p + 8), method = u16(cd, p + 10);
      let comp = u32(cd, p + 20), size = u32(cd, p + 24);
      const nl = u16(cd, p + 28), xl = u16(cd, p + 30), cl = u16(cd, p + 32);
      let off = u32(cd, p + 42);
      const name = dec.decode(new Uint8Array(cd.buffer, p + 46, nl));
      if (comp === MAX32 || size === MAX32 || off === MAX32) {
        let x = p + 46 + nl; const end = x + xl;
        while (x + 4 <= end) {
          const id = u16(cd, x), len = u16(cd, x + 2);
          if (id === 1) {
            let q = x + 4;
            if (size === MAX32) { size = u64(cd, q); q += 8; }
            if (comp === MAX32) { comp = u64(cd, q); q += 8; }
            if (off === MAX32) { off = u64(cd, q); }
            break;
          }
          x += 4 + len;
        }
      }
      entries.push({ name, method, comp, size, off, encrypted: !!(flags & 1) });
      p += 46 + nl + xl + cl;
    }

    // 3. Lecture d'un fichier précis.
    async function read(en, type) {
      if (en.encrypted) throw new Error("Archive protégée par mot de passe.");
      const h = new DataView(await blob.slice(en.off, en.off + 30).arrayBuffer());
      if (u32(h, 0) !== 0x04034b50) throw new Error("Archive corrompue.");
      const start = en.off + 30 + u16(h, 26) + u16(h, 28);
      const raw = blob.slice(start, start + en.comp);
      if (en.method === 0) return new Blob([await raw.arrayBuffer()], { type });
      if (en.method === 8) {
        if (typeof DecompressionStream === "undefined")
          throw new Error("Navigateur trop ancien pour décompresser ce CBZ (mets-le à jour).");
        const out = await new Response(raw.stream().pipeThrough(new DecompressionStream("deflate-raw"))).blob();
        return new Blob([out], { type });
      }
      throw new Error("Type de compression ZIP non géré.");
    }

    return { entries, read };
  }

  return { open };
})();
