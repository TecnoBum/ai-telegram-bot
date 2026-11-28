// Enlace Llamadas — API de señalización para llamadas de audio entre usuarios.
// Vive en el proyecto del bot (TecnoBum/ai-telegram-bot) y usa su Upstash KV.
// Sin cuentas ni contraseñas: cada teléfono se identifica por su código ENL-XXXXXX.
//
//   POST ?op=registro   {code, name}            -> registra el código con el nombre
//   GET  ?op=usuario&code=ENL-XXXXXX           -> nombre del código, o 404
//   POST ?op=llamar     {from, fromName, to, offer} -> crea la llamada, devuelve {id}
//   GET  ?op=entrantes&code=ENL-XXXXXX         -> llamadas que te están sonando
//   GET  ?op=estado&id=..&code=ENL-XXXXXX      -> estado + respuesta + ICE del otro
//   POST ?op=responder  {id, from, answer}      -> el destinatario contesta
//   POST ?op=rechazar   {id, from}              -> el destinatario rechaza
//   POST ?op=hielo      {id, from, candidate}   -> un candidato ICE para el otro
//   POST ?op=colgar     {id, from}              -> termina la llamada
//
// La app sondea `entrantes` (destinatario) y `estado` (el que llama y, ya en
// llamada, los dos) cada 2-3 segundos. El audio va directo entre teléfonos
// por WebRTC (STUN de Google/Cloudflare + TURN público Open Relay); por este
// servidor solo pasan la oferta, la respuesta y los candidatos ICE.

import {
  registrar, buscarUsuario, llamar, entrantes, estado,
  responder, rechazar, hielo, colgar, kvStore,
} from "./llamadas-lib.js";

const OPS = { registro: registrar, llamar, responder, rechazar, hielo, colgar };

function readBody(req) {
  return new Promise((resolve) => {
    if (req.body && typeof req.body === "object") return resolve(req.body);
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      try { resolve(raw ? JSON.parse(raw) : {}); } catch { resolve({}); }
    });
    req.on("error", () => resolve({}));
  });
}

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") { res.status(204).end(); return; }
  const op = String(req.query?.op || "");
  const store = kvStore();
  try {
    if (req.method === "GET" && op === "usuario") {
      return res.status(200).json(await buscarUsuario(store, req.query.code));
    }
    if (req.method === "GET" && op === "entrantes") {
      return res.status(200).json(await entrantes(store, req.query.code));
    }
    if (req.method === "GET" && op === "estado") {
      return res.status(200).json(await estado(store, { id: req.query.id, code: req.query.code }));
    }
    if (req.method === "POST" && OPS[op]) {
      const body = await readBody(req);
      return res.status(200).json(await OPS[op](store, body));
    }
    return res.status(400).json({ ok: false, error: "operacion-no-valida" });
  } catch (e) {
    const status = e?.status && Number.isInteger(e.status) ? e.status : 500;
    return res.status(status).json({ ok: false, error: e?.message || "error-del-servidor" });
  }
}
