"use strict";
// Release gate (F095): this launcher installs exactly `nxd==<its own version>` from PyPI with --only-binary, so it may be
// published only when PyPI already has a wheel of that version for every platform and Python the launcher supports.
// npm 0.6.0 went out when PyPI 0.6.0 had Linux x86_64 wheels only, and every Mac and Windows install failed.
//
//   node scripts/wheel-gate.js            checks this package's version against pypi.org (run by `prepublishOnly`)
//   node scripts/wheel-gate.js 0.6.2      checks another version
//   node scripts/wheel-gate.js 0.6.1 f.json  checks a saved PyPI JSON file (no network)

/** Python versions the launcher accepts and the README promises (findPython: 3.10 or newer). */
const PYTHONS = ["3.10", "3.11", "3.12", "3.13"];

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

/** Every supported platform x Python with no wheel in `files` (PyPI's `urls` list for one release). Empty = publishable. */
function missingWheels(files) {
  const wheels = (files || []).filter((f) => f && f.packagetype === "bdist_wheel" && !f.yanked).map((f) => wheelTags(f.filename)).filter(Boolean);
  const missing = [];
  for (const platform of PLATFORMS) {
    for (const py of PYTHONS) {
      if (!wheels.some((w) => w.plat.some(platform.test) && coversPython(w, py))) missing.push(`${platform.name} / Python ${py}`);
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

async function main(argv) {
  const version = argv[0] || require("../package.json").version;
  const files = argv[1] ? JSON.parse(require("fs").readFileSync(argv[1], "utf8")).urls : await pypiFiles(version);
  if (!files) {
    process.stderr.write(`wheel-gate: nxd ${version} is not on PyPI yet. Publish its wheels first, then this launcher.\n`);
    return 1;
  }
  const missing = missingWheels(files);
  if (missing.length) {
    process.stderr.write(`wheel-gate: nxd ${version} on PyPI has no wheel for:\n${missing.map((m) => `  - ${m}`).join("\n")}\nPublish those wheels first, then this launcher.\n`);
    return 1;
  }
  process.stdout.write(`wheel-gate: nxd ${version} has a wheel for every supported platform and Python.\n`);
  return 0;
}

module.exports = { PYTHONS, PLATFORMS, wheelTags, coversPython, missingWheels };

if (require.main === module) main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (e) => { process.stderr.write(`wheel-gate: ${e.message}\n`); process.exitCode = 1; });
