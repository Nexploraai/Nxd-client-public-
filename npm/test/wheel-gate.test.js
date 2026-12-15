"use strict";
// F095: npm @nexplora/nxd 0.6.0 installs
// `nxd==0.6.0 --only-binary`, and PyPI 0.6.0 has Linux x86_64 wheels only, so a clean Mac or Windows install has nothing
// to download. The fixtures are PyPI's own file lists for those releases (names only).
//
// Run (in npm/): node --test
const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const path = require("node:path");
const test = require("node:test");
const { missingWheels, wheelTags, coversPython } = require("../scripts/wheel-gate");

const fixture = (v) => require(`./fixtures/pypi-nxd-${v}.json`).urls;
const gate = path.join(__dirname, "..", "scripts", "wheel-gate.js");

test("F095: the published 0.6.0 pairing is refused, naming every missing Mac and Windows wheel", () => {
  const missing = missingWheels(fixture("0.6.0"));
  for (const py of ["3.10", "3.11", "3.12", "3.13"]) {
    for (const platform of ["macOS arm64", "macOS x86_64", "Linux aarch64", "Windows x64"]) assert.ok(missing.includes(`${platform} / Python ${py}`), `${platform} ${py}`);
    assert.ok(!missing.includes(`Linux x86_64 / Python ${py}`), `Linux x86_64 ${py} has a wheel`);
  }
});

test("0.6.1 on PyPI has a wheel for every supported platform and Python: publishable", () => {
  assert.deepEqual(missingWheels(fixture("0.6.1")), []);
});

test("the launcher installs exactly its own version, so the gate checks that same version", () => {
  const pkg = require("../package.json");
  const launch = require("fs").readFileSync(path.join(__dirname, "..", "lib", "launch.js"), "utf8");
  assert.match(launch, /`nxd==\$\{VERSION\}`/);
  assert.match(launch, /const VERSION = require\("\.\.\/package\.json"\)\.version/);
  assert.equal(pkg.scripts && pkg.scripts.prepublishOnly, "node scripts/wheel-gate.js", "npm publish runs the gate first");
});

test("the gate's command line fails on 0.6.0 and passes on 0.6.1 (saved PyPI lists, no network)", () => {
  const bad = spawnSync(process.execPath, [gate, "0.6.0", path.join(__dirname, "fixtures", "pypi-nxd-0.6.0.json")], { encoding: "utf8" });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /macOS arm64 \/ Python 3\.12/);
  const good = execFileSync(process.execPath, [gate, "0.6.1", path.join(__dirname, "fixtures", "pypi-nxd-0.6.1.json")], { encoding: "utf8" });
  assert.match(good, /every supported platform/);
});

test("a yanked wheel, an sdist and a non-wheel file never count", () => {
  const files = fixture("0.6.1").map((f) => (f.filename.includes("macosx_11_0_arm64") ? { ...f, yanked: true } : f));
  files.push({ filename: "nxd-0.6.1.tar.gz", packagetype: "sdist", yanked: false });
  assert.deepEqual(missingWheels(files).filter((m) => m.startsWith("macOS arm64")).length, 4);
});

test("wheel tags: compound platform tags, abi3 and pure-Python wheels", () => {
  const t = wheelTags("nxd-0.6.1-cp312-cp312-manylinux_2_17_x86_64.manylinux2014_x86_64.whl");
  assert.deepEqual(t.plat, ["manylinux_2_17_x86_64", "manylinux2014_x86_64"]);
  assert.ok(coversPython(t, "3.12") && !coversPython(t, "3.13"));
  const abi3 = wheelTags("nxd-0.7.0-cp310-abi3-macosx_11_0_arm64.whl");
  assert.ok(coversPython(abi3, "3.10") && coversPython(abi3, "3.13") && !coversPython(wheelTags("nxd-0.7.0-cp311-abi3-win_amd64.whl"), "3.10"));
  assert.ok(coversPython(wheelTags("nxd-0.7.0-py3-none-any.whl"), "3.11"));
  assert.equal(wheelTags("nxd-0.6.1.tar.gz"), null);
});
