#!/usr/bin/env node
/**
 * End-to-end check of the staging login limit (GKT-2204) against the real
 * Pages Functions runtime: `wrangler pages dev` serves this repo with
 * functions/_middleware.js in workerd, with its real Cache API.
 *
 * Usage: node scripts/login-throttle-e2e.mjs   (needs network once for npx)
 * Starts wrangler pages dev on a free port with a fresh state folder,
 * throwaway credentials and LOGIN_MAX_FAILURES=3. Sends wrong passwords and
 * checks that the 3rd gets 429 with Retry-After, that the right password is
 * refused during the lockout, that a request without credentials doesn't
 * count, and that functions/_lib/ is not a route. Nothing leaves the machine
 * except the one-time wrangler download.
 * Ported from mnyon-grandkru/activism-grandkru-hub scripts/login-throttle-e2e.mjs.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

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

async function waitUp(base, child) {
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`wrangler pages dev exited with ${child.exitCode}`);
    try {
      await fetch(`${base}/`);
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
const child = spawn(
  "npx",
  [
    "--yes", WRANGLER, "pages", "dev", ".", "--ip", "127.0.0.1", "--port", String(port), "--persist-to", state,
    "--binding", `BASIC_AUTH_USER=${USER}`, "--binding", `BASIC_AUTH_PASS=${PASS}`, "--binding", "LOGIN_MAX_FAILURES=3",
  ],
  { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"], detached: true, env: { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "1" } },
);
let log = "";
child.stdout.on("data", (d) => (log += d));
child.stderr.on("data", (d) => (log += d));

const failures = [];
const expect = (ok, message) => (ok ? console.log(`ok - ${message}`) : failures.push(message));
try {
  await waitUp(base, child);
  // Keep the sequence inside one fixed 600 s window, even near its end.
  const windowMs = 600_000;
  const remaining = windowMs - (Date.now() % windowMs);
  if (remaining < 15000) await new Promise((resolve) => setTimeout(resolve, remaining + 100));
  for (let i = 0; i < 4; i++) {
    const res = await fetch(`${base}/`);
    if (res.status !== 401) failures.push(`no-credentials request ${i + 1} gave ${res.status}, expected 401`);
  }
  const fine = await fetch(`${base}/`, { headers: auth(USER, PASS) });
  expect(fine.status === 200, `requests without credentials don't count: right password gives 200 (got ${fine.status})`);
  const notRoute = await fetch(`${base}/_lib/login-throttle`, { headers: auth(USER, PASS) });
  expect(!(await notRoute.text()).includes("LoginThrottle"), "functions/_lib/ is not served as a route");
  const statuses = [];
  for (let i = 0; i < 3; i++) {
    const res = await fetch(`${base}/`, { headers: auth(USER, "wrong") });
    statuses.push(res.status);
    if (i === 2) expect(Number(res.headers.get("retry-after")) > 0, "429 carries Retry-After");
  }
  expect(statuses.join(",") === "401,401,429", `wrong passwords give 401,401,429 (got ${statuses.join(",")})`);
  const right = await fetch(`${base}/`, { headers: auth(USER, PASS) });
  expect(right.status === 429, `right password during lockout gives 429 (got ${right.status})`);
} catch (error) {
  failures.push(error.message);
} finally {
  // wrangler starts workerd as a grandchild; stop the whole process group.
  try {
    process.kill(-child.pid, "SIGTERM");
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
