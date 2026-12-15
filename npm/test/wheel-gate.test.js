"use strict";
// F095: npm @nexplora/nxd 0.6.0 installs `nxd==0.6.0 --only-binary`, and PyPI 0.6.0 has Linux x86_64 wheels only, so a
// clean Mac or Windows install has nothing to download. The launcher runs any CPython 3.10 or newer, so a release must also
// have wheels for every released CPython from 3.10 up (3.14 and 3.15 included). Fixtures: PyPI's own file lists for 0.6.0
// and 0.6.1 (names only) and endoflife.date's CPython cycle list (cycle and first release date).
//
// Run (in npm/): node --test
const assert = require("node:assert/strict");
const { execFileSync, spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { missingWheels, wheelTags, coversPython, releasedPythons } = require("../scripts/wheel-gate");
const { withLock, holderAlive, processStart } = require("../lib/launch");

const fixturePath = (name) => path.join(__dirname, "fixtures", name);
const pypi = (v) => require(fixturePath(`pypi-nxd-${v}.json`)).urls;
const CYCLES = require(fixturePath("python-cycles.json"));
const TODAY = "2026-12-15";
const PYTHONS = releasedPythons(CYCLES, TODAY);
const gate = path.join(__dirname, "..", "scripts", "wheel-gate.js");
const wheel = (filename) => ({ filename, packagetype: "bdist_wheel", yanked: false });
const PLATFORM_TAGS = ["macosx_11_0_arm64", "macosx_11_0_x86_64", "manylinux_2_17_x86_64.manylinux2014_x86_64", "manylinux_2_17_aarch64.manylinux2014_aarch64", "win_amd64"];
const with314and315 = () => {
  const files = [...pypi("0.6.1")];
  for (const py of ["314", "315"]) for (const plat of PLATFORM_TAGS) files.push(wheel(`nxd-0.6.1-cp${py}-cp${py}-${plat}.whl`));
  return files;
};

test("the CPython list is every released 3.x from 3.10 up, read from the cycle list (3.14 and 3.15 included)", () => {
  assert.deepEqual(PYTHONS, ["3.10", "3.11", "3.12", "3.13", "3.14", "3.15"]);
  const withFuture = [{ cycle: "3.16", releaseDate: "2027-10-01" }, { cycle: "3.17" }, ...CYCLES];
  assert.deepEqual(releasedPythons(withFuture, TODAY), PYTHONS, "a cycle not yet released, or with no release date, is not required");
  assert.deepEqual(releasedPythons([{ cycle: "3.9", releaseDate: "2020-10-05" }, { cycle: "2.7", releaseDate: "2010-07-03" }], TODAY), []);
});

test("F095: the published 0.6.0 pairing is refused, naming every missing Mac and Windows wheel", () => {
  const missing = missingWheels(pypi("0.6.0"), PYTHONS);
  for (const py of PYTHONS) {
    for (const platform of ["macOS arm64", "macOS x86_64", "Linux aarch64", "Windows x64"]) assert.ok(missing.includes(`${platform} / Python ${py}`), `${platform} ${py}`);
  }
  for (const py of ["3.10", "3.11", "3.12", "3.13"]) assert.ok(!missing.includes(`Linux x86_64 / Python ${py}`), `Linux x86_64 ${py} has a wheel`);
});

test("review blocker: 0.6.1 (cp310-cp313 only) is refused for Python 3.14 and 3.15 on every platform", () => {
  const expected = [];
  for (const platform of ["macOS arm64", "macOS x86_64", "Linux x86_64", "Linux aarch64", "Windows x64"]) for (const py of ["3.14", "3.15"]) expected.push(`${platform} / Python ${py}`);
  assert.deepEqual(missingWheels(pypi("0.6.1"), PYTHONS).sort(), expected.sort());
});

test("0.6.1 plus cp314 and cp315 wheels for every platform is publishable", () => {
  assert.deepEqual(missingWheels(with314and315(), PYTHONS), []);
});

test("stable-ABI wheels built for 3.10 cover every newer CPython", () => {
  assert.deepEqual(missingWheels(PLATFORM_TAGS.map((plat) => wheel(`nxd-0.7.0-cp310-abi3-${plat}.whl`)), PYTHONS), []);
});

test("review (Master - Gemini): a pure-Python wheel (py3-none-any) serves every platform and Python", () => {
  assert.deepEqual(missingWheels([wheel("nxd-0.7.0-py3-none-any.whl")], PYTHONS), []);
  assert.deepEqual(missingWheels([wheel("nxd-0.7.0-py2.py3-none-any.whl")], PYTHONS), []);
});

test("a yanked wheel, an sdist and a non-wheel file never count; an empty Python list is refused", () => {
  const files = pypi("0.6.1").map((f) => (f.filename.includes("macosx_11_0_arm64") ? { ...f, yanked: true } : f));
  files.push({ filename: "nxd-0.6.1.tar.gz", packagetype: "sdist", yanked: false });
  assert.equal(missingWheels(files, ["3.10", "3.11", "3.12", "3.13"]).filter((m) => m.startsWith("macOS arm64")).length, 4);
  assert.throws(() => missingWheels(pypi("0.6.1"), []));
});

test("the launcher installs exactly its own version, so the gate checks that same version", () => {
  const pkg = require("../package.json");
  const launch = fs.readFileSync(path.join(__dirname, "..", "lib", "launch.js"), "utf8");
  assert.match(launch, /`nxd==\$\{VERSION\}`/);
  assert.match(launch, /const VERSION = require\("\.\.\/package\.json"\)\.version/);
  assert.equal(pkg.scripts && pkg.scripts.prepublishOnly, "node scripts/wheel-gate.js", "npm publish runs the gate first");
});

test("the gate's command line: 0.6.0 and 0.6.1 refused, 0.6.1 with 3.14/3.15 wheels passes, no 3.10 in the list refuses (no network)", () => {
  const cycles = fixturePath("python-cycles.json");
  const bad0 = spawnSync(process.execPath, [gate, "0.6.0", fixturePath("pypi-nxd-0.6.0.json"), cycles], { encoding: "utf8" });
  assert.equal(bad0.status, 1);
  assert.match(bad0.stderr, /macOS arm64 \/ Python 3\.12/);
  const bad1 = spawnSync(process.execPath, [gate, "0.6.1", fixturePath("pypi-nxd-0.6.1.json"), cycles], { encoding: "utf8" });
  assert.equal(bad1.status, 1);
  assert.match(bad1.stderr, /macOS arm64 \/ Python 3\.15/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wheel-gate-"));
  try {
    fs.writeFileSync(path.join(dir, "pypi.json"), JSON.stringify({ urls: with314and315() }));
    const good = execFileSync(process.execPath, [gate, "0.6.1", path.join(dir, "pypi.json"), cycles], { encoding: "utf8" });
    assert.match(good, /every supported platform and Python 3\.10, 3\.11, 3\.12, 3\.13, 3\.14, 3\.15/);
    fs.writeFileSync(path.join(dir, "cycles.json"), JSON.stringify([{ cycle: "3.9", releaseDate: "2020-10-05" }]));
    const noList = spawnSync(process.execPath, [gate, "0.6.1", path.join(dir, "pypi.json"), path.join(dir, "cycles.json")], { encoding: "utf8" });
    assert.equal(noList.status, 1, "a CPython list without 3.10 refuses the publish");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("wheel tags: compound platform tags, abi3 and pure-Python wheels", () => {
  const t = wheelTags("nxd-0.6.1-cp312-cp312-manylinux_2_17_x86_64.manylinux2014_x86_64.whl");
  assert.deepEqual(t.plat, ["manylinux_2_17_x86_64", "manylinux2014_x86_64"]);
  assert.ok(coversPython(t, "3.12") && !coversPython(t, "3.13"));
  const abi3 = wheelTags("nxd-0.7.0-cp310-abi3-macosx_11_0_arm64.whl");
  assert.ok(coversPython(abi3, "3.10") && coversPython(abi3, "3.15") && !coversPython(wheelTags("nxd-0.7.0-cp311-abi3-win_amd64.whl"), "3.10"));
  assert.ok(coversPython(wheelTags("nxd-0.7.0-py3-none-any.whl"), "3.11"));
  assert.equal(wheelTags("nxd-0.6.1.tar.gz"), null);
});

// ── the launcher's install lock: taken over only when its holder is gone, never because it is slow ──────────────────
const lockRoot = () => fs.mkdtempSync(path.join(os.tmpdir(), "nxd-lock-"));
const lockDir = (root) => path.join(root, `.lock-${require("../package.json").version}`);

test("review note: a slow install whose launcher is still running is waited for past 15 minutes, never taken over", () => {
  const root = lockRoot();
  try {
    fs.mkdirSync(lockDir(root));
    fs.writeFileSync(path.join(lockDir(root), "owner"), "424242");
    let clock = Date.now() + 60 * 60 * 1000; // an hour later: far past the old 15-minute takeover
    let waits = 0;
    const ran = withLock(root, () => "ran", {
      now: () => clock,
      holderAlive: () => waits < 3, // the other launcher finishes after three waits
      sleep: () => { waits++; clock += 500; },
    });
    assert.equal(ran, "ran");
    assert.equal(waits, 3, "it waited for the live holder instead of taking the lock");
    assert.equal(fs.existsSync(lockDir(root)), false, "the lock is released");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("a lock whose launcher is gone is taken over at once", () => {
  const root = lockRoot();
  try {
    fs.mkdirSync(lockDir(root));
    fs.writeFileSync(path.join(lockDir(root), "owner"), "424242");
    let waits = 0;
    assert.equal(withLock(root, () => "ran", { holderAlive: () => false, sleep: () => { waits++; } }), "ran");
    assert.equal(waits, 0);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("a lock with no owner record is waited for while fresh, and taken over once 15 minutes old", () => {
  const root = lockRoot();
  try {
    fs.mkdirSync(lockDir(root));
    let clock = fs.statSync(lockDir(root)).mtimeMs;
    let waits = 0;
    assert.equal(withLock(root, () => "ran", { now: () => clock, holderAlive: () => true, sleep: () => { waits++; clock += 5 * 60 * 1000; } }), "ran");
    assert.equal(waits, 4, "waited while the lock was 15 minutes old or less");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test("the lock records its holder's pid and start time while held, and a real dead pid is seen as gone", () => {
  const root = lockRoot();
  try {
    const rec = JSON.parse(withLock(root, () => fs.readFileSync(path.join(lockDir(root), "owner"), "utf8")));
    assert.equal(rec.pid, process.pid);
    assert.ok(rec.start, "the holder's start time is recorded");
    assert.equal(rec.start, processStart(process.pid));
    assert.equal(holderAlive(rec), true);
    const gone = spawnSync(process.execPath, ["-e", "process.exit(0)"]).pid;
    assert.equal(holderAlive({ pid: gone, start: rec.start }), false);
    assert.equal(fs.existsSync(lockDir(root)), false, "the lock is released");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// review (2660b25): a Ctrl+C'd first install leaves a lock whose pid is later reused by another live node process; the
// next run must see that pid is not the holder (it started at another time) and take the lock, not wait forever.
test("review: a lock whose pid now belongs to another live process (a reused pid) is taken over at once", () => {
  const root = lockRoot();
  const other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  try {
    const real = processStart(other.pid);
    assert.ok(real, "the live process's start time is readable");
    const reused = { pid: other.pid, start: real === "linux:1" ? "linux:2" : "linux:1" };
    assert.equal(holderAlive(reused), false, "same pid, different start time: not the holder");
    assert.equal(holderAlive({ pid: other.pid, start: real }), true, "same pid, same start time: the holder");
    fs.mkdirSync(lockDir(root));
    fs.writeFileSync(path.join(lockDir(root), "owner"), JSON.stringify({ ...reused, id: "dead" }));
    let waits = 0;
    assert.equal(withLock(root, () => "ran", { now: () => Date.now() + 60 * 60 * 1000, sleep: () => { if (++waits > 3) throw new Error("waited for a reused pid"); } }), "ran");
    assert.equal(waits, 0);
  } finally { other.kill(); fs.rmSync(root, { recursive: true, force: true }); }
});

test("review: the real holder, still running, is waited for, however old its lock", () => {
  const root = lockRoot();
  const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  try {
    fs.mkdirSync(lockDir(root));
    fs.writeFileSync(path.join(lockDir(root), "owner"), JSON.stringify({ pid: holder.pid, start: processStart(holder.pid), id: "live" }));
    let waits = 0;
    assert.throws(() => withLock(root, () => "ran", { now: () => Date.now() + 60 * 60 * 1000, sleep: () => { if (++waits >= 3) throw new Error("still waiting"); } }), /still waiting/);
    assert.equal(waits, 3);
    assert.match(fs.readFileSync(path.join(lockDir(root), "owner"), "utf8"), /"live"/, "the live holder's lock is untouched");
  } finally { holder.kill(); fs.rmSync(root, { recursive: true, force: true }); }
});

test("review: two waiters taking over the same dead lock never remove the lock the first one just took", () => {
  const root = lockRoot();
  try {
    fs.mkdirSync(lockDir(root));
    fs.writeFileSync(path.join(lockDir(root), "owner"), JSON.stringify({ pid: 424242, start: "linux:1", id: "dead" }));
    let waits = 0;
    const theirs = JSON.stringify({ pid: process.pid, start: processStart(process.pid), id: "other-waiter" });
    assert.throws(() => withLock(root, () => "ran", {
      holderAlive: (h) => {
        if (h.id === "dead") { // while we judge the dead lock, the other waiter takes it over and holds it
          fs.rmSync(lockDir(root), { recursive: true, force: true });
          fs.mkdirSync(lockDir(root));
          fs.writeFileSync(path.join(lockDir(root), "owner"), theirs);
          return false;
        }
        return true;
      },
      sleep: () => { if (++waits >= 1) throw new Error("waiting for the other waiter"); },
    }), /waiting for the other waiter/);
    assert.equal(fs.readFileSync(path.join(lockDir(root), "owner"), "utf8"), theirs, "the other waiter's lock is still in place");
    assert.deepEqual(fs.readdirSync(root).filter((n) => n.includes(".stale-")), [], "nothing left aside");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// review (aef699c) notes: the start time reads the same whatever the waiter's TZ; a zombie holder is gone; a holder
// already seen running is re-read only every 30 s; a new lock never exists without its owner record.
test("review: the holder's start time reads the same under any TZ", () => {
  const before = process.env.TZ;
  try {
    process.env.TZ = "Asia/Tokyo"; const a = processStart(process.pid);
    process.env.TZ = "America/Los_Angeles"; const b = processStart(process.pid);
    assert.ok(a); assert.equal(a, b);
  } finally { if (before === undefined) delete process.env.TZ; else process.env.TZ = before; }
});

test("review: a holder that exited but is not yet reaped (zombie) is gone", { skip: process.platform !== "linux" }, async () => {
  const parent = spawn("sh", ["-c", "sleep 0 & echo $!; exec sleep 10"], { stdio: ["ignore", "pipe", "ignore"] });
  try {
    const pid = Number(await new Promise((resolve) => parent.stdout.once("data", (d) => resolve(String(d).trim()))));
    let state = "";
    for (let i = 0; i < 100 && state !== "Z"; i++) {
      try { const st = fs.readFileSync(`/proc/${pid}/stat`, "utf8"); state = st.slice(st.lastIndexOf(")") + 2)[0]; } catch (_) {}
      if (state !== "Z") await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(state, "Z", "the child is a zombie");
    const st = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const boot = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    const start = `linux:${boot}:${st.slice(st.lastIndexOf(")") + 2).split(" ")[19]}`; // its real identity: same pid, same process
    assert.equal(holderAlive({ pid, start }), false);
    assert.equal(holderAlive({ pid }), false);
  } finally { parent.kill(); }
});

test("review: a holder already seen running is not re-read on every poll, and is again after 30 s", () => {
  const rec = { pid: process.pid, start: processStart(process.pid), text: "me" };
  const memo = {};
  assert.equal(holderAlive(rec, memo), true);
  assert.equal(memo.text, "me");
  assert.equal(holderAlive({ ...rec, start: "changed" }, memo), true, "within 30 s the start time is not re-read");
  memo.at -= 31 * 1000;
  assert.equal(holderAlive({ ...rec, start: "changed" }, memo), false, "after 30 s it is, and a changed start is caught");
});

test("review: a new lock exists only with its owner record inside", () => {
  const root = lockRoot();
  try {
    const seen = withLock(root, () => fs.readdirSync(root).sort());
    assert.deepEqual(seen, [path.basename(lockDir(root))], "no half-made lock or temp dir left beside it");
    assert.deepEqual(fs.readdirSync(root), [], "released");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// review (8625c21, Master - Gemini): on Linux the start is ticks since boot and the lock survives a reboot, so after a
// reboot a reused pid could show the old holder's tick count. The identity carries the boot id; another boot is gone.
test("review: on Linux a holder from another boot (same pid, same start ticks) is gone", { skip: process.platform !== "linux" }, () => {
  const boot = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  const st = fs.readFileSync(`/proc/${process.pid}/stat`, "utf8");
  const ticks = st.slice(st.lastIndexOf(")") + 2).split(" ")[19];
  assert.equal(processStart(process.pid), `linux:${boot}:${ticks}`, "the identity is boot id + start ticks");
  assert.equal(holderAlive({ pid: process.pid, start: `linux:${boot}:${ticks}` }), true, "same boot, same ticks: the holder");
  const otherBoot = boot.replace(/^./, (c) => (c === "0" ? "1" : "0"));
  assert.equal(holderAlive({ pid: process.pid, start: `linux:${otherBoot}:${ticks}` }), false, "another boot: not the holder");
  const root = lockRoot();
  try {
    fs.mkdirSync(lockDir(root));
    fs.writeFileSync(path.join(lockDir(root), "owner"), JSON.stringify({ pid: process.pid, start: `linux:${otherBoot}:${ticks}`, id: "last-boot" }));
    let waits = 0;
    assert.equal(withLock(root, () => "ran", { sleep: () => { if (++waits > 3) throw new Error("waited on a holder from another boot"); } }), "ran");
    assert.equal(waits, 0);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
