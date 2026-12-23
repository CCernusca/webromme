// Worker entry point: HTTP routing, CORS and origin checks.
// Every session-specific request is forwarded to the SessionRoom Durable
// Object addressed by the session code.
//
// Routes:
//   GET  /api/health                      -> { ok, protocol }
//   POST /api/sessions/:code              -> create session (host)   body { name }
//   POST /api/sessions/:code/players      -> join session            body { name }
//   GET  /api/sessions/:code/ws           -> WebSocket upgrade

import { ErrorCode, PROTOCOL_VERSION, isValidSessionCode } from "../../client/js/protocol.js";

export { SessionRoom } from "./session-room.js";

const STATUS_BY_ERROR = {
  [ErrorCode.BAD_REQUEST]: 400,
  [ErrorCode.INVALID_CODE]: 400,
  [ErrorCode.INVALID_NAME]: 400,
  [ErrorCode.FORBIDDEN_ORIGIN]: 403,
  [ErrorCode.SESSION_NOT_FOUND]: 404,
  [ErrorCode.SESSION_EXISTS]: 409,
  [ErrorCode.SESSION_PLAYING]: 409,
  [ErrorCode.SESSION_FULL]: 409,
};

const MAX_BODY_BYTES = 4 * 1024;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin");
    const allowed = parseAllowedOrigins(env.ALLOWED_ORIGINS);
    const originOk = isOriginAllowed(origin, allowed);
    const cors = corsHeaders(origin, originOk);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: originOk ? 204 : 403, headers: cors });
    }
    if (!originOk) return error(ErrorCode.FORBIDDEN_ORIGIN, cors);

    try {
      return await route(request, url, env, cors);
    } catch (err) {
      console.error("unhandled error", err);
      return json(500, { error: ErrorCode.INTERNAL }, cors);
    }
  },
};

async function route(request, url, env, cors) {
  const parts = url.pathname.split("/").filter(Boolean); // ["api", "sessions", code, ...]
  if (parts[0] !== "api") return json(404, { error: ErrorCode.BAD_REQUEST }, cors);

  if (parts.length === 2 && parts[1] === "health" && request.method === "GET") {
    return json(200, { ok: true, protocol: PROTOCOL_VERSION }, cors);
  }

  if (parts[1] !== "sessions" || parts.length < 3) return json(404, { error: ErrorCode.BAD_REQUEST }, cors);
  const code = parts[2];
  if (!isValidSessionCode(code)) return error(ErrorCode.INVALID_CODE, cors);
  // idFromName maps the code deterministically onto one Durable Object id, so
  // the code itself is the registry key: no separate lookup table is needed.
  const room = env.SESSIONS.get(env.SESSIONS.idFromName(code));
  const action = parts.slice(3).join("/");

  if (action === "" && request.method === "POST") {
    const body = await readJson(request);
    if (!body) return error(ErrorCode.BAD_REQUEST, cors);
    return result(await room.create(code, body.name), 201, cors);
  }
  if (action === "players" && request.method === "POST") {
    const body = await readJson(request);
    if (!body) return error(ErrorCode.BAD_REQUEST, cors);
    return result(await room.join(body.name), 201, cors);
  }
  if (action === "ws" && request.method === "GET") {
    // The Durable Object performs the upgrade; the response (101) is passed through.
    return room.fetch(request);
  }
  return json(404, { error: ErrorCode.BAD_REQUEST }, cors);
}

function result(res, okStatus, cors) {
  if (res.error) return error(res.error, cors);
  return json(okStatus, res, cors);
}

function error(code, cors) {
  return json(STATUS_BY_ERROR[code] ?? 400, { error: code }, cors);
}

function json(status, body, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...headers, "Content-Type": "application/json" },
  });
}

async function readJson(request) {
  const length = Number(request.headers.get("Content-Length") ?? 0);
  if (length > MAX_BODY_BYTES) return null;
  try {
    const text = await request.text();
    if (text.length > MAX_BODY_BYTES) return null;
    const body = JSON.parse(text);
    return body && typeof body === "object" ? body : null;
  } catch {
    return null;
  }
}

/** ALLOWED_ORIGINS is a comma separated list; "*" allows every origin. */
export function parseAllowedOrigins(value) {
  return String(value ?? "")
    .split(",")
    .map((o) => o.trim().replace(/\/$/, ""))
    .filter(Boolean);
}

/**
 * Requests without an Origin header come from non-browser clients (curl,
 * tests). They are allowed: CORS only protects browsers, and every
 * state-changing WebSocket message still needs a player token.
 */
export function isOriginAllowed(origin, allowed) {
  if (!origin) return true;
  return allowed.includes("*") || allowed.includes(origin);
}

function corsHeaders(origin, originOk) {
  if (!origin || !originOk) return {};
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}
