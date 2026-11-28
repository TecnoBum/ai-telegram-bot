// Bot de Telegram multi-herramienta 100% GRATIS y SIN LLAVES — webhook para Vercel (v2.2).
// Chat generativo con memoria (KV de Vercel/Upstash, con fallback en memoria),
// respuestas con formato, y herramientas de todo tipo, todas sin registrarse:
//   Chat IA + código + resumir/explicar/ideas/poemas/historias/recetas/horóscopo:
//     Pollinations (GPT-OSS 20B)
//   Imágenes: Pollinations (flux, sana) · QR: qrserver · Voz: Google TTS
//   Wiki: Wikipedia · Clima: Open-Meteo · Traducir: Google Translate
//   Convertir: ExchangeRate-API · Noticias: Google News RSS · Chistes: JokeAPI
//   Música: iTunes Search · Cripto: CoinGecko · Dólar informal: tasas-cuba
//   Acortar: is.gd · Encuestas y dados: API nativa de Telegram
// El token del bot vive en TELEGRAM_BOT_TOKEN. WEBHOOK_SECRET protege el webhook.
// KV_REST_API_URL y KV_REST_API_TOKEN (opcionales) activan la memoria persistente.
// ALLOWED_USER_ID (opcional) restringe el bot a un solo usuario de Telegram.

const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const SECRET = process.env.WEBHOOK_SECRET || "";
const ALLOWED_USER_ID = process.env.ALLOWED_USER_ID || "";
const TG = TOKEN ? `https://api.telegram.org/bot${TOKEN}/` : "";
const KV_URL = process.env.KV_REST_API_URL || "";
const KV_TOKEN = process.env.KV_REST_API_TOKEN || "";

// BlogBum: el bot, como admin del canal, recibe los posts y los guarda para el blog.
import {
  BLOG_CHANNEL,
  BLOG_CHANNEL_ID,
  BLOG_ADMIN_ID,
  normalizeChannelPost,
  parseBlogCommand,
  saveBlogAlert,
  clearBlogAlert,
  deleteBlogPost,
  addBlogCarouselSlide,
  clearBlogCarousel,
  upsertBlogPost,
  refreshBlogbum,
} from "./blogbum-lib.js";

// ---- Utilidades ----
async function fetchWithTimeout(url, opts = {}, ms = 50000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { ...opts, signal: ctrl.signal });
  } finally {
    clearTimeout(t);
  }
}
function decodeEntities(s) {
  return String(s || "")
    .replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n));
}
function escapeHtml(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// Markdown del modelo -> HTML de Telegram (b, i, code, pre, a, viñetas).
function md2html(input) {
  let s = String(input || "");
  const pres = [];
  s = s.replace(/```(\w*)\n?([\s\S]*?)```/g, (_, __, code) => {
    pres.push("<pre>" + escapeHtml(code.replace(/\n$/, "")) + "</pre>");
    return "\u0000" + (pres.length - 1) + "\u0000";
  });
  s = escapeHtml(s);
  s = s.replace(/`([^`\n]+)`/g, "<code>$1</code>");
  s = s.replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>");
  s = s.replace(/__([^_]+)__/g, "<b>$1</b>");
  s = s.replace(/(^|[^*\w])\*([^*\n]+)\*/g, "$1<i>$2</i>");
  s = s.replace(/(^|[^_\w])_([^_\n]+)_/g, "$1<i>$2</i>");
  s = s.replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2">$1</a>');
  s = s.replace(/^(?:-|\*)\s+/gm, "• ");
  s = s.replace(/\u0000(\d+)\u0000/g, (_, i) => pres[+i]);
  return s;
}

// Partir HTML largo en trozos <=4000 sin romper etiquetas b/i/code/pre/a.
function splitHtml(html, max = 4000) {
  const parts = [];
  let rest = html;
  while (rest.length > max) {
    let cut = rest.lastIndexOf("\n\n", max);
    if (cut < 1000) cut = rest.lastIndexOf("\n", max);
    if (cut < 1000) cut = max;
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n+/, "");
  }
  if (rest) parts.push(rest);
  const TAG = /<\/?(b|i|code|pre|a)(\s[^>]*)?>/g;
  const out = [];
  let open = [];
  for (const chunk of parts) {
    const stack = [...open];
    let m;
    TAG.lastIndex = 0;
    while ((m = TAG.exec(chunk))) {
      const full = m[0];
      if (full.startsWith("</")) {
        const idx = stack.lastIndexOf(full.slice(2, -1).split(" ")[0]);
        if (idx >= 0) stack.splice(idx, 1);
      } else {
        stack.push(full);
      }
    }
    const prefix = open.map((t) => t).join("");
    const suffix = [...stack].reverse().map((t) => "</" + t.slice(1).split(/[\s>]/)[0] + ">").join("");
    out.push(prefix + chunk + suffix);
    open = stack;
  }
  return out;
}

// ---- Cliente Telegram ----
async function tg(method, body) {
  const r = await fetch(TG + method, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({}));
  if (!j.ok) console.error("TG error", method, JSON.stringify(j).slice(0, 400));
  return j;
}
async function sendHtml(chatId, html, extra = {}) {
  let last = null;
  for (const c of splitHtml(html)) {
    last = await tg("sendMessage", { chat_id: chatId, text: c, parse_mode: "HTML", ...extra });
    if (!last.ok) {
      // Si Telegram rechaza el HTML (etiqueta rota), reintentar como texto plano.
      last = await tg("sendMessage", { chat_id: chatId, text: c.replace(/<[^>]+>/g, ""), ...extra });
    }
  }
  return last;
}
async function sendMessage(chatId, text, extra = {}) {
  return sendHtml(chatId, escapeHtml(text), extra);
}
const typing = (chatId) => tg("sendChatAction", { chat_id: chatId, action: "typing" });
async function withTyping(chatId, fn) {
  await typing(chatId);
  const timer = setInterval(() => typing(chatId).catch(() => {}), 4000);
  try {
    return await fn();
  } finally {
    clearInterval(timer);
  }
}
// Subida multipart (para el mp3 de /voz): Telegram no siempre descarga el audio
// desde la URL de Google, así que lo bajamos aquí y lo subimos nosotros.
async function sendAudioUpload(chatId, bytes, filename, caption) {
  const boundary = "----botboundary" + Math.random().toString(36).slice(2);
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="chat_id"\r\n\r\n${chatId}\r\n` +
    `--${boundary}\r\nContent-Disposition: form-data; name="caption"\r\n\r\n${caption}\r\n` +
    `--${boundary}\r\nContent-Disposition: form-data; name="audio"; filename="${filename}"\r\nContent-Type: audio/mpeg\r\n\r\n`
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  const body = Buffer.concat([head, Buffer.from(bytes), tail]);
  const r = await fetch(TG + "sendAudio", {
    method: "POST",
    headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` },
    body,
  });
  const j = await r.json().catch(() => ({}));
  if (!j.ok) console.error("TG sendAudio error", JSON.stringify(j).slice(0, 300));
  return j;
}

// ---- Memoria (KV de Upstash; si no hay KV, mapa en memoria del proceso) ----
const memFallback = new Map();
async function kvCmd(cmd) {
  if (!KV_URL || !KV_TOKEN) return null;
  try {
    const r = await fetchWithTimeout(KV_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${KV_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify(cmd),
    }, 3000); // KV lento no puede frenar la respuesta: 3 s como máximo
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
async function storeGet(key) {
  if (KV_URL && KV_TOKEN) {
    const v = await kvCmd(["GET", key]);
    if (v === null || v === undefined) return null;
    try {
      return JSON.parse(v);
    } catch {
      return v;
    }
  }
  const e = memFallback.get(key);
  if (!e) return null;
  if (e.exp && Date.now() > e.exp) {
    memFallback.delete(key);
    return null;
  }
  return e.val;
}
async function storeSet(key, val, ttlSec = 604800) {
  if (KV_URL && KV_TOKEN) {
    await kvCmd(["SET", key, JSON.stringify(val), "EX", String(ttlSec)]);
    return;
  }
  memFallback.set(key, { val, exp: Date.now() + ttlSec * 1000 });
}
async function storeDel(key) {
  if (KV_URL && KV_TOKEN) {
    await kvCmd(["DEL", key]);
    return;
  }
  memFallback.delete(key);
}
const histKey = (chatId) => `hist:${chatId}`;
const nameKey = (chatId) => `name:${chatId}`;
const notesKey = (chatId) => `notes:${chatId}`;
async function getHistory(chatId) {
  const h = await storeGet(histKey(chatId));
  return Array.isArray(h) ? h : [];
}
async function pushHistory(chatId, role, content) {
  const h = await getHistory(chatId);
  h.push({ role, content: String(content).slice(0, 4000) });
  await storeSet(histKey(chatId), h.slice(-20), 604800); // últimas 10 conversaciones, 7 días
}

// ---- IA generativa (Pollinations, sin llave) ----
function personaPrompt(userName) {
  let p =
    "Eres Bumi, el asistente personal de TecnoBum en Telegram. Hablas español con tono cercano y claro, " +
    "como un amigo que sabe de tecnología. Responde de forma completa pero sin rollo; usa listas cuando ayuden. " +
    "Puedes usar formato Markdown simple (**negrita**, *cursiva*, `código`, listas con -). " +
    "Si te preguntan quién eres, di que eres Bumi, el bot multi-IA de TecnoBum. " +
    "Nunca inventes datos: si no sabes algo, dilo y ofrece buscarlo o explicarlo con lo que sabes.";
  if (userName) p += ` El usuario se llama ${userName}; úsalo de vez en cuando de forma natural.`;
  return p;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function pollinations(messages, opts = {}) {
  // Pollinations (tier anónimo) devuelve TEXTO PLANO, no JSON con choices,
  // y a veces 402 "Free limit reached: 1 reply every 45 seconds per IP".
  // El código viejo hacía r.json() sobre ese texto, sacaba choices undefined
  // y lanzaba "respuesta vacía del modelo" en TODOS los mensajes normales.
  const models = ["openai", "openai-fast"];
  let lastErr = new Error("respuesta vacía del modelo");
  for (let attempt = 0; attempt < 4; attempt++) {
    const model = models[Math.min(attempt, models.length - 1)];
    let waitHint = 0;
    try {
      const r = await fetchWithTimeout("https://text.pollinations.ai/", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model,
          messages,
          temperature: opts.temperature ?? 0.7,
          max_tokens: opts.maxTokens ?? 2500,
          seed: Math.floor(Math.random() * 100000),
        }),
      });
      const raw = await r.text().catch(() => "");
      const m = /wait (\d+) seconds/i.exec(raw);
      if (m) waitHint = Math.min(+m[1], 12);
      let text = "";
      let parsed = null;
      try { parsed = JSON.parse(raw); } catch { parsed = null; }
      if (parsed && typeof parsed === "object") {
        if (parsed.error) throw new Error(typeof parsed.error === "string" ? parsed.error : parsed.error?.message || `HTTP ${r.status}`);
        text = parsed?.choices?.[0]?.message?.content || parsed?.choices?.[0]?.text || "";
      } else if (r.ok) {
        text = raw.trim(); // texto plano: el cuerpo ES la respuesta
      }
      if (text) return String(text).trim();
      lastErr = new Error("respuesta vacía del modelo");
      console.error("Pollinations vacía", `HTTP ${r.status} modelo ${model} cuerpo: ${raw.slice(0, 200)}`);
    } catch (e) {
      lastErr = e;
      console.error("Pollinations fallo", String(e).slice(0, 200));
    }
    if (attempt < 3) await sleep((waitHint || 4 + attempt * 4) * 1000);
  }
  throw lastErr;
}
async function askAI(messages, opts) {
  return pollinations(messages, opts);
}
// Chat con memoria: envía el historial y guarda el intercambio.
async function chatAI(chatId, userText, userName) {
  const history = await getHistory(chatId);
  const messages = [{ role: "system", content: personaPrompt(userName) }, ...history, { role: "user", content: userText }];
  const answer = await askAI(messages);
  // Guardar el historial sin esperar: la respuesta no debe frenarse por KV.
  pushHistory(chatId, "user", userText).catch(() => {});
  pushHistory(chatId, "assistant", answer).catch(() => {});
  return answer;
}
async function oneShot(prompt, system) {
  return askAI([
    { role: "system", content: system || personaPrompt(null) },
    { role: "user", content: prompt },
  ]);
}

// ---- Herramientas gratuitas ----
async function wikiSummary(topic) {
  const url =
    "https://es.wikipedia.org/w/api.php?action=query&format=json&prop=extracts&exintro=1&explaintext=1&titles=" +
    encodeURIComponent(topic);
  const r = await fetchWithTimeout(url, {}, 20000);
  const j = await r.json().catch(() => ({}));
  const pages = j?.query?.pages || {};
  const page = Object.values(pages)[0];
  if (!page || page.missing) throw new Error("no encontré ese tema en Wikipedia");
  const extract = (page.extract || "").trim();
  if (!extract) throw new Error("Wikipedia no tiene resumen para ese tema");
  return { title: page.title, extract: extract.slice(0, 1500), url: "https://es.wikipedia.org/wiki/" + encodeURIComponent(page.title.replace(/ /g, "_")) };
}
const WMO = {
  0: "despejado", 1: "casi despejado", 2: "parcialmente nublado", 3: "nublado",
  45: "niebla", 48: "niebla con escarcha", 51: "llovizna ligera", 53: "llovizna",
  55: "llovizna intensa", 61: "lluvia ligera", 63: "lluvia", 65: "lluvia intensa",
  71: "nieve ligera", 73: "nieve", 75: "nieve intensa", 77: "granizo fino",
  80: "chubascos ligeros", 81: "chubascos", 82: "chubascos violentos",
  85: "chubascos de nieve", 86: "chubascos de nieve intensos",
  95: "tormenta eléctrica", 96: "tormenta con granizo", 99: "tormenta con granizo fuerte",
};
async function weatherFor(city) {
  const g = await fetchWithTimeout(
    "https://geocoding-api.open-meteo.com/v1/search?name=" + encodeURIComponent(city) + "&count=1&language=es&format=json",
    {}, 20000
  );
  const gj = await g.json().catch(() => ({}));
  const place = gj?.results?.[0];
  if (!place) throw new Error("no encontré esa ciudad");
  const w = await fetchWithTimeout(
    `https://api.open-meteo.com/v1/forecast?latitude=${place.latitude}&longitude=${place.longitude}&current=temperature_2m,relative_humidity_2m,weather_code,wind_speed_10m&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max&forecast_days=3&timezone=auto`,
    {}, 20000
  );
  const wj = await w.json().catch(() => ({}));
  const c = wj?.current;
  if (!c) throw new Error("no pude leer el clima ahora mismo");
  const name = [place.name, place.admin1, place.country].filter(Boolean).join(", ");
  let out = `${name}\n${WMO[c.weather_code] || "clima"} · ${c.temperature_2m}°C\nHumedad ${c.relative_humidity_2m}% · Viento ${c.wind_speed_10m} km/h`;
  const d = wj?.daily;
  if (d?.time?.length > 1) {
    const fmtDay = (iso) => {
      try {
        return new Date(iso + "T12:00:00").toLocaleDateString("es-ES", { weekday: "short", day: "numeric", month: "short" });
      } catch {
        return iso;
      }
    };
    out += "\n\nPróximos días:";
    for (let i = 1; i < d.time.length; i++) {
      out += `\n${fmtDay(d.time[i])}: ${d.temperature_2m_max[i]}°/${d.temperature_2m_min[i]}° · lluvia ${d.precipitation_probability_max?.[i] ?? "?"}%`;
    }
  }
  return out;
}
async function translateOnce(text, target) {
  const url =
    "https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=" + target + "&dt=t&q=" +
    encodeURIComponent(text);
  const r = await fetchWithTimeout(url, {}, 20000);
  const j = await r.json().catch(() => null);
  if (!j || !j[0]) throw new Error("no pude traducir ahora mismo");
  const out = j[0].map((p) => p[0] || "").join("");
  const src = j[2] || "auto";
  return { out, src };
}
async function translateAuto(text) {
  const first = await translateOnce(text, "en");
  if (first.src === "en") {
    const second = await translateOnce(text, "es");
    return { from: "EN", to: "ES", out: second.out };
  }
  return { from: (first.src || "AUTO").toUpperCase(), to: "EN", out: first.out };
}
async function convert(amount, from, to) {
  const r = await fetchWithTimeout("https://open.er-api.com/v6/latest/" + encodeURIComponent(from.toUpperCase()), {}, 20000);
  const j = await r.json().catch(() => ({}));
  if (j?.result !== "success") throw new Error("esa moneda no existe o no pude leer la tasa");
  const rate = j.rates?.[to.toUpperCase()];
  if (!rate) throw new Error("no hay tasa para " + to.toUpperCase());
  const value = amount * rate;
  const fmt = (n) => n.toLocaleString("es-ES", { maximumFractionDigits: 2 });
  return `${fmt(amount)} ${from.toUpperCase()} = ${fmt(value)} ${to.toUpperCase()}\nTasa oficial: 1 ${from.toUpperCase()} = ${fmt(rate)} ${to.toUpperCase()}`;
}
async function newsFor(topic) {
  const url =
    "https://news.google.com/rss/search?q=" + encodeURIComponent(topic) + "&hl=es-419&gl=CU&ceid=CU:es-419";
  const r = await fetchWithTimeout(url, { headers: { "User-Agent": "Mozilla/5.0" } }, 20000);
  const xml = await r.text();
  const items = [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].slice(0, 5);
  if (!items.length) throw new Error("no encontré noticias de ese tema");
  const lines = items.map(([_, body], i) => {
    const title = decodeEntities((body.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || "");
    const link = decodeEntities((body.match(/<link>([\s\S]*?)<\/link>/) || [])[1] || "");
    const clean = title.replace(/\s+-\s+[^-]+$/, "").trim();
    return `${i + 1}. ${clean}\n${link}`;
  });
  return `Noticias: ${topic}\n\n${lines.join("\n\n")}`;
}
async function jokeEs() {
  const r = await fetchWithTimeout(
    "https://v2.jokeapi.dev/joke/Any?lang=es&type=single&blacklistFlags=nsfw,racist,sexist,explicit",
    {}, 20000
  );
  const j = await r.json().catch(() => ({}));
  if (j?.error || !j?.joke) throw new Error("no encontré chiste ahora mismo");
  return j.joke;
}
async function shortenUrl(url) {
  if (!/^https?:\/\//i.test(url)) throw new Error("pásame un enlace que empiece por http");
  const r = await fetchWithTimeout("https://is.gd/create.php?format=simple&url=" + encodeURIComponent(url), {}, 20000);
  const t = (await r.text()).trim();
  if (!r.ok || !t.startsWith("https://")) throw new Error("no pude acortar ese enlace");
  return t;
}
async function musicSearch(q) {
  const r = await fetchWithTimeout(
    "https://itunes.apple.com/search?term=" + encodeURIComponent(q) + "&media=music&limit=5",
    {}, 20000
  );
  const j = await r.json().catch(() => ({}));
  const results = (j?.results || []).filter((x) => x.trackName);
  if (!results.length) throw new Error("no encontré esa canción");
  return results.map((x) => ({
    track: x.trackName, artist: x.artistName, album: x.collectionName || "",
    preview: x.previewUrl || "", url: x.trackViewUrl || "",
  }));
}
const COINS = {
  btc: "bitcoin", bitcoin: "bitcoin", eth: "ethereum", ethereum: "ethereum",
  usdt: "tether", tether: "tether", bnb: "binancecoin", sol: "solana", solana: "solana",
  xrp: "ripple", doge: "dogecoin", dogecoin: "dogecoin", ada: "cardano", trx: "tron", ltc: "litecoin",
};
async function cryptoPrice(q) {
  const id = COINS[q.toLowerCase()] || q.toLowerCase();
  const r = await fetchWithTimeout(
    "https://api.coingecko.com/api/v3/simple/price?ids=" + encodeURIComponent(id) + "&vs_currencies=usd",
    {}, 20000
  );
  const j = await r.json().catch(() => ({}));
  const price = j?.[id]?.usd;
  if (!price) throw new Error("no encontré esa cripto (prueba: btc, eth, usdt, sol, xrp, doge)");
  let cup = "";
  try {
    const t = await fetchWithTimeout("https://tasas-cuba-tecnobum.vercel.app/tasas.json", {}, 15000);
    const tj = await t.json().catch(() => ({}));
    const usd = tj?.informal?.USD;
    if (usd) cup = `\n~${(price * usd).toLocaleString("es-ES", { maximumFractionDigits: 0 })} CUP (tasa informal)`;
  } catch {}
  return `${id.toUpperCase()}: $${price.toLocaleString("en-US", { maximumFractionDigits: 2 })} USD${cup}`;
}
async function dolarCuba() {
  const r = await fetchWithTimeout("https://tasas-cuba-tecnobum.vercel.app/tasas.json", {}, 20000);
  const j = await r.json().catch(() => ({}));
  const inf = j?.informal;
  const of = j?.oficial;
  if (!inf) throw new Error("no pude leer las tasas ahora mismo");
  const fmt = (n) => n?.toLocaleString("es-ES", { maximumFractionDigits: 2 });
  let out = `Tasa informal en Cuba (${j.fecha || "sin fecha"})`;
  for (const code of ["USD", "EUR", "MLC", "GBP", "CAD", "ZELLE"]) {
    if (inf[code] !== undefined) out += `\n${code}: ${fmt(inf[code])} CUP`;
  }
  if (of?.USD) out += `\n\nOficial: USD ${fmt(of.USD)} CUP · EUR ${fmt(of.EUR)} CUP`;
  return out;
}
function ttsChunks(text) {
  const words = text.split(/\s+/);
  const chunks = [];
  let cur = "";
  for (const w of words) {
    if ((cur + " " + w).trim().length > 180) {
      if (cur) chunks.push(cur.trim());
      cur = w;
    } else {
      cur = (cur + " " + w).trim();
    }
  }
  if (cur) chunks.push(cur.trim());
  return chunks.slice(0, 5);
}
function cubaTime() {
  const now = new Date();
  const fmt = (tz) => now.toLocaleString("es-ES", { timeZone: tz, weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" });
  return `La Habana: ${fmt("America/Havana")}\nMiami: ${fmt("America/New_York")}\nMadrid: ${fmt("Europe/Madrid")}\nCiudad de México: ${fmt("America/Mexico_City")}`;
}

const CODE_PROMPT =
  "Eres un programador experto dentro de un bot de Telegram. Responde SOLO con código, sin explicaciones fuera del código. " +
  "Si hace falta una aclaración mínima, ponla como comentario dentro del código. Usa formato Markdown para el código.";
async function sendAI(chatId, text) {
  return sendHtml(chatId, md2html(text));
}

// ---- Textos del bot ----
function startText() {
  return (
    "Hola, soy Bumi, tu bot multi-IA de TecnoBum. Todo gratis y sin llaves, y ahora recuerdo nuestra conversación.\n\n" +
    "💬 Chat generativo\n" +
    "• Escríbeme lo que sea y te respondo con memoria\n" +
    "• Y entiende pedidos con palabras normales, sin comandos: «cuéntame un chiste», «cómo está el dólar», «hazme un QR de mi web», «qué hora es en Madrid»\n" +
    "• /nuevo — empezar una conversación nueva\n" +
    "• /nombre <tu nombre> — para que te llame por tu nombre\n\n" +
    "✨ Crear con IA\n" +
    "• /codigo <pedido> — te escribo código\n" +
    "• /resumir <texto> — resumen en puntos (o responde a un mensaje con /resumir)\n" +
    "• /explica <tema> — explicado fácil\n" +
    "• /idea <tema> — 5 ideas\n" +
    "• /poema <tema> — un poema\n" +
    "• /historia <tema> — un cuento corto\n" +
    "• /receta <plato> — receta paso a paso\n" +
    "• /horoscopo <signo> — tu horóscopo\n" +
    "• /define <palabra> — qué significa\n" +
    "• /consejo — un consejo útil\n" +
    "• /chiste — un chiste en español\n\n" +
    "🖼️ Imágenes y voz\n" +
    "• /img <descripción> — creo una imagen (flux)\n" +
    "• /img sana: <descripción> — imagen con el modelo sana\n" +
    "• /voz <texto> — te lo leo en voz alta (o /voz en: <texto>)\n" +
    "• /qr <texto o enlace> — código QR\n\n" +
    "🔍 Buscar y saber\n" +
    "• /wiki <tema> — resumen de Wikipedia\n" +
    "• /clima <ciudad> — clima actual y 3 días\n" +
    "• /traducir <texto> — español ↔ inglés automático\n" +
    "• /convertir <cantidad> <DE> <A> — monedas, tasa oficial\n" +
    "• /dolar — tasa informal del dólar en Cuba\n" +
    "• /precio <cripto> — precio de bitcoin, ethereum y más\n" +
    "• /musica <canción> — busca la canción y escucha el adelanto\n" +
    "• /noticias [tema] — titulares del día (por defecto: Cuba)\n" +
    "• /acortar <enlace> — enlace corto\n\n" +
    "🎲 Diversión y notas\n" +
    "• /encuesta <pregunta> | <op1> | <op2> — crea una encuesta\n" +
    "• /dado — tira un dado\n" +
    "• /hora — hora en La Habana y el mundo\n" +
    "• /recordar <nota> — guardo una nota\n" +
    "• /notas — tus notas guardadas\n" +
    "• /olvidar [n] — borra una nota o todas\n\n" +
    "• /help — esta ayuda"
  );
}

// ---- Lenguaje natural: entender pedidos sin comandos ----
const pendingKey = (chatId) => `pending:${chatId}`;
function norm(s) {
  return String(s || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/\s+/g, " ").trim();
}
// Como norm() pero con mapa de índices: permite extraer el argumento del texto
// original (con mayúsculas y tildes) a partir de una coincidencia en el texto normalizado.
function normMap(s) {
  const orig = String(s || "");
  let out = "";
  const map = [];
  let prevSpace = true;
  for (let i = 0; i < orig.length; i++) {
    const n = orig[i].toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
    for (const c of n) {
      if (c === " " || c === "\t" || c === "\n" || c === "\r") {
        if (prevSpace) continue;
        prevSpace = true;
        out += " ";
        map.push(i);
      } else {
        prevSpace = false;
        out += c;
        map.push(i);
      }
    }
  }
  if (prevSpace && out.endsWith(" ")) {
    out = out.slice(0, -1);
    map.pop();
  }
  return { text: out, map };
}
const CURR = {
  dolar: "USD", dolares: "USD", usd: "USD", euro: "EUR", euros: "EUR", eur: "EUR",
  peso: "CUP", pesos: "CUP", cup: "CUP", mlc: "MLC", libra: "GBP", libras: "GBP", gbp: "GBP",
  "peso mexicano": "MXN", "pesos mexicanos": "MXN", mxn: "MXN", real: "BRL", reales: "BRL", brl: "BRL",
  yen: "JPY", yenes: "JPY", jpy: "JPY",
};
const CITY_TZ = {
  "la habana": "America/Havana", habana: "America/Havana", madrid: "Europe/Madrid",
  barcelona: "Europe/Madrid", miami: "America/New_York", "nueva york": "America/New_York",
  mexico: "America/Mexico_City", "ciudad de mexico": "America/Mexico_City",
  "buenos aires": "America/Argentina/Buenos_Aires", bogota: "America/Bogota",
  caracas: "America/Caracas", lima: "America/Lima", santiago: "America/Santiago",
  "sao paulo": "America/Sao_Paulo", londres: "Europe/London", paris: "Europe/Paris",
  berlin: "Europe/Berlin", tokio: "Asia/Tokyo", pekin: "Asia/Shanghai", moscu: "Europe/Moscow",
  toronto: "America/Toronto", "los angeles": "America/Los_Angeles",
  roma: "Europe/Rome", lisboa: "Europe/Lisbon",
};
function timeForCity(city) {
  const tz = CITY_TZ[norm(city)];
  if (!tz) return `No sé la zona horaria de ${city}.\n\n${cubaTime()}`;
  const s = new Date().toLocaleString("es-ES", {
    timeZone: tz, weekday: "long", day: "numeric", month: "long", hour: "2-digit", minute: "2-digit",
  });
  return `${city}: ${s}`;
}
// Devuelve {action, arg} para ejecutar, {ask, action} para preguntar qué falta,
// o null si es conversación normal (cae al chat con memoria).
function detectIntent(text, msg) {
  const { text: t, map } = normMap(text);
  // g(m, i): grupo i de la coincidencia, recortado del texto ORIGINAL (con mayúsculas y tildes).
  const g = (m, i) => {
    const idx = m.indices && m.indices[i];
    if (!idx || idx[0] == null || idx[1] <= idx[0]) return "";
    return text.slice(map[idx[0]], map[idx[1] - 1] + 1);
  };
  const reply = repliedText(msg);
  const ask = (action, question) => ({ ask: question, action });
  let m;
  if (/^(que puedes hacer|que sabes hacer|ayuda|que comandos tienes|muestrame los comandos|que puedes hacer por mi)/.test(t))
    return { action: "start", arg: "" };
  if (/(empezamos de nuevo|empecemos de cero|olvida lo que hablamos|borra la conversacion|empezar de nuevo|empezar desde cero)/.test(t))
    return { action: "nuevo", arg: "" };
  m = t.match(/^(me llamo|mi nombre es)\s+(.+)$/d);
  if (m) return { action: "nombre", arg: g(m, 2) };
  m = t.match(/^(recuerda que|anota|apunta|guarda que|recuerdame)\s+(.+)$/d);
  if (m) return { action: "recordar", arg: g(m, 2) };
  if (/^(que tengo guardado|que me anotaste|mis notas|que notas tengo|ver mis notas)$/.test(t))
    return { action: "notas", arg: "" };
  m = t.match(/^(olvida|borra)\s+(la nota|mis notas|todo)(?:\s+(\d+))?$/d);
  if (m) return { action: "olvidar", arg: g(m, 3) };
  if (/\bchiste\b/.test(t) || /hazme reir/.test(t)) return { action: "chiste", arg: "" };
  if (/(tira|lanza)\s+(un|el)\s+dado/.test(t)) return { action: "dado", arg: "" };
  if (/dame un consejo/.test(t) || t === "un consejo") return { action: "consejo", arg: "" };
  m = t.match(/que hora es(?:\s+en\s+(.+))?/d);
  if (m) return { action: "hora", arg: g(m, 1) };
  m = t.match(/(\d+(?:[.,]\d+)?)\s*([a-z ]+?)\s+(?:en|a)\s+([a-z ]+)/d);
  if (m) {
    const from = CURR[norm(g(m, 2))];
    const toW = norm(g(m, 3));
    const to = CURR[toW] || CURR[toW.split(/\s+/).slice(0, 2).join(" ")] || CURR[toW.split(/\s+/)[0]];
    if (from && to) return { action: "convertir", arg: `${g(m, 1).replace(",", ".")} ${from} ${to}` };
  }
  if (/dolar/.test(t) && /(cuanto|precio|a cuanto|como esta|tasa)/.test(t)) return { action: "dolar", arg: "" };
  m = t.match(/(precio|cuanto vale|a cuanto esta|cuanto cuesta)\s+(?:el\s+|la\s+)?(bitcoin|btc|ethereum|eth|usdt|tether|solana|sol|xrp|dogecoin|doge|cardano|ada|tron|trx|litecoin|ltc|bnb)\b/d);
  if (m) return { action: "precio", arg: g(m, 2) };
  m = t.match(/^precio\s+(?:del\s+|de\s+)?(bitcoin|btc|ethereum|eth|usdt|tether|solana|sol|xrp|dogecoin|doge|cardano|ada|tron|trx|litecoin|ltc|bnb)\b/d);
  if (m) return { action: "precio", arg: g(m, 1) };
  const climaQ = "¿En qué ciudad quieres el clima?";
  m = t.match(/^(?:el\s+)?clima(?:\s+(?:en|de|para)\s+(.+))?$/d);
  if (m) return g(m, 1) ? { action: "clima", arg: g(m, 1) } : ask("clima", climaQ);
  m = t.match(/^como esta el clima(?:\s+en\s+(.+))?$/d);
  if (m) return g(m, 1) ? { action: "clima", arg: g(m, 1) } : ask("clima", climaQ);
  m = t.match(/^que tal el clima(?:\s+en\s+(.+))?$/d);
  if (m) return g(m, 1) ? { action: "clima", arg: g(m, 1) } : ask("clima", climaQ);
  m = t.match(/^dime el clima(?:\s+en\s+(.+))?$/d);
  if (m) return g(m, 1) ? { action: "clima", arg: g(m, 1) } : ask("clima", climaQ);
  m = t.match(/^que clima(?: hay)?(?:\s+en\s+(.+))?$/d);
  if (m) return g(m, 1) ? { action: "clima", arg: g(m, 1) } : ask("clima", climaQ);
  m = t.match(/que\s+tiempo\s+hace(?:\s+en\s+(.+))?$/d);
  if (m) return g(m, 1) ? { action: "clima", arg: g(m, 1) } : ask("clima", climaQ);
  m = t.match(/como\s+esta\s+el\s+tiempo(?:\s+en\s+(.+))?$/d);
  if (m) return g(m, 1) ? { action: "clima", arg: g(m, 1) } : ask("clima", climaQ);
  m = t.match(/hace\s+(frio|calor)\s+en\s+(.+)/d);
  if (m) return { action: "clima", arg: g(m, 2) };
  m = t.match(/noticias(?:\s+(?:de|sobre)\s+(.+))?/d);
  if (m) return { action: "noticias", arg: g(m, 1) };
  if (/ultimas noticias/.test(t)) return { action: "noticias", arg: "" };
  m = t.match(/que pasa en\s+(.+)/d);
  if (m) return { action: "noticias", arg: g(m, 1) };
  m = t.match(/como se dice\s+(.+?)\s+en\s+(ingles|espanol)/d);
  if (m) return { action: "traducir", arg: g(m, 1) };
  m = t.match(/^(traduce|traduceme)\s+(esto:?)?\s*(.+)?$/d);
  if (m) return g(m, 3) ? { action: "traducir", arg: g(m, 3) } : reply ? { action: "traducir", arg: "" } : ask("traducir", "¿Qué texto traduzco?");
  m = t.match(/^(resumeme|resume|hazme un resumen(?: de)?|resumen de)\s*(esto:?)?\s*(.+)?$/d);
  if (m) return g(m, 3) ? { action: "resumir", arg: g(m, 3) } : reply ? { action: "resumir", arg: "" } : ask("resumir", "Pásame el texto que quieres resumir.");
  m = t.match(/^(explicame|explica)\s+(.+)$/d);
  if (m) return { action: "explica", arg: g(m, 2) };
  m = t.match(/^que significa\s+(.+)$/d);
  if (m) return { action: "define", arg: g(m, 1) };
  m = t.match(/^(dame\s+)?ideas?\s+(para|de|sobre)?\s*(.+)$/d);
  if (m && g(m, 3)) return { action: "idea", arg: g(m, 3) };
  m = t.match(/^(hazme|escribeme|crea|escribe)\s+un\s+poema\s*(?:de|sobre)?\s*(.+)?$/d);
  if (m) return { action: "poema", arg: g(m, 2) };
  m = t.match(/^(cuentame|dime|escribe)\s+(un\s+)?(cuento|historia)\s*(?:de|sobre)?\s*(.+)?$/d);
  if (m) return { action: "historia", arg: g(m, 4) };
  m = t.match(/^(receta de|como se hace|como cocino|como preparo|como se prepara)\s+(.+)$/d);
  if (m) return { action: "receta", arg: g(m, 2) };
  m = t.match(/^horoscopo(?:\s+(?:de|del)\s+(.+))?$/d);
  if (m) return g(m, 1) ? { action: "horoscopo", arg: g(m, 1) } : ask("horoscopo", "¿De qué signo? Por ejemplo: leo, aries.");
  if (/que dice mi horoscopo/.test(t)) return ask("horoscopo", "¿De qué signo? Por ejemplo: leo, aries.");
  m = t.match(/^(crea|haz|genera|dibujame|creame|hazme|quiero)\s+(una\s+)?(imagen|foto|dibujo)\s+(?:de\s+)?(.+)$/d);
  if (m) return { action: "img", arg: g(m, 4) };
  m = t.match(/^imagen\s+de\s+(.+)$/d);
  if (m) return { action: "img", arg: g(m, 1) };
  m = t.match(/^(leeme|lee esto|dime esto en voz|leelo)(:?)\s*(.+)?$/d);
  if (m) return g(m, 3) ? { action: "voz", arg: g(m, 3) } : reply ? { action: "voz", arg: "" } : ask("voz", "¿Qué texto quieres escuchar?");
  m = t.match(/^(haz|crea|generame|hazme)\s+(un\s+)?(codigo\s+)?qr\s*(?:de|para|con)?\s*(.+)?$/d);
  if (m) return g(m, 4) ? { action: "qr", arg: g(m, 4) } : ask("qr", "¿Qué pongo en el QR? Puede ser un texto o un enlace.");
  m = t.match(/^qr\s+(?:de\s+)?(.+)$/d);
  if (m) return { action: "qr", arg: g(m, 1) };
  m = t.match(/https?:\/\/\S+/d);
  if (/acorta/.test(t) && m) return { action: "acortar", arg: g(m, 0) };
  if (/acorta/.test(t)) return ask("acortar", "Pásame el enlace que quieres acortar.");
  m = t.match(/^(busca|buscame|pon|reproduce)\s+(la\s+)?cancion\s+(.+)$/d);
  if (m) return { action: "musica", arg: g(m, 3) };
  m = t.match(/^quiero escuchar\s+(.+)$/d);
  if (m) return { action: "musica", arg: g(m, 1) };
  m = t.match(/^(que es|quien es|que sabes de|hablame de|dime que es)\s+(.+)$/d);
  if (m) return { action: "wiki", arg: g(m, 2) };
  m = t.match(/^(haz|crea)\s+una\s+encuesta[:\s]+(.+)$/d);
  if (m) return { action: "encuesta", arg: g(m, 2) };
  m = t.match(/^(escribeme|hazme|creame)\s+(un\s+)?(codigo|programa|script|funcion)\b\s*(.+)?$/d);
  if (m) return g(m, 4) ? { action: "codigo", arg: g(m, 4) } : ask("codigo", "¿Qué código quieres que escriba?");
  return null;
}

// ---- Manejadores ----
function repliedText(msg) {
  return (msg.reply_to_message?.text || "").trim();
}
async function handleMessage(msg) {
  const chatId = msg.chat.id;
  const userId = msg.from?.id;
  const text = (msg.text || "").trim();
  console.log("msg from", userId, "chat", chatId, "len", text.length);

  if (ALLOWED_USER_ID && String(userId) !== String(ALLOWED_USER_ID)) {
    await sendMessage(chatId, "Este bot es privado.");
    return;
  }
  if (!text) return;

  // Lenguaje natural: sin comandos, el bot entiende qué quieres y lo hace.
  // Si no entiende la intención, cae al chat con memoria de abajo.
  let effective = text;
  if (text.startsWith("/")) {
    await storeDel(pendingKey(chatId));
  } else {
    const intent = detectIntent(text, msg);
    if (intent) {
      if (intent.ask) {
        await storeSet(pendingKey(chatId), { action: intent.action }, 600);
        await sendMessage(chatId, intent.ask);
        return;
      }
      await storeDel(pendingKey(chatId));
      effective = "/" + intent.action + (intent.arg ? " " + intent.arg : "");
    } else {
      const pending = await storeGet(pendingKey(chatId));
      if (pending?.action) {
        await storeDel(pendingKey(chatId));
        effective = "/" + pending.action + " " + text;
      }
    }
  }

  const cmd = (name) => effective === name || effective.startsWith(name + " ") || effective.startsWith(name + "@");
  const arg = (name) => effective.replace(new RegExp("^" + name + "(@\\w+)?\\s*"), "").trim();
  const userName = await storeGet(nameKey(chatId)).catch(() => null);

  try {
    if (cmd("/start") || cmd("/help")) {
      await sendMessage(chatId, startText());
      return;
    }
    if (cmd("/nuevo")) {
      await storeDel(histKey(chatId));
      await sendMessage(chatId, "Listo, empezamos de cero. ¿De qué hablamos?");
      return;
    }
    if (cmd("/nombre")) {
      const name = arg("/nombre").slice(0, 40);
      if (!name) {
        await sendMessage(chatId, "Dime tu nombre: /nombre Johan");
        return;
      }
      await storeSet(nameKey(chatId), name, 2592000);
      await sendMessage(chatId, `Encantado, ${name}. Ya me acordaré de ti.`);
      return;
    }
    if (cmd("/recordar")) {
      const note = arg("/recordar").slice(0, 200);
      if (!note) {
        await sendMessage(chatId, "Dime qué guardo: /recordar comprar pan mañana");
        return;
      }
      const notes = (await storeGet(notesKey(chatId))) || [];
      if (!Array.isArray(notes)) throw new Error("notas corruptas");
      notes.push(note);
      await storeSet(notesKey(chatId), notes.slice(-20), 2592000);
      await sendMessage(chatId, `Guardado. Tienes ${notes.length} nota(s). Verlas: /notas`);
      return;
    }
    if (cmd("/notas")) {
      const notes = (await storeGet(notesKey(chatId))) || [];
      if (!notes.length) {
        await sendMessage(chatId, "No tienes notas guardadas. Usa /recordar <nota>.");
        return;
      }
      await sendMessage(chatId, "Tus notas:\n" + notes.map((n, i) => `${i + 1}. ${n}`).join("\n"));
      return;
    }
    if (cmd("/olvidar")) {
      const n = parseInt(arg("/olvidar"), 10);
      const notes = (await storeGet(notesKey(chatId))) || [];
      if (!isNaN(n) && notes[n - 1]) {
        notes.splice(n - 1, 1);
        await storeSet(notesKey(chatId), notes, 2592000);
        await sendMessage(chatId, `Borrada la nota ${n}.`);
      } else {
        await storeDel(notesKey(chatId));
        await sendMessage(chatId, "Borré todas tus notas.");
      }
      return;
    }
    if (cmd("/resumir")) {
      const input = arg("/resumir") || repliedText(msg);
      if (!input) {
        await sendMessage(chatId, "Pásame un texto o responde a un mensaje con /resumir.");
        return;
      }
      const out = await withTyping(chatId, () =>
        oneShot(
          `Resume este texto en español, en 5 puntos como máximo, sin perder lo esencial:\n\n${input.slice(0, 6000)}`,
          "Eres un editor experto que resume con precisión y brevedad."
        )
      );
      await sendAI(chatId, out);
      return;
    }
    if (cmd("/explica")) {
      const topic = arg("/explica");
      if (!topic) {
        await sendMessage(chatId, "Dime qué explico: /explica qué es un agujero negro");
        return;
      }
      const out = await withTyping(chatId, () =>
        oneShot(`Explica "${topic}" de forma sencilla, como si se lo explicaras a un niño de 10 años, con un ejemplo cotidiano.`, personaPrompt(userName))
      );
      await sendAI(chatId, out);
      return;
    }
    if (cmd("/idea")) {
      const topic = arg("/idea");
      if (!topic) {
        await sendMessage(chatId, "Dime sobre qué quieres ideas: /idea negocio en Cuba");
        return;
      }
      const out = await withTyping(chatId, () =>
        oneShot(`Dame 5 ideas creativas y concretas sobre: ${topic}. Cada idea con título y una línea de cómo llevarla a cabo.`, personaPrompt(userName))
      );
      await sendAI(chatId, out);
      return;
    }
    if (cmd("/poema")) {
      const topic = arg("/poema") || "la vida";
      const out = await withTyping(chatId, () =>
        oneShot(`Escribe un poema corto y bonito sobre: ${topic}.`, "Eres un poeta cubano de verso claro y emotivo.")
      );
      await sendAI(chatId, out);
      return;
    }
    if (cmd("/historia")) {
      const topic = arg("/historia") || "un pescador de La Habana";
      const out = await withTyping(chatId, () =>
        oneShot(`Escribe un cuento corto (menos de 300 palabras) sobre: ${topic}. Con inicio, giro y final.`, "Eres un narrador cubano de cuentos cortos.")
      );
      await sendAI(chatId, out);
      return;
    }
    if (cmd("/receta")) {
      const dish = arg("/receta");
      if (!dish) {
        await sendMessage(chatId, "Dime qué cocinamos: /receta arroz congrí");
        return;
      }
      const out = await withTyping(chatId, () =>
        oneShot(`Dame la receta de ${dish}: ingredientes con cantidades y pasos numerados, para 4 personas. Si es cubana, con su toque tradicional.`, personaPrompt(userName))
      );
      await sendAI(chatId, out);
      return;
    }
    if (cmd("/horoscopo")) {
      const sign = arg("/horoscopo");
      if (!sign) {
        await sendMessage(chatId, "Dime tu signo: /horoscopo leo");
        return;
      }
      const out = await withTyping(chatId, () =>
        oneShot(`Escribe el horóscopo de hoy para ${sign}: amor, dinero y salud, en 3 líneas cada uno, con tono positivo y un número de la suerte.`, "Eres un astrólogo ameno.")
      );
      await sendAI(chatId, out);
      return;
    }
    if (cmd("/define")) {
      const word = arg("/define");
      if (!word) {
        await sendMessage(chatId, "Dime qué palabra: /define serendipia");
        return;
      }
      const out = await withTyping(chatId, () =>
        oneShot(`Define "${word}" en español: qué significa, de dónde viene si se sabe, y un ejemplo de uso en una frase. Breve y claro.`, personaPrompt(userName))
      );
      await sendAI(chatId, out);
      return;
    }
    if (cmd("/consejo")) {
      const out = await withTyping(chatId, () =>
        oneShot("Dame un consejo útil y concreto para el día de hoy, algo que de verdad se pueda aplicar, en 3 líneas como máximo.", personaPrompt(userName))
      );
      await sendAI(chatId, out);
      return;
    }
    if (cmd("/chiste")) {
      try {
        const joke = await jokeEs();
        await sendMessage(chatId, joke);
      } catch {
        const out = await withTyping(chatId, () =>
          oneShot("Cuenta un chiste corto y bueno en español.", "Eres un humorista de chistes cortos.")
        );
        await sendAI(chatId, out);
      }
      return;
    }
    if (cmd("/codigo")) {
      const prompt = arg("/codigo");
      if (!prompt) {
        await sendMessage(chatId, "Dime qué código quieres: /codigo una función en Python que sume dos números");
        return;
      }
      const out = await withTyping(chatId, () => oneShot(prompt, CODE_PROMPT));
      await sendAI(chatId, out);
      return;
    }
    if (cmd("/img")) {
      const raw = arg("/img");
      if (!raw) {
        await sendMessage(chatId, "Dime qué imagen quieres: /img un gato astronauta en La Habana");
        return;
      }
      let model = "flux";
      let prompt = raw;
      const m = raw.match(/^(flux|sana)\s*:\s*(.+)$/i);
      if (m) {
        model = m[1].toLowerCase();
        prompt = m[2];
      }
      await withTyping(chatId, async () => {
        const seed = Math.floor(Math.random() * 100000);
        const url =
          "https://image.pollinations.ai/prompt/" + encodeURIComponent(prompt) +
          `?model=${model}&width=1024&height=1024&nologo=true&seed=${seed}`;
        const r = await tg("sendPhoto", { chat_id: chatId, photo: url, caption: prompt.slice(0, 900) });
        if (!r.ok) throw new Error("no pude generar la imagen");
      });
      return;
    }
    if (cmd("/voz")) {
      const raw = arg("/voz") || repliedText(msg);
      if (!raw) {
        await sendMessage(chatId, "Dime qué quieres escuchar: /voz Hola, soy tu bot");
        return;
      }
      let lang = "es";
      let spoken = raw;
      const lm = raw.match(/^(es|en|fr|de|it|pt)\s*:\s*(.+)$/i);
      if (lm) {
        lang = lm[1].toLowerCase();
        spoken = lm[2];
      }
      await withTyping(chatId, async () => {
        for (const chunk of ttsChunks(spoken)) {
          const url =
            "https://translate.google.com/translate_tts?ie=UTF-8&q=" + encodeURIComponent(chunk) + "&tl=" + lang + "&client=gtx";
          const r = await fetchWithTimeout(url, { headers: { "User-Agent": "Mozilla/5.0" } }, 20000);
          if (!r.ok) throw new Error("no pude generar el audio");
          const buf = Buffer.from(await r.arrayBuffer());
          const sent = await sendAudioUpload(chatId, buf, "voz.mp3", chunk.slice(0, 200));
          if (!sent.ok) throw new Error("no pude enviar el audio");
        }
      });
      return;
    }
    if (cmd("/qr")) {
      const data = arg("/qr");
      if (!data) {
        await sendMessage(chatId, "Dime qué pongo en el QR: /qr https://tecnobum.github.io/mis-apks/");
        return;
      }
      const url = "https://api.qrserver.com/v1/create-qr-code/?size=512x512&data=" + encodeURIComponent(data);
      const r = await tg("sendPhoto", { chat_id: chatId, photo: url, caption: data.slice(0, 900) });
      if (!r.ok) await sendMessage(chatId, "No pude generar el QR, inténtalo de nuevo.");
      return;
    }
    if (cmd("/acortar")) {
      const url = arg("/acortar");
      if (!url) {
        await sendMessage(chatId, "Pásame el enlace: /acortar https://ejemplo.com/pagina-larga");
        return;
      }
      const short = await withTyping(chatId, () => shortenUrl(url));
      await sendMessage(chatId, `Enlace corto:\n${short}`);
      return;
    }
    if (cmd("/musica")) {
      const q = arg("/musica");
      if (!q) {
        await sendMessage(chatId, "Dime qué canción: /musica Chan Chan");
        return;
      }
      const results = await withTyping(chatId, () => musicSearch(q));
      const lines = results.map((x, i) => `${i + 1}. ${x.track} — ${x.artist}${x.album ? ` (${x.album})` : ""}\n${x.url}`);
      await sendMessage(chatId, `Música: ${q}\n\n${lines.join("\n\n")}`);
      if (results[0]?.preview) {
        await tg("sendAudio", { chat_id: chatId, audio: results[0].preview, caption: `${results[0].track} — ${results[0].artist} (adelanto)` }).catch(() => {});
      }
      return;
    }
    if (cmd("/precio")) {
      const q = arg("/precio") || "bitcoin";
      const out = await withTyping(chatId, () => cryptoPrice(q));
      await sendMessage(chatId, out);
      return;
    }
    if (cmd("/dolar")) {
      const out = await withTyping(chatId, () => dolarCuba());
      await sendMessage(chatId, out);
      return;
    }
    if (cmd("/wiki")) {
      const topic = arg("/wiki");
      if (!topic) {
        await sendMessage(chatId, "Dime el tema: /wiki La Habana");
        return;
      }
      const w = await withTyping(chatId, () => wikiSummary(topic));
      await sendMessage(chatId, `${w.title}\n\n${w.extract}\n\n${w.url}`);
      return;
    }
    if (cmd("/clima")) {
      const city = arg("/clima");
      if (!city) {
        await sendMessage(chatId, "Dime la ciudad: /clima La Habana");
        return;
      }
      const out = await withTyping(chatId, () => weatherFor(city));
      await sendMessage(chatId, out);
      return;
    }
    if (cmd("/traducir")) {
      const input = arg("/traducir") || repliedText(msg);
      if (!input) {
        await sendMessage(chatId, "Dime qué traduzco: /traducir Hello world");
        return;
      }
      const t = await withTyping(chatId, () => translateAuto(input));
      await sendMessage(chatId, `${t.from} → ${t.to}\n${t.out}`);
      return;
    }
    if (cmd("/convertir")) {
      const parts = arg("/convertir").split(/\s+/);
      if (parts.length !== 3 || isNaN(parseFloat(parts[0]))) {
        await sendMessage(chatId, "Así: /convertir 100 USD CUP");
        return;
      }
      const out = await withTyping(chatId, () => convert(parseFloat(parts[0]), parts[1], parts[2]));
      await sendMessage(chatId, out);
      return;
    }
    if (cmd("/noticias")) {
      const topic = arg("/noticias") || "Cuba";
      const out = await withTyping(chatId, () => newsFor(topic));
      await sendMessage(chatId, out);
      return;
    }
    if (cmd("/encuesta")) {
      const parts = arg("/encuesta").split("|").map((s) => s.trim()).filter(Boolean);
      if (parts.length < 3) {
        await sendMessage(chatId, "Así: /encuesta ¿Pizza o pasta? | Pizza | Pasta | Las dos");
        return;
      }
      const r = await tg("sendPoll", {
        chat_id: chatId,
        question: parts[0].slice(0, 255),
        options: parts.slice(1, 11).map((t) => ({ text: t.slice(0, 100) })),
        is_anonymous: true,
      });
      if (!r.ok) await sendMessage(chatId, "No pude crear la encuesta, inténtalo de nuevo.");
      return;
    }
    if (cmd("/dado")) {
      const emojis = ["🎲", "🎯", "🏀", "⚽", "🎰"];
      await tg("sendDice", { chat_id: chatId, emoji: emojis[Math.floor(Math.random() * emojis.length)] });
      return;
    }
    if (cmd("/hora")) {
      const city = arg("/hora");
      await sendMessage(chatId, city ? timeForCity(city) : cubaTime());
      return;
    }
    if (cmd("/blogbum_actualizar")) {
      if (String(userId) !== BLOG_ADMIN_ID) {
        await sendMessage(chatId, "Ese comando es solo para el dueño del blog.");
        return;
      }
      const r = await withTyping(chatId, () => refreshBlogbum());
      await sendMessage(
        chatId,
        r.cached
          ? `BlogBum ya estaba al día (${r.total} publicaciones).`
          : `BlogBum actualizado: +${r.added} nuevas, ${r.updated} encuestas refrescadas. Total: ${r.total}.`
      );
      return;
    }
    if (effective.startsWith("/")) {
      await sendMessage(chatId, "No conozco ese comando. Prueba /help.");
      return;
    }

    // Mensaje normal -> chat generativo con memoria
    const answer = await withTyping(chatId, () => chatAI(chatId, text, userName));
    await sendAI(chatId, answer);
  } catch (e) {
    console.error("handler error", String(e).slice(0, 300));
    await sendMessage(chatId, `No pude hacerlo ahora mismo: ${String(e.message || e).slice(0, 200)}\n\nPrueba de nuevo o usa /help.`);
  }
}

// ---- BlogBum: posts del canal -> KV del blog ----
async function handleChannelPost(post) {
  const chat = post.chat || {};
  if (chat.username !== BLOG_CHANNEL && chat.id !== BLOG_CHANNEL_ID) return;
  // Comandos del canal: aviso/modal, NO salen como publicaciones.
  const cmd = parseBlogCommand(post.text || post.caption || "");
  if (cmd) {
    // Si este mensaje antes era un post (lo editaron a comando), se borra del feed.
    await deleteBlogPost(post.message_id);
    if (cmd.kind === "clear") await clearBlogAlert();
    else if (cmd.kind === "clear_carousel") await clearBlogCarousel();
    else if (cmd.kind === "carousel") {
      // /carrusel con foto adjunta: la foto entra al carrusel, NO es un post.
      const photos = Array.isArray(post.photo) ? post.photo : [];
      const ph = photos.length ? photos[photos.length - 1] : null;
      if (ph) await addBlogCarouselSlide({ id: post.message_id, file_id: ph.file_id, title: cmd.title || "", date: post.date || Math.floor(Date.now() / 1000) });
    }
    else await saveBlogAlert({ id: post.message_id, kind: cmd.kind, title: cmd.title, body: cmd.body, date: post.date || Math.floor(Date.now() / 1000) });
    return;
  }
  const norm = normalizeChannelPost(post);
  if (!norm) return;
  await upsertBlogPost(norm);
}

// ---- Webhook ----
export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.status(200).json({ ok: true, bot: "ai-telegram-bot", version: "2.2", webhook: "POST updates here" });
    return;
  }
  if (SECRET) {
    const got = req.headers["x-telegram-bot-api-secret-token"];
    if (got !== SECRET) {
      res.status(403).json({ ok: false, error: "bad secret" });
      return;
    }
  }
  if (!TOKEN) {
    res.status(200).json({ ok: false, error: "TELEGRAM_BOT_TOKEN no configurado" });
    return;
  }
  let update = req.body;
  if (typeof update === "string") {
    try {
      update = JSON.parse(update);
    } catch {
      update = {};
    }
  }
  try {
    if (update.message) await handleMessage(update.message);
    if (update.channel_post) await handleChannelPost(update.channel_post);
    if (update.edited_channel_post) await handleChannelPost(update.edited_channel_post);
  } catch (e) {
    console.error("handler error", String(e).slice(0, 300));
  }
  res.status(200).json({ ok: true });
}
