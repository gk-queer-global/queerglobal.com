#!/usr/bin/env node
/**
 * End-to-end check of the staging login limit (GKT-2204) against the real
 * Pages Functions runtime: `wrangler pages dev` serves this repo with
 * functions/_middleware.js in workerd, counting failures in a local D1
 * database bound as LOGIN_THROTTLE_DB.
 *
 * Usage: node scripts/login-throttle-e2e.mjs   (needs network once for npx)
 * Starts wrangler pages dev on a free port with a fresh state folder,
 * throwaway credentials and LOGIN_MAX_FAILURES=3. Sends wrong passwords and
 * checks that the 3rd gets 429 with Retry-After, that the right password is
 * refused during the lockout, that a request without credentials doesn't
 * count, that simultaneous wrong passwords are all counted, and that
 * functions/_lib/ is not served (with or without .js). Nothing leaves the machine
 * except the one-time wrangler download.
 * Ported from mnyon-grandkru/activism-grandkru-hub scripts/login-throttle-e2e.mjs.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const WRANGLER = "wrangler@4.152.0";
const USER = "e2e-user";
const PASS = "e2e-pass-0123456789";
const ROOT = fileURLToPath(new URL("..", import.meta.url));

async function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

const auth = (user, pass) => ({ Authorization: `Basic ${btoa(`${user}:${pass}`)}` });
const REQUEST_TIMEOUT_MS = 10_000;

/** Every request is bounded, so a stalled response can't hang the check. */
function get(url, headers = {}) {
  return fetch(url, { headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
}

/**
 * npx is a .cmd shim on Windows, which Node won't start without a shell. To
 * stay shell-free everywhere, run npm's own npx-cli.js with this Node there;
 * the Windows installer puts npm next to node.exe.
 * @returns {{ command: string, args: string[] }}
 */
export function npxLauncher(platform = process.platform, nodePath = process.execPath) {
  if (platform !== "win32") return { command: "npx", args: [] };
  return { command: nodePath, args: [join(dirname(nodePath), "node_modules", "npm", "bin", "npx-cli.js")] };
}

async function waitUp(base, child, startError) {
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    if (startError.error) throw new Error(`could not start wrangler pages dev: ${startError.error.message}`);
    if (child.exitCode !== null) throw new Error(`wrangler pages dev exited with ${child.exitCode}`);
    try {
      await fetch(`${base}/`, { signal: AbortSignal.timeout(Math.max(1, Math.min(REQUEST_TIMEOUT_MS, deadline - Date.now()))) });
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  throw new Error("wrangler pages dev did not start within 180 s");
}

const port = await freePort();
const state = mkdtempSync(join(tmpdir(), "qg-login-throttle-e2e-"));
const base = `http://127.0.0.1:${port}`;
const launcher = npxLauncher();
const child = spawn(
  launcher.command,
  [
    ...launcher.args,
    "--yes", WRANGLER, "pages", "dev", ".", "--ip", "127.0.0.1", "--port", String(port), "--persist-to", state,
    "--binding", `BASIC_AUTH_USER=${USER}`, "--binding", `BASIC_AUTH_PASS=${PASS}`, "--binding", "LOGIN_MAX_FAILURES=3",
    "--d1", "LOGIN_THROTTLE_DB=login-throttle-e2e",
  ],
  {
    cwd: ROOT,
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32",
    env: { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "1" },
  },
);
const startError = { error: /** @type {Error|null} */ (null) };
child.on("error", (error) => {
  startError.error = error;
});
let log = "";
child.stdout.on("data", (d) => (log += d));
child.stderr.on("data", (d) => (log += d));

const failures = [];
const expect = (ok, message) => (ok ? console.log(`ok - ${message}`) : failures.push(message));
try {
  await waitUp(base, child, startError);
  // Keep the sequence inside one fixed 600 s window, even near its end.
  const windowMs = 600_000;
  const remaining = windowMs - (Date.now() % windowMs);
  if (remaining < 15000) await new Promise((resolve) => setTimeout(resolve, remaining + 100));
  for (let i = 0; i < 4; i++) {
    const res = await get(`${base}/`);
    if (res.status !== 401) failures.push(`no-credentials request ${i + 1} gave ${res.status}, expected 401`);
  }
  const fine = await get(`${base}/`, auth(USER, PASS));
  expect(fine.status === 200, `requests without credentials don't count: right password gives 200 (got ${fine.status})`);
  for (const path of ["/_lib/login-throttle", "/_lib/login-throttle.js"]) {
    const res = await get(`${base}${path}`, auth(USER, PASS));
    const body = await res.text();
    // Pages answers an unknown path with 404 or its index page; it must never run or show the module.
    expect(res.status === 200 || res.status === 404, `${path} gives 200 or 404 (got ${res.status})`);
    expect(!/LoginThrottle|d1CounterStore|login_failures/.test(body), `${path} does not expose the module source`);
  }
  const statuses = [];
  for (let i = 0; i < 3; i++) {
    const res = await get(`${base}/`, auth(USER, "wrong"));
    statuses.push(res.status);
    if (i === 2) expect(Number(res.headers.get("retry-after")) > 0, "429 carries Retry-After");
  }
  expect(statuses.join(",") === "401,401,429", `wrong passwords give 401,401,429 (got ${statuses.join(",")})`);
  const right = await get(`${base}/`, auth(USER, PASS));
  expect(right.status === 429, `right password during lockout gives 429 (got ${right.status})`);
  // Simultaneous wrong passwords from another client: none may be lost, so
  // with a limit of 3, at most 2 of 8 parallel attempts can get 401.
  const parallel = await Promise.all(
    Array.from({ length: 8 }, () => get(`${base}/`, { ...auth(USER, "wrong"), "CF-Connecting-IP": "198.51.100.77" })),
  );
  const unauthorized = parallel.filter((r) => r.status === 401).length;
  expect(unauthorized <= 2 && parallel.every((r) => r.status === 401 || r.status === 429),
    `8 simultaneous wrong passwords give at most 2 x 401, the rest 429 (got ${parallel.map((r) => r.status).join(",")})`);
} catch (error) {
  failures.push(error.message);
} finally {
  // wrangler starts workerd as a grandchild; stop the whole process group.
  try {
    if (child.pid && process.platform !== "win32") process.kill(-child.pid, "SIGTERM");
    else child.kill("SIGTERM");
  } catch {
    child.kill("SIGTERM");
  }
  rmSync(state, { recursive: true, force: true });
}
if (failures.length) {
  console.error(failures.map((f) => `not ok - ${f}`).join("\n"));
  console.error(log.slice(-2000));
  process.exit(1);
}
console.log("login throttle e2e passed");
process.exit(0);
