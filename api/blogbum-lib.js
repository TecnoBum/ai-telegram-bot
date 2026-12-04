// BlogBum — lógica compartida del blog (la usan api/webhook.js y api/blogbum.js).
// El blog muestra en vivo lo publicado en el canal @blogbumcanal.
// Dos vías de entrada (se fusionan por message_id):
//   1) Webhook de Telegram: el bot, como admin del canal, recibe channel_post.
//   2) Respaldo: lectura de la página pública del canal (para reponer posts
//      perdidos y refrescar los resultados de las encuestas).
// Los posts viven en Upstash KV (las mismas env vars del bot) y NUNCA se
// menciona la fuente en el blog: la web solo muestra el contenido.

const KV_URL = process.env.KV_REST_API_URL || "";
const KV_TOKEN = process.env.KV_REST_API_TOKEN || "";

export const BLOG_CHANNEL = "blogbumcanal";
export const BLOG_CHANNEL_ID = -1005930282754;
export const BLOG_ADMIN_ID = "1766470753"; // Johan en Telegram
export const BLOG_POSTS_KEY = "blogbum:posts";
export const BLOG_REFRESH_KEY = "blogbum:refresh_at";
export const BLOG_ALERT_KEY = "blogbum:alert";
export const BLOG_CAROUSEL_KEY = "blogbum:carousel";
export const BLOG_CAROUSEL_MAX = 10;
// Comandos del canal (NO salen como publicaciones):
//   /aviso Título | Cuerpo        -> notificación (banner) en la app/web
//   /notificacion Título | Cuerpo -> igual que /aviso
//   /modal Título | Cuerpo        -> modal grande al abrir la app/web
//   /quitaraviso                  -> borra el aviso/modal actual
//   /carrusel Título (con foto)    -> la foto entra al carrusel del inicio, NO es un post
//   /quitarcarrusel               -> vacía el carrusel
export function parseBlogCommand(text) {
  const raw = String(text || "").trim();
  if (!raw.startsWith("/")) return null;
  const first = raw.split(/\s+/)[0].toLowerCase().replace(/@\w+$/, "");
  const rest = raw.slice(raw.split(/\s+/)[0].length).trim();
  if (first === "/quitaraviso" || first === "/borraraviso") return { kind: "clear" };
  if (first === "/quitarcarrusel" || first === "/borrarcarrusel") return { kind: "clear_carousel" };
  if (first === "/carrusel") return { kind: "carousel", title: rest };
  if (first !== "/aviso" && first !== "/notificacion" && first !== "/alerta" && first !== "/modal") return null;
  if (!rest) return null;
  const parts = rest.split("|").map((s) => s.trim());
  const title = parts.length > 1 ? parts[0] : (first === "/modal" ? "BlogBum" : "Aviso");
  const body = parts.length > 1 ? parts.slice(1).join(" | ") : parts[0];
  if (!body) return null;
  return { kind: first === "/modal" ? "modal" : "aviso", title, body };
}
export async function getBlogAlert() {
  const a = await kvGetJson(BLOG_ALERT_KEY);
  return a && typeof a === "object" ? a : null;
}
export async function saveBlogAlert(alert) { await kvSetJson(BLOG_ALERT_KEY, alert); return alert; }
export async function clearBlogAlert() {
  if (KV_URL && KV_TOKEN) await kvCmd(["DEL", BLOG_ALERT_KEY]);
  else memFallback.delete(BLOG_ALERT_KEY);
}
// ---- Carrusel del inicio: fotos del canal con /carrusel, máx 10, la más nueva primero ----
export async function getBlogCarousel() {
  const c = await kvGetJson(BLOG_CAROUSEL_KEY);
  return Array.isArray(c) ? c : [];
}
export async function saveBlogCarousel(slides) {
  const clean = [...slides]
    .filter((s) => s && typeof s.id === "number" && (s.file_id || s.url))
    .sort((a, b) => (b.date || 0) - (a.date || 0) || b.id - a.id)
    .slice(0, BLOG_CAROUSEL_MAX);
  await kvSetJson(BLOG_CAROUSEL_KEY, clean);
  return clean;
}
export async function addBlogCarouselSlide(slide) {
  if (!slide || typeof slide.id !== "number" || (!slide.file_id && !slide.url)) return null;
  const cur = await getBlogCarousel();
  const next = [slide, ...cur.filter((s) => s.id !== slide.id)];
  return saveBlogCarousel(next);
}
export async function clearBlogCarousel() {
  if (KV_URL && KV_TOKEN) await kvCmd(["DEL", BLOG_CAROUSEL_KEY]);
  else memFallback.delete(BLOG_CAROUSEL_KEY);
}
export const BLOG_MAX_POSTS = 120;
const REFRESH_MIN_SECONDS = 60;

// ---- KV ----
async function fetchWithTimeout(url, opts = {}, ms = 8000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { ...opts, signal: ctrl.signal });
  } finally {
    clearTimeout(t);
  }
}
async function kvCmd(cmd) {
  if (!KV_URL || !KV_TOKEN) return null;
  try {
    const r = await fetchWithTimeout(KV_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${KV_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify(cmd),
    }, 4000);
    const j = await r.json().catch(() => ({}));
    if (j.error) {
      console.error("KV error", String(j.error).slice(0, 200));
      return null;
    }
    return j.result ?? null;
  } catch (e) {
    console.error("KV fallo", String(e).slice(0, 120));
    return null;
  }
}
const memFallback = new Map();
export async function kvGetJson(key) {
  if (KV_URL && KV_TOKEN) {
    const v = await kvCmd(["GET", key]);
    if (v === null || v === undefined) return null;
    try {
      return JSON.parse(v);
    } catch {
      return null;
    }
  }
  return memFallback.get(key) ?? null;
}
export async function kvSetJson(key, val) {
  if (KV_URL && KV_TOKEN) {
    await kvCmd(["SET", key, JSON.stringify(val)]);
    return;
  }
  memFallback.set(key, val);
}
export async function kvGetRaw(key) {
  if (KV_URL && KV_TOKEN) {
    const v = await kvCmd(["GET", key]);
    return v === null || v === undefined ? null : String(v);
  }
  const v = memFallback.get(key);
  return v === undefined ? null : String(v);
}
export async function kvSetRaw(key, val) {
  if (KV_URL && KV_TOKEN) {
    await kvCmd(["SET", key, String(val)]);
    return;
  }
  memFallback.set(key, String(val));
}

// ---- Texto con entidades -> HTML seguro ----
function escapeHtml(s) {
  return String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
export function entitiesToHtml(text, entities) {
  const t = String(text || "");
  if (!entities || !entities.length) return escapeHtml(t).replace(/\n/g, "<br>");
  const ents = [...entities]
    .filter((e) => e && typeof e.offset === "number" && typeof e.length === "number")
    .sort((a, b) => a.offset - b.offset);
  let out = "";
  let pos = 0;
  const open = (e) => {
    switch (e.type) {
      case "bold": return "<b>";
      case "italic": return "<i>";
      case "underline": return "<u>";
      case "strikethrough": return "<s>";
      case "spoiler": return '<span class="spoiler">';
      case "code": return "<code>";
      case "pre": return "<pre>";
      case "text_link": return `<a href="${escapeHtml(e.url || "")}" target="_blank" rel="noopener">`;
      case "text_mention": return `<a href="tg://user?id=${e.user?.id || ""}">`;
      default: return "";
    }
  };
  const close = (e) => {
    switch (e.type) {
      case "bold": return "</b>";
      case "italic": return "</i>";
      case "underline": return "</u>";
      case "strikethrough": return "</s>";
      case "spoiler": return "</span>";
      case "code": return "</code>";
      case "pre": return "</pre>";
      case "text_link": case "text_mention": return "</a>";
      default: return "";
    }
  };
  // Entidades anidadas no se soportan: se toma la primera que cubre cada tramo.
  for (const e of ents) {
    if (e.offset < pos) continue;
    if (e.offset + e.length > t.length) continue;
    out += escapeHtml(t.slice(pos, e.offset));
    const inner = t.slice(e.offset, e.offset + e.length);
    if (e.type === "url" || e.type === "mention" || e.type === "hashtag" || e.type === "cashtag") {
      const href = e.type === "url" ? inner : "#";
      out += e.type === "url"
        ? `<a href="${escapeHtml(inner)}" target="_blank" rel="noopener">${escapeHtml(inner)}</a>`
        : escapeHtml(inner);
      void href;
    } else {
      out += open(e) + escapeHtml(inner) + close(e);
    }
    pos = e.offset + e.length;
  }
  out += escapeHtml(t.slice(pos));
  return out.replace(/\n/g, "<br>");
}

// ---- Normalizar un channel_post de la Bot API ----
function biggestPhoto(photo) {
  if (!Array.isArray(photo) || !photo.length) return null;
  return photo[photo.length - 1];
}
export function normalizeChannelPost(post) {
  if (!post || typeof post.message_id !== "number") return null;
  const text = post.text || post.caption || "";
  if (text.trim() === "Channel created") return null; // mensaje de servicio, no es un post
  if (parseBlogCommand(text)) return null; // comando: aviso/modal, no es un post
  const entities = post.entities || post.caption_entities || [];
  const media = [];
  const ph = biggestPhoto(post.photo);
  if (ph) media.push({ kind: "photo", file_id: ph.file_id, w: ph.width, h: ph.height });
  if (post.video) {
    media.push({
      kind: "video", file_id: post.video.file_id, duration: post.video.duration,
      w: post.video.width, h: post.video.height,
      thumb: post.video.thumbnail?.file_id || null,
    });
  }
  if (post.animation) {
    media.push({ kind: "animation", file_id: post.animation.file_id, thumb: post.animation.thumbnail?.file_id || null });
  }
  if (post.audio) {
    media.push({
      kind: "audio", file_id: post.audio.file_id, duration: post.audio.duration,
      title: post.audio.title || post.audio.file_name || "Audio",
      performer: post.audio.performer || "",
    });
  }
  if (post.voice) {
    media.push({ kind: "voice", file_id: post.voice.file_id, duration: post.voice.duration });
  }
  if (post.video_note) {
    media.push({ kind: "video_note", file_id: post.video_note.file_id, duration: post.video_note.duration, thumb: post.video_note.thumbnail?.file_id || null });
  }
  if (post.sticker) {
    media.push({
      kind: "sticker", file_id: post.sticker.file_id, emoji: post.sticker.emoji || "",
      animated: !!post.sticker.is_animated, video: !!post.sticker.is_video,
      thumb: post.sticker.thumbnail?.file_id || null,
    });
  }
  if (post.document) {
    media.push({
      kind: "document", file_id: post.document.file_id,
      name: post.document.file_name || "Archivo",
      mime: post.document.mime_type || "", size: post.document.file_size || 0,
      thumb: post.document.thumbnail?.file_id || null,
    });
  }
  let poll = null;
  if (post.poll) {
    poll = {
      question: post.poll.question || "",
      options: (post.poll.options || []).map((o) => ({ text: o.text || "", votes: o.voter_count || 0 })),
      total: post.poll.total_voter_count || 0,
      closed: !!post.poll.is_closed,
      type: post.poll.type || "regular",
    };
  }
  return {
    id: post.message_id,
    date: post.date || Math.floor(Date.now() / 1000),
    text: entitiesToHtml(text, entities),
    sections: extractSections(text),
    media,
    poll,
    views: typeof post.views === "number" ? post.views : null,
    source: "webhook",
  };
}

// ---- Guardar / leer posts ----
export async function getBlogPosts() {
  const posts = await kvGetJson(BLOG_POSTS_KEY);
  return Array.isArray(posts) ? posts : [];
}
export async function saveBlogPosts(posts) {
  const clean = [...posts]
    .filter((p) => p && typeof p.id === "number")
    .filter((p) => String((p.text || "").replace(/<[^>]+>/g, "")).trim() !== "Channel created")
    .filter((p) => !String((p.text || "").replace(/<[^>]+>/g, "")).trim().startsWith("/"))
    .sort((a, b) => a.date - b.date || a.id - b.id) // mismo orden del canal: más viejo primero, más nuevo al final
    .slice(0, BLOG_MAX_POSTS);
  await kvSetJson(BLOG_POSTS_KEY, clean);
  return clean;
}
export async function deleteBlogPost(id) {
  const posts = await getBlogPosts();
  const next = posts.filter((p) => p.id !== id);
  if (next.length !== posts.length) await saveBlogPosts(next);
  return next.length !== posts.length;
}
export async function upsertBlogPost(post) {
  if (!post) return null;
  const posts = await getBlogPosts();
  const idx = posts.findIndex((p) => p.id === post.id);
  if (idx >= 0) {
    // El webhook manda el estado fresco: conserva el texto si el nuevo viene vacío.
    const prev = posts[idx];
    posts[idx] = { ...prev, ...post, text: post.text || prev.text, sections: post.text ? (post.sections || []) : (prev.sections || []) };
  } else {
    posts.push(post);
  }
  return saveBlogPosts(posts);
}

// ---- Respaldo: leer la página pública del canal ----
function stripTags(htmlStr) {
  return String(htmlStr || "").replace(/<[^>]+>/g, "");
}

// Secciones: los hashtags del post (#Apps, #Tutoriales, #IA...) dicen para qué
// sección va cada contenido. Máx 3 por post, se conserva como los escribió.
export function extractSections(plainText) {
  const found = [];
  const seen = new Set();
  const re = /#([\p{L}\d_]{2,30})/gu;
  let m;
  const src = stripTags(plainText || "");
  while ((m = re.exec(src)) && found.length < 3) {
    const key = m[1].toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    found.push(m[1]);
  }
  return found;
}
function sanitizeScrapedHtml(htmlStr) {
  // La página ya trae el texto con enlaces/negritas; dejar solo etiquetas seguras.
  let s = String(htmlStr || "");
  s = s.replace(/<br\s*\/?>/gi, "<br>");
  s = s.replace(/<\/?(b|strong|i|em|code|pre|a|u|s|span)([^>]*)>/gi, (m, tag, attrs) => {
    const t = tag.toLowerCase();
    if (t === "a") {
      const href = /href="([^"]*)"/.exec(attrs || "")?.[1] || "";
      if (!/^https?:\/\//i.test(href)) return "";
      return `<a href="${href}" target="_blank" rel="noopener">`;
    }
    if (t === "span") return "";
    return `<${t}>`;
  });
  s = s.replace(/<[^>]+>/g, (m) => (/^<\/?(b|strong|i|em|code|pre|a|u|s|br)>$/.test(m) ? m : ""));
  return s;
}
function parseViews(raw) {
  const s = String(raw || "").trim().replace(/[\s,\u00A0\u202F]/g, "");
  if (!s) return null;
  const m = /^([\d.]+)([KkMm])?$/.exec(s);
  if (!m) return null;
  let n = parseFloat(m[1]);
  if (m[2]) n *= m[2].toLowerCase() === "k" ? 1000 : 1000000;
  return Math.round(n);
}
function scrapeParsePage(htmlStr) {
  const posts = [];
  const blocks = String(htmlStr || "").split('<div class="tgme_widget_message_wrap');
  for (const block of blocks.slice(1)) {
    try {
      const idM = /data-post="blogbumcanal\/(\d+)"/.exec(block);
      if (!idM) continue;
      const id = parseInt(idM[1], 10);
      const dateM = /<time datetime="([^"]+)"/.exec(block);
      const date = dateM ? Math.floor(new Date(dateM[1]).getTime() / 1000) : 0;
      const textM = /tgme_widget_message_text[^>]*>([\s\S]*?)<\/div>/.exec(block);
      const text = textM ? sanitizeScrapedHtml(textM[1].trim()) : "";
      const media = [];
      const photoM = /tgme_widget_message_photo[^>]*style="[^"]*background-image:\s*url\('([^']+)'\)/.exec(block);
      if (photoM) media.push({ kind: "photo_url", url: photoM[1] });
      const stickerM = /tgme_widget_message_sticker[^>]*>[\s\S]*?<img[^>]*src="([^"]+)"/.exec(block);
      if (stickerM) media.push({ kind: "sticker_url", url: stickerM[1] });
      const videoM = /<video[^>]*>[\s\S]*?<source[^>]*src="([^"]+)"/.exec(block);
      if (videoM) media.push({ kind: "video_url", url: videoM[1] });
      const audioM = /<audio[^>]*src="([^"]+)"/.exec(block);
      if (audioM) media.push({ kind: "audio_url", url: audioM[1] });
      let poll = null;
      const pollM = /tgme_widget_message_poll[\s\S]*?<div class="tgme_widget_message_poll_question"[^>]*>([\s\S]*?)<\/div>([\s\S]*?)<\/div>\s*<\/div>/.exec(block);
      if (pollM) {
        const question = stripTags(pollM[1]).trim();
        const opts = [];
        const optRe = /tgme_widget_message_poll_option[^>]*>[\s\S]*?<span[^>]*>([\s\S]*?)<\/span>[\s\S]*?(\d+(?:[.,]\d+)?)\s*%/g;
        let om;
        while ((om = optRe.exec(pollM[2]))) {
          opts.push({ text: stripTags(om[1]).trim(), pct: parseFloat(om[2].replace(",", ".")) });
        }
        const totalM = /([\d\s.,]+)\s+votes?/.exec(block);
        const total = totalM ? parseInt(totalM[1].replace(/[\s.,]/g, ""), 10) || 0 : 0;
        poll = {
          question,
          options: opts.map((o) => ({ text: o.text, votes: total ? Math.round((o.pct / 100) * total) : 0 })),
          total,
          closed: false,
          type: "regular",
        };
      }
      const viewsM = /tgme_widget_message_views">([\d.,\sKkMm]+)</.exec(block);
      const views = viewsM ? parseViews(viewsM[1]) : null;
      if (stripTags(text).trim() === "Channel created") continue;
      // Los comandos (/aviso, /modal, /carrusel...) NO se filtran aquí: los procesa
      // el refresco y así también se sabe si el mensaje del comando fue borrado.
      if (!text && !media.length && !poll) continue;
      posts.push({ id, date, text, media, poll, views, source: "scrape", sections: extractSections(text) });
    } catch {
      // Un post mal formado no frena el resto.
    }
  }
  return posts;
}
export async function scrapeBlogbum() {
  const all = [];
  let url = "https://t.me/s/blogbumcanal";
  let complete = false;
  const seenBefore = new Set();
  for (let page = 0; page < 3 && url; page++) {
    try {
      // Anti-caché: t.me/s se sirve desde CDN y una copia vieja haría creer
      // que un post borrado sigue en el canal.
      const busted = url + (url.includes("?") ? "&" : "?") + "cb=" + Date.now() + "-" + Math.floor(Math.random() * 100000);
      const r = await fetchWithTimeout(busted, { headers: { "User-Agent": "Mozilla/5.0" } }, 10000);
      if (!r.ok) break;
      const htmlStr = await r.text();
      const found = scrapeParsePage(htmlStr);
      all.push(...found);
      const beforeM = /<link rel="canonical" href="\/s\/blogbumcanal\?before=(\d+)"/.exec(htmlStr);
      if (!beforeM) { complete = true; url = null; }
      else if (seenBefore.has(beforeM[1])) { complete = true; url = null; }
      else { seenBefore.add(beforeM[1]); url = `https://t.me/s/blogbumcanal?before=${beforeM[1]}`; }
      if (!found.length) break;
    } catch (e) {
      console.error("scrape fallo", String(e).slice(0, 120));
      break;
    }
  }
  // Sin duplicados, por id.
  const byId = new Map();
  for (const p of all) if (!byId.has(p.id)) byId.set(p.id, p);
  // complete = el scrape caminó hasta el primer post del canal: la lista
  // cubre TODA la historia y lo que falte está realmente borrado.
  return { posts: [...byId.values()], complete };
}
export async function refreshBlogbum() {
  const lastRaw = await kvGetRaw(BLOG_REFRESH_KEY);
  const last = parseInt(lastRaw || "0", 10) || 0;
  const now = Math.floor(Date.now() / 1000);
  if (now - last < REFRESH_MIN_SECONDS) {
    const posts = await getBlogPosts();
    return { ok: true, cached: true, added: 0, updated: 0, total: posts.length };
  }
  const { posts: scraped, complete } = await scrapeBlogbum();
  const posts = await getBlogPosts();
  const byId = new Map(posts.map((p) => [p.id, p]));
  let added = 0;
  let updated = 0;
  let deleted = 0;
  for (const sp of scraped) {
    const cmd = parseBlogCommand(stripTags(sp.text || ""));
    if (cmd) {
      // Un post editado para convertirse en comando deja de ser post.
      byId.delete(sp.id);
      if (cmd.kind === "clear") await clearBlogAlert();
      else if (cmd.kind === "clear_carousel") await clearBlogCarousel();
      else if (cmd.kind === "carousel") {
        const photo = (sp.media || []).find((m) => m.kind === "photo_url" && m.url);
        if (photo) await addBlogCarouselSlide({ id: sp.id, url: photo.url, title: cmd.title || "", date: sp.date || now });
      }
      else await saveBlogAlert({ id: sp.id, kind: cmd.kind, title: cmd.title, body: cmd.body, date: sp.date || now });
      continue;
    }
    const prev = byId.get(sp.id);
    if (!prev) {
      byId.set(sp.id, sp);
      added++;
    } else {
      // El respaldo refresca ediciones: texto, media y resultados de encuestas.
      const next = { ...prev };
      if (sp.text && sp.text !== prev.text) { next.text = sp.text; updated++; }
      if (JSON.stringify(sp.sections || []) !== JSON.stringify(prev.sections || [])) { next.sections = sp.sections || []; updated++; }
      if (typeof sp.views === "number" && sp.views !== prev.views) { next.views = sp.views; updated++; }
      if (sp.media.length && JSON.stringify(sp.media) !== JSON.stringify(prev.media)) { next.media = sp.media; updated++; }
      if (sp.poll && (!prev.poll || JSON.stringify(prev.poll.options) !== JSON.stringify(sp.poll.options))) {
        next.poll = sp.poll;
        updated++;
      }
      byId.set(sp.id, next);
    }
  }
  // Borrados: Telegram no avisa al bot cuando se borra un post, así que se detecta
  // por comparación: lo guardado que ya no aparece en el canal, se borró.
  // ANTES el rango solo cubría del post más viejo del scrape al más nuevo: un post
  // borrado más viejo que el scrape (p. ej. la bienvenida, id 2) quedaba fuera del
  // rango y no se borraba nunca. AHORA, si el scrape cubrió TODA la historia
  // (complete), cualquier id guardado que falte está borrado, sin importar lo viejo
  // que sea. Si el scrape quedó incompleto, solo se borra dentro del rango cubierto
  // para no borrar por error. Un post de menos de 10 minutos nunca se borra por
  // aquí: t.me/s aún puede no haberlo indexado y el webhook es la fuente de esos.
  const scrapedIds = new Set(scraped.map((s) => s.id));
  if (scrapedIds.size) {
    const minId = Math.min(...scrapedIds);
    const maxId = Math.max(...scrapedIds);
    const drop = (id) => {
      if (scrapedIds.has(id)) return false;
      const p = byId.get(id);
      if (p && p.date && now - p.date < 600) return false;
      return complete || (id >= minId && id <= maxId);
    };
    for (const id of [...byId.keys()]) {
      if (drop(id)) { byId.delete(id); deleted++; }
    }
    const car = await getBlogCarousel();
    const keptCar = car.filter((s) => !drop(s.id));
    if (keptCar.length !== car.length) await saveBlogCarousel(keptCar);
    const alert = await getBlogAlert();
    if (alert && drop(alert.id)) await clearBlogAlert();
  }
  const saved = await saveBlogPosts([...byId.values()]);
  await kvSetRaw(BLOG_REFRESH_KEY, String(now));
  return { ok: true, cached: false, added, updated, deleted, total: saved.length };
}
