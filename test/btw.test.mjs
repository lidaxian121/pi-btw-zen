import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));

test("package.json declares a valid pi-package manifest", () => {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  assert.equal(pkg.name, "pi-btw-zen");
  assert.equal(pkg.license, "Apache-2.0");
  assert.ok(Array.isArray(pkg.keywords) && pkg.keywords.includes("pi-package"));
  assert.deepEqual(pkg.pi?.extensions, ["./extensions/btw.ts"]);
  // Host-provided Pi packages must live in peerDependencies, never dependencies.
  const runtimeDeps = Object.keys(pkg.dependencies ?? {});
  for (const hostPkg of ["@earendil-works/pi-ai", "@earendil-works/pi-coding-agent", "@earendil-works/pi-tui"]) {
    assert.ok(!runtimeDeps.includes(hostPkg), `${hostPkg} must not be in dependencies`);
    assert.equal(pkg.peerDependencies?.[hostPkg], "*");
  }
});

test("extension source contains no personal hardcoding or ambiguous CJK UI strings", () => {
  const src = readFileSync(join(root, "extensions/btw.ts"), "utf8");
  assert.ok(!/varouter/i.test(src), "should not hardcode personal provider names");
  assert.ok(!/proxy-bin/i.test(src), "should not hardcode local wrapper paths");
  assert.ok(!/\/home\/liyang/i.test(src), "should not hardcode local home paths");
  assert.ok(!/[\u4e00-\u9fff]/.test(src), "UI strings should stay in English");
});

test("Apache-2.0 LICENSE and NOTICE attribution files are present", () => {
  const license = readFileSync(join(root, "LICENSE"), "utf8");
  const notice = readFileSync(join(root, "NOTICE"), "utf8");
  assert.ok(license.includes("Apache License"));
  assert.ok(notice.includes("@spinejit/pi-btw-cached"));
  assert.ok(notice.includes("GhabiX"));
});
