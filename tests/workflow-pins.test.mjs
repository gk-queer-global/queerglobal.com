// GKT-1655: the deploy job holds the Cloudflare API token, so every third-party
// action must be pinned to a full commit SHA (a tag can be moved or hijacked),
// with the version in a comment for people and for Dependabot. Dependabot's
// github-actions entry keeps those pins current.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { describe, test } from "node:test";

const root = new URL("../", import.meta.url);
const workflowDir = new URL(".github/workflows/", root);

/**
 * Every `uses:` reference in a workflow file, with its line number.
 * Handles `- uses:` and `uses:` under a step, quoted or not.
 */
export function usesReferences(text) {
  const refs = [];
  text.split("\n").forEach((line, i) => {
    const m = /^\s*(?:-\s+)?uses:\s*["']?([^"'\s#]+)["']?\s*(#.*)?$/.exec(line);
    if (m) refs.push({ line: i + 1, ref: m[1], comment: (m[2] || "").replace(/^#\s*/, "") });
  });
  return refs;
}

/** Why a reference is not an acceptable pin, or null when it is. */
export function pinProblem({ ref, comment }) {
  if (ref.startsWith("./")) return null; // local action in this repo
  if (ref.startsWith("docker://")) {
    return /@sha256:[0-9a-f]{64}$/.test(ref) ? null : "docker image not pinned by digest";
  }
  const at = ref.lastIndexOf("@");
  if (at < 1) return "no version";
  const [name, version] = [ref.slice(0, at), ref.slice(at + 1)];
  if (!/^[\w.-]+\/[\w.-]+(\/[\w./-]+)?$/.test(name)) return `unexpected action name ${name}`;
  if (!/^[0-9a-f]{40}$/.test(version)) return `pinned to "${version}", not a full commit SHA`;
  if (!/^v?\d+(\.\d+){0,2}\b/.test(comment)) return "missing the version comment (# vX.Y.Z)";
  return null;
}

const workflows = readdirSync(workflowDir).filter((f) => /\.ya?ml$/.test(f));

describe("pin rules", () => {
  test("accepts a full SHA with a version comment, and local actions", () => {
    assert.equal(pinProblem({ ref: "actions/checkout@11d5960a326750d5838078e36cf38b85af677262", comment: "v4.4.0" }), null);
    assert.equal(pinProblem({ ref: "./.github/actions/setup", comment: "" }), null);
  });
  test("rejects tags, branches, short SHAs, missing comments and unpinned images", () => {
    assert.match(pinProblem({ ref: "actions/checkout@v4", comment: "" }), /not a full commit SHA/);
    assert.match(pinProblem({ ref: "actions/checkout@main", comment: "" }), /not a full commit SHA/);
    assert.match(pinProblem({ ref: "actions/checkout@11d5960", comment: "v4.4.0" }), /not a full commit SHA/);
    assert.match(pinProblem({ ref: "actions/checkout@11d5960a326750d5838078e36cf38b85af677262", comment: "" }), /version comment/);
    assert.match(pinProblem({ ref: "actions/checkout", comment: "" }), /no version/);
    assert.match(pinProblem({ ref: "docker://alpine:3", comment: "" }), /digest/);
  });
  test("finds uses: in list items, nested steps and quoted values", () => {
    const refs = usesReferences([
      "steps:",
      "  - uses: actions/checkout@v4",
      "  - name: Deploy",
      "    uses: 'cloudflare/wrangler-action@9acf94ace14e7dc412b076f2c5c20b8ce93c79cd' # v3.15.0",
      "    # uses: commented/out@v1",
    ].join("\n"));
    assert.deepEqual(refs.map((r) => [r.line, r.ref, r.comment]), [
      [2, "actions/checkout@v4", ""],
      [4, "cloudflare/wrangler-action@9acf94ace14e7dc412b076f2c5c20b8ce93c79cd", "v3.15.0"],
    ]);
  });
});

describe("this repo's workflows", () => {
  test("there are workflows to check", () => {
    assert.ok(workflows.length > 0);
  });
  for (const file of workflows) {
    test(`${file}: every action is pinned to a full commit SHA with a version comment`, () => {
      const refs = usesReferences(readFileSync(new URL(file, workflowDir), "utf8"));
      assert.ok(refs.length > 0, "no uses: found; the parser may be out of date");
      const problems = refs.map((r) => [r, pinProblem(r)]).filter(([, p]) => p).map(([r, p]) => `line ${r.line} ${r.ref}: ${p}`);
      assert.deepEqual(problems, []);
    });
  }
  test("Dependabot keeps the github-actions pins current from the repo root", () => {
    const config = readFileSync(new URL(".github/dependabot.yml", root), "utf8");
    assert.match(config, /^version:\s*2\s*$/m);
    const entry = /-\s*package-ecosystem:\s*["']?github-actions["']?\s*\n\s+directory:\s*["']?\/["']?\s*$/m;
    assert.match(config, entry, "a github-actions entry with directory: /");
    const days = /cooldown:\s*\n\s+default-days:\s*(\d+)/.exec(config);
    assert.ok(days && Number(days[1]) >= 3, "a cooldown of at least 3 days before proposing a new release");
  });
});
