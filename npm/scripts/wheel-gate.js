"use strict";
// Release gate (F095): this launcher installs exactly `nxd==<its own version>` from PyPI with --only-binary, so it may be
// published only when PyPI already has a wheel of that version for every platform and Python the launcher supports.
// npm 0.6.0 went out when PyPI 0.6.0 had Linux x86_64 wheels only, and every Mac and Windows install failed.
//
//   node scripts/wheel-gate.js                      this package's version, against pypi.org and the live CPython list
//   node scripts/wheel-gate.js 0.6.2                another version
//   node scripts/wheel-gate.js 0.6.1 f.json p.json  saved PyPI and CPython-cycle JSON files (no network)

/** The launcher runs any CPython from this one up (findPython: 3.10 or newer), so every RELEASED one from here must have a
 *  wheel. The list is read live at publish time (endoflife.date, the cycles python.org has released), never hardcoded:
 *  a hardcoded list let 0.6.1 pass while a clean Mac on 3.14 or 3.15 still failed. */
const MIN_PYTHON = 10;
const PYTHON_CYCLES_URL = "https://endoflife.date/api/python.json";

/** The released CPython 3.x versions the launcher accepts, from an endoflife.date cycle list (newest first or any order). */
function releasedPythons(cycles, today = new Date().toISOString().slice(0, 10)) {
  const out = [];
  for (const c of cycles || []) {
    const m = /^3\.(\d+)$/.exec(String(c && c.cycle));
    if (!m || Number(m[1]) < MIN_PYTHON) continue;
    // Released = its first final release date has passed (a cycle still in beta has none, or a future one).
    if (typeof c.releaseDate !== "string" || c.releaseDate > today) continue;
    out.push(`3.${Number(m[1])}`);
  }
  return [...new Set(out)].sort((a, b) => Number(a.split(".")[1]) - Number(b.split(".")[1]));
}

/** Platforms the launcher runs on. Each needs a wheel for every Python above. */
const PLATFORMS = [
  { name: "macOS arm64", test: (t) => /^macosx_\d+_\d+_(arm64|universal2)$/.test(t) },
  { name: "macOS x86_64", test: (t) => /^macosx_\d+_\d+_(x86_64|universal2|intel)$/.test(t) },
  { name: "Linux x86_64", test: (t) => /^(manylinux\d*_?[\d_]*|manylinux_\d+_\d+)_x86_64$/.test(t) },
  { name: "Linux aarch64", test: (t) => /^(manylinux\d*_?[\d_]*|manylinux_\d+_\d+)_aarch64$/.test(t) },
  { name: "Windows x64", test: (t) => t === "win_amd64" },
];

/** The tags of a wheel file name: name-version(-build)?-python-abi-platform.whl, each tag possibly dotted. */
function wheelTags(filename) {
  if (!filename.endsWith(".whl")) return null;
  const parts = filename.slice(0, -4).split("-");
  if (parts.length < 5) return null;
  const [py, abi, plat] = parts.slice(-3);
  return { py: py.split("."), abi: abi.split("."), plat: plat.split(".") };
}

/** Does this wheel install on CPython `version` ("3.12")? cp312, or a stable-ABI (abi3) wheel built for 3.12 or older. */
function coversPython(tags, version) {
  const want = Number(version.split(".")[1]);
  return tags.py.some((p) => {
    const m = /^cp3(\d+)$/.exec(p);
    if (!m) return /^py3$/.test(p) && tags.abi.includes("none");
    const built = Number(m[1]);
    return built === want || (tags.abi.includes("abi3") && built <= want);
  });
}

/** Every supported platform x Python with no wheel in `files` (PyPI's `urls` list for one release). Empty = publishable.
 *  A pure-Python wheel (platform tag `any`) serves every platform. */
function missingWheels(files, pythons) {
  if (!Array.isArray(pythons) || pythons.length === 0) throw new Error("no Python versions to check");
  const wheels = (files || []).filter((f) => f && f.packagetype === "bdist_wheel" && !f.yanked).map((f) => wheelTags(f.filename)).filter(Boolean);
  const missing = [];
  for (const platform of PLATFORMS) {
    for (const py of pythons) {
      if (!wheels.some((w) => (w.plat.includes("any") || w.plat.some(platform.test)) && coversPython(w, py))) missing.push(`${platform.name} / Python ${py}`);
    }
  }
  return missing;
}

async function pypiFiles(version) {
  const res = await fetch(`https://pypi.org/pypi/nxd/${encodeURIComponent(version)}/json`, { headers: { accept: "application/json" } });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`PyPI answered ${res.status} for nxd ${version}`);
  return (await res.json()).urls;
}

async function liveCycles() {
  const res = await fetch(PYTHON_CYCLES_URL, { headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`the CPython release list answered ${res.status}`);
  return res.json();
}

async function main(argv) {
  const read = (f) => JSON.parse(require("fs").readFileSync(f, "utf8"));
  const version = argv[0] || require("../package.json").version;
  const files = argv[1] ? read(argv[1]).urls : await pypiFiles(version);
  // Fails closed: no list, or one without 3.10, refuses the publish.
  const pythons = releasedPythons(argv[2] ? read(argv[2]) : await liveCycles());
  if (!pythons.includes(`3.${MIN_PYTHON}`)) throw new Error("the CPython release list has no 3.10; refusing to guess");
  if (!files) {
    process.stderr.write(`wheel-gate: nxd ${version} is not on PyPI yet. Publish its wheels first, then this launcher.\n`);
    return 1;
  }
  const missing = missingWheels(files, pythons);
  if (missing.length) {
    process.stderr.write(`wheel-gate: nxd ${version} on PyPI has no wheel for:\n${missing.map((m) => `  - ${m}`).join("\n")}\nPublish those wheels first, then this launcher.\n`);
    return 1;
  }
  process.stdout.write(`wheel-gate: nxd ${version} has a wheel for every supported platform and Python ${pythons.join(", ")}.\n`);
  return 0;
}

module.exports = { MIN_PYTHON, PLATFORMS, releasedPythons, wheelTags, coversPython, missingWheels };

if (require.main === module) main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (e) => { process.stderr.write(`wheel-gate: ${e.message}\n`); process.exitCode = 1; });
