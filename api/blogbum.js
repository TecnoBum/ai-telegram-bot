// BlogBum — API pública del blog (sin mencionar la fuente del contenido).
// GET  /api/blogbum               -> { ok, posts, updated_at }
// GET  /api/blogbum?file_id=XXX   -> bytes del archivo (proxy de Telegram;
//                                     el token del bot nunca sale del servidor)
// GET  /api/blogbum?refresh=1     -> re-lee la página pública del canal y
//                                     fusiona posts y resultados de encuestas
//                                     (limitado a 1 vez por minuto).

import { getBlogPosts, refreshBlogbum, getBlogAlert, getBlogCarousel } from "./blogbum-lib.js";

const TOKEN = process.env.TELEGRAM_BOT_TOKEN || "";

async function fetchWithTimeout(url, opts = {}, ms = 20000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { ...opts, signal: ctrl.signal });
  } finally {
    clearTimeout(t);
  }
}

async function proxyFile(req, res, fileId) {
  if (!TOKEN) {
    res.status(500).json({ ok: false, error: "bot no configurado" });
    return;
  }
  if (!/^[A-Za-z0-9_-]{5,200}$/.test(fileId)) {
    res.status(400).json({ ok: false, error: "file_id no válido" });
    return;
  }
  try {
    const infoR = await fetchWithTimeout(
      `https://api.telegram.org/bot${TOKEN}/getFile?file_id=${encodeURIComponent(fileId)}`,
      {}, 10000
    );
    const info = await infoR.json().catch(() => ({}));
    const path = info?.result?.file_path;
    if (!info?.ok || !path) {
      res.status(404).json({ ok: false, error: "archivo no encontrado" });
      return;
    }
    const fileR = await fetchWithTimeout(
      `https://api.telegram.org/file/bot${TOKEN}/${path}`,
      {}, 20000
    );
    if (!fileR.ok) {
      res.status(502).json({ ok: false, error: "no pude descargar el archivo" });
      return;
    }
    const buf = Buffer.from(await fileR.arrayBuffer());
    const ext = (path.split(".").pop() || "").toLowerCase();
    const mime = {
      jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp",
      gif: "image/gif", mp4: "video/mp4", mov: "video/quicktime", webm: "video/webm",
      ogg: "audio/ogg", oga: "audio/ogg", mp3: "audio/mpeg", m4a: "audio/mp4",
      wav: "audio/wav", pdf: "application/pdf", zip: "application/zip",
    }[ext] || "application/octet-stream";
    res.setHeader("Content-Type", mime);
    res.setHeader("Content-Length", String(buf.length));
    res.setHeader("Cache-Control", "public, s-maxage=86400, stale-while-revalidate=86400");
    res.status(200).end(buf);
  } catch (e) {
    console.error("proxy error", String(e).slice(0, 200));
    res.status(502).json({ ok: false, error: "no pude descargar el archivo" });
  }
}

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  if (req.method === "OPTIONS") {
    res.status(204).end();
    return;
  }
  if (req.method !== "GET") {
    res.status(405).json({ ok: false, error: "método no permitido" });
    return;
  }
  try {
    if (req.query.file_id) {
      await proxyFile(req, res, String(req.query.file_id));
      return;
    }
    if (req.query.refresh === "1") {
      const r = await refreshBlogbum();
      res.setHeader("Cache-Control", "no-store");
      res.status(200).json({ ok: true, ...r });
      return;
    }
    const posts = await getBlogPosts();
    const alert = await getBlogAlert();
    const carousel = await getBlogCarousel();
    res.setHeader("Cache-Control", "public, s-maxage=30, stale-while-revalidate=60");
    res.status(200).json({ ok: true, posts, alert: alert || null, carousel, updated_at: Math.floor(Date.now() / 1000) });
  } catch (e) {
    console.error("blogbum error", String(e).slice(0, 300));
    res.status(500).json({ ok: false, error: "no pude leer el blog ahora mismo" });
  }
}
