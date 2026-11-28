// Enlace Llamadas — lógica de señalización (sin depender de Vercel ni de KV).
// El servidor guarda: usuarios por código, llamadas activas y candidatos ICE.
// La tienda (store) es {get, set, del}; hay adaptador en memoria (pruebas y
// respaldo local) y adaptador Upstash KV (producción, mismas env vars del bot).
// Los códigos son ENL-XXXXXX: 6 caracteres sin 0/O/1/I para dictarlos por voz.

export const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export const CODE_RE = /^ENL-[A-Z0-9]{6}$/;
const CALL_TTL = 300; // la llamada vive 5 min en el servidor (basta para contestar)
const ACTIVE_TTL = 120; // el índice de llamada activa vive 2 min
const INCOMING_TTL = 120;
const MAX_ICE = 40; // candidatos por lado y por llamada
const MAX_SDP = 8192; // oferta/respuesta SDP, como texto
const MAX_CANDIDATE = 2048;

export function generarCodigo(randomValues) {
  const bytes = randomValues || crypto.getRandomValues(new Uint8Array(6));
  let code = "ENL-";
  for (let i = 0; i < 6; i++) code += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  return code;
}

export function validarNombre(name) {
  const n = String(name || "").normalize("NFKC").trim().replace(/\s+/g, " ");
  if (n.length < 2 || n.length > 40) return null;
  if (!/^[\p{L}\p{N}][\p{L}\p{M}\p{N} ._\-']*$/u.test(n)) return null;
  return n;
}

export function validarCodigo(code) {
  return typeof code === "string" && CODE_RE.test(code) ? code : null;
}

function fail(error, status = 400) {
  const e = new Error(error);
  e.status = status;
  return e;
}

const userKey = (code) => `llamadas:usuario:${code}`;
const callKey = (id) => `llamadas:llamada:${id}`;
const activeKey = (from, to) => `llamadas:activa:${from}:${to}`;
const incomingKey = (to) => `llamadas:entrantes:${to}`;

function newCallId(randomValues) {
  const bytes = randomValues || crypto.getRandomValues(new Uint8Array(12));
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function isLive(call, now) {
  return call && (call.state === "llamando" || call.state === "contestada")
    && now - call.created < 120000;
}

async function getCall(store, id) {
  if (typeof id !== "string" || !/^[a-f0-9]{24}$/.test(id)) throw fail("llamada-no-valida", 400);
  const call = await store.get(callKey(id));
  if (!call) throw fail("llamada-no-existe", 404);
  return call;
}

async function saveCall(store, call) {
  await store.set(callKey(call.id), call, CALL_TTL);
}

export async function registrar(store, { code, name }) {
  const c = validarCodigo(code);
  if (!c) throw fail("codigo-no-valido", 400);
  const n = validarNombre(name);
  if (!n) throw fail("nombre-no-valido", 400);
  const prev = await store.get(userKey(c));
  if (prev && prev.name !== n) throw fail("codigo-en-uso", 409);
  const user = { code: c, name: n, seen: Date.now() };
  await store.set(userKey(c), user);
  return { ok: true, code: c, name: n };
}

export async function buscarUsuario(store, code) {
  const c = validarCodigo(code);
  if (!c) throw fail("codigo-no-valido", 400);
  const user = await store.get(userKey(c));
  if (!user) throw fail("contacto-no-registrado", 404);
  return { ok: true, code: user.code, name: user.name };
}

export async function llamar(store, { from, fromName, to, offer }) {
  const f = validarCodigo(from);
  const t = validarCodigo(to);
  if (!f || !t) throw fail("codigo-no-valido", 400);
  if (f === t) throw fail("no-te-puedes-llamar", 400);
  const n = validarNombre(fromName);
  if (!n) throw fail("nombre-no-valido", 400);
  if (!offer || offer.type !== "offer" || typeof offer.sdp !== "string"
    || !offer.sdp || offer.sdp.length > MAX_SDP) throw fail("oferta-no-valida", 400);
  const dest = await store.get(userKey(t));
  if (!dest) throw fail("contacto-no-registrado", 404);
  // Si ya hay una llamada viva entre los dos, devolverla (reintento del que llama).
  const prevId = await store.get(activeKey(f, t));
  if (prevId) {
    const prev = await store.get(callKey(prevId));
    if (isLive(prev, Date.now())) return { ok: true, id: prev.id, existente: true };
  }
  const call = {
    id: newCallId(), from: f, to: t, fromName: n,
    offer: { type: "offer", sdp: offer.sdp },
    answer: null, state: "llamando", created: Date.now(),
    iceFrom: [], iceTo: [],
  };
  await saveCall(store, call);
  await store.set(activeKey(f, t), call.id, ACTIVE_TTL);
  const list = (await store.get(incomingKey(t))) || [];
  list.push(call.id);
  await store.set(incomingKey(t), list.slice(-10), INCOMING_TTL);
  return { ok: true, id: call.id };
}

export async function entrantes(store, code) {
  const c = validarCodigo(code);
  if (!c) throw fail("codigo-no-valido", 400);
  const ids = (await store.get(incomingKey(c))) || [];
  const now = Date.now();
  const llamadas = [];
  for (const id of ids) {
    const call = await store.get(callKey(id));
    if (call && call.to === c && call.state === "llamando" && now - call.created < 90000) {
      llamadas.push({ id: call.id, from: call.from, fromName: call.fromName, created: call.created });
    }
  }
  return { ok: true, llamadas };
}

export async function estado(store, { id, code }) {
  const c = validarCodigo(code);
  if (!c) throw fail("codigo-no-valido", 400);
  const call = await getCall(store, id);
  if (call.from !== c && call.to !== c) throw fail("no-eres-parte", 403);
  const peerIce = c === call.from ? call.iceTo : call.iceFrom;
  return {
    ok: true,
    call: {
      id: call.id, from: call.from, to: call.to, fromName: call.fromName,
      state: call.state, created: call.created,
      answer: c === call.from ? call.answer : null,
      offer: c === call.to ? call.offer : null,
      ice: peerIce,
    },
  };
}

export async function responder(store, { id, from, answer }) {
  const f = validarCodigo(from);
  if (!f) throw fail("codigo-no-valido", 400);
  if (!answer || answer.type !== "answer" || typeof answer.sdp !== "string"
    || !answer.sdp || answer.sdp.length > MAX_SDP) throw fail("respuesta-no-valida", 400);
  const call = await getCall(store, id);
  if (call.to !== f) throw fail("solo-el-destinatario-responde", 403);
  if (call.state !== "llamando") throw fail("la-llamada-ya-no-esta-sonando", 409);
  call.answer = { type: "answer", sdp: answer.sdp };
  call.state = "contestada";
  await saveCall(store, call);
  return { ok: true };
}

export async function rechazar(store, { id, from }) {
  const f = validarCodigo(from);
  if (!f) throw fail("codigo-no-valido", 400);
  const call = await getCall(store, id);
  if (call.to !== f) throw fail("solo-el-destinatario-rechaza", 403);
  if (call.state !== "llamando") throw fail("la-llamada-ya-no-esta-sonando", 409);
  call.state = "rechazada";
  await saveCall(store, call);
  await store.del(activeKey(call.from, call.to));
  return { ok: true };
}

export async function hielo(store, { id, from, candidate }) {
  const f = validarCodigo(from);
  if (!f) throw fail("codigo-no-valido", 400);
  if (!candidate || typeof candidate.candidate !== "string" || !candidate.candidate
    || candidate.candidate.length > MAX_CANDIDATE) throw fail("candidato-no-valido", 400);
  const call = await getCall(store, id);
  if (call.from !== f && call.to !== f) throw fail("no-eres-parte", 403);
  if (call.state !== "llamando" && call.state !== "contestada") throw fail("llamada-terminada", 409);
  const side = f === call.from ? "iceFrom" : "iceTo";
  const list = call[side];
  if (list.length >= MAX_ICE) throw fail("demasiados-candidatos", 429);
  list.push({ candidate: candidate.candidate, sdpMid: candidate.sdpMid ?? null, sdpMLineIndex: candidate.sdpMLineIndex ?? null });
  await saveCall(store, call);
  return { ok: true };
}

export async function colgar(store, { id, from }) {
  const f = validarCodigo(from);
  if (!f) throw fail("codigo-no-valido", 400);
  const call = await getCall(store, id);
  if (call.from !== f && call.to !== f) throw fail("no-eres-parte", 403);
  call.state = "terminada";
  await saveCall(store, call);
  await store.del(activeKey(call.from, call.to));
  return { ok: true };
}

// ---- Tiendas ----

// En memoria (pruebas y respaldo local): respeta TTL en segundos.
export function memoryStore() {
  const m = new Map();
  return {
    async get(k) {
      const e = m.get(k);
      if (!e) return null;
      if (e.exp && Date.now() > e.exp) { m.delete(k); return null; }
      return e.val;
    },
    async set(k, v, ttlSec) {
      m.set(k, { val: v, exp: ttlSec ? Date.now() + ttlSec * 1000 : 0 });
    },
    async del(k) { m.delete(k); },
  };
}

// Upstash KV por REST (mismas env vars del bot: KV_REST_API_URL/TOKEN).
export function kvStore(env = process.env) {
  const url = env.KV_REST_API_URL || "";
  const token = env.KV_REST_API_TOKEN || "";
  const mem = memoryStore();
  if (!url || !token) return mem;
  async function cmd(c) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 4000);
    try {
      const r = await fetch(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify(c), signal: ctrl.signal,
      });
      const j = await r.json().catch(() => ({}));
      if (j.error) return null;
      return j.result ?? null;
    } catch {
      return null;
    } finally {
      clearTimeout(t);
    }
  }
  return {
    async get(k) {
      const v = await cmd(["GET", k]);
      if (v === null || v === undefined) return null;
      try { return JSON.parse(v); } catch { return null; }
    },
    async set(k, v, ttlSec) {
      const val = JSON.stringify(v);
      if (ttlSec) await cmd(["SET", k, val, "EX", String(ttlSec)]);
      else await cmd(["SET", k, val]);
    },
    async del(k) { await cmd(["DEL", k]); },
  };
}
