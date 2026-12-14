import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import { blankRevision, computeSiteRevision, readRevision, stampSiteRevision } from "./lib/site-revision.mjs";
import { PUBLIC_DIR, runStampCli } from "./stamp-site-revision.mjs";
import { mkdtempTracked } from "./test-helpers/test-temp.mjs";

/** A throwaway copy of a tiny site. */
function tinySite() {
  const dir = mkdtempTracked("site-revision-");
  fs.writeFileSync(path.join(dir, "index.html"), "<html><head><title>T</title>\n</head><body>hi</body></html>\n");
  fs.writeFileSync(path.join(dir, "styles.css"), "body{color:#000}\n");
  return dir;
}

describe("site revision", () => {
  it("stamps a revision that the check then accepts", () => {
    const dir = tinySite();
    const { revision, changed } = stampSiteRevision(dir);
    assert.equal(changed, true);
    assert.match(revision, /^[0-9a-f]{16}$/);
    assert.equal(readRevision(fs.readFileSync(path.join(dir, "index.html"), "utf8")), revision);
    assert.equal(computeSiteRevision(dir), revision, "the stamp does not change the hash it records");
    assert.equal(stampSiteRevision(dir).changed, false, "stamping twice is a no-op");
  });

  it("changes when any asset changes, HTML or not", () => {
    const dir = tinySite();
    const first = stampSiteRevision(dir).revision;
    fs.writeFileSync(path.join(dir, "styles.css"), "body{color:#111}\n");
    assert.notEqual(computeSiteRevision(dir), first);
    const second = stampSiteRevision(dir).revision;
    fs.writeFileSync(path.join(dir, "index.html"), fs.readFileSync(path.join(dir, "index.html"), "utf8").replace("hi", "hello"));
    assert.notEqual(computeSiteRevision(dir), second);
    fs.mkdirSync(path.join(dir, "img"));
    fs.writeFileSync(path.join(dir, "img", "a.svg"), "<svg/>");
    assert.notEqual(computeSiteRevision(dir), second);
  });

  it("reads exactly one revision tag, or none", () => {
    assert.equal(readRevision('<meta name="qg-revision" content="abc">'), "abc");
    assert.equal(readRevision("<title>x</title>"), null);
    assert.equal(readRevision('<meta name="qg-revision" content="a"><meta name="qg-revision" content="b">'), null);
    assert.equal(blankRevision('<meta name="qg-revision" content="abc">'), '<meta name="qg-revision" content="">');
  });

  it("--check fails on a stale stamp and passes after restamping", () => {
    const dir = tinySite();
    stampSiteRevision(dir);
    fs.writeFileSync(path.join(dir, "styles.css"), "body{color:red}\n");
    const errors = [];
    const origError = console.error;
    console.error = (m) => errors.push(m);
    try {
      assert.equal(runStampCli(["--check"], dir), 1);
    } finally {
      console.error = origError;
    }
    assert.match(errors.join("\n"), /npm run stamp:revision/);
    stampSiteRevision(dir);
    assert.equal(runStampCli(["--check"], dir), 0);
  });

  it("the committed public/index.html carries the current revision", () => {
    const recorded = readRevision(fs.readFileSync(path.join(PUBLIC_DIR, "index.html"), "utf8"));
    assert.equal(recorded, computeSiteRevision(PUBLIC_DIR), "run `npm run stamp:revision` after editing public/");
  });
});
