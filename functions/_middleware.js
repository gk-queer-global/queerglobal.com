// Staging password gate for every page on this Pages project (production and preview hosts).
// Credentials come from the Pages secrets BASIC_AUTH_USER and BASIC_AUTH_PASS.
// If either secret is missing the site stays closed rather than going public.
// Repeated failed logins from one client get 429 before the password is checked
// (functions/_lib/login-throttle.js, GKT-2204).

import { clientKey, loginThrottleFor, tooManyLoginAttempts } from "./_lib/login-throttle.js";

const REALM = "QueerGlobal staging";

function unauthorized() {
  return new Response("Authentication required", {
    status: 401,
    headers: {
      "WWW-Authenticate": `Basic realm="${REALM}", charset="UTF-8"`,
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Robots-Tag": "noindex, nofollow",
    },
  });
}

function safeEqual(a, b) {
  const enc = new TextEncoder();
  const x = enc.encode(a);
  const y = enc.encode(b);
  const len = Math.max(x.length, y.length);
  let diff = x.length ^ y.length;
  for (let i = 0; i < len; i++) diff |= (x[i] || 0) ^ (y[i] || 0);
  return diff === 0;
}

export function isAuthorized(header, user, pass) {
  if (!user || !pass) return false;
  if (!header || !header.startsWith("Basic ")) return false;
  let decoded;
  try {
    decoded = atob(header.slice(6));
  } catch {
    return false;
  }
  const i = decoded.indexOf(":");
  if (i < 0) return false;
  const okUser = safeEqual(decoded.slice(0, i), user);
  const okPass = safeEqual(decoded.slice(i + 1), pass);
  return okUser && okPass;
}

/**
 * The login check with a limit on failed attempts. Returns a response to send
 * instead of the page, or null when the request may go through. A locked-out
 * client gets 429 before its credentials are checked, so a right guess during
 * the lockout doesn't get in. Only requests that sent an Authorization header
 * count as failures, so a browser's first request (which brings up the login
 * prompt) doesn't.
 * @param {Request} request
 * @param {Record<string, any>} env
 * @param {{ caches?: { default?: Cache } }} [globals]
 * @returns {Promise<Response|null>}
 */
export async function gate(request, env, globals = globalThis) {
  const header = request.headers.get("Authorization");
  const ok = () => isAuthorized(header, env.BASIC_AUTH_USER, env.BASIC_AUTH_PASS);
  try {
    const throttle = loginThrottleFor(env, globals);
    if (!throttle) return ok() ? null : unauthorized();
    const client = await clientKey(request);
    const state = await throttle.check(client);
    if (state.blocked) return tooManyLoginAttempts(state.retryAfterSeconds);
    if (ok()) return null;
    if (header) {
      const after = await throttle.recordFailure(client);
      if (after.blocked) return tooManyLoginAttempts(after.retryAfterSeconds);
    }
    return unauthorized();
  } catch {
    // Never let a counter failure open the site or reveal storage details.
    return new Response("Sign-in temporarily unavailable", {
      status: 503,
      headers: { "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow" },
    });
  }
}

export async function onRequest(context) {
  const { request, env, next } = context;
  const denied = await gate(request, env);
  if (denied) return denied;
  const res = await next();
  const out = new Response(res.body, res);
  out.headers.set("X-Robots-Tag", "noindex, nofollow");
  return out;
}