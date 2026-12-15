"use strict";
// Thin launcher: keeps a private venv with the matching `nxd` PyPI version, then runs it.
const { spawn, spawnSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const VERSION = require("../package.json").version;
const isWin = process.platform === "win32";
const die = (msg) => { process.stderr.write(`nxd: ${msg}\n`); process.exit(1); };

function isExec(p) {
  try {
    if (!fs.statSync(p).isFile()) return false;
    if (!isWin) fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch (_) { return false; }
}

function resolveOnPath(cmd) {
  // Never resolve from the current directory or any relative PATH entry.
  if (path.isAbsolute(cmd)) return isExec(cmd) ? cmd : null;
  let cwd; try { cwd = fs.realpathSync(process.cwd()); } catch (_) { cwd = path.resolve(process.cwd()); }
  const exts = isWin ? [".exe"] : [""];
  for (const dir of (process.env.PATH || "").split(path.delimiter)) {
    if (!dir || !path.isAbsolute(dir)) continue;
    let real; try { real = fs.realpathSync(dir); } catch (_) { continue; }
    if (real === cwd || real.startsWith(cwd + path.sep)) continue;
    for (const ext of exts) {
      const p = path.join(dir, cmd + ext);
      if (isExec(p)) return p;
    }
  }
  return null;
}

function findPython() {
  const names = process.env.NXD_PYTHON ? [process.env.NXD_PYTHON]
    : isWin ? ["py", "python", "python3"] : ["python3", "python"];
  for (const n of names) {
    const cmd = resolveOnPath(n);
    if (!cmd) continue;
    const pre = /^py(\.exe)?$/i.test(path.basename(cmd)) ? ["-3"] : [];
    const r = spawnSync(cmd, pre.concat(["-I", "-c", "import sys;print('%d.%d'%sys.version_info[:2])"]), { encoding: "utf8" });
    if (r.status === 0) {
      const [maj, min] = r.stdout.trim().split(".").map(Number);
      if (maj === 3 && min >= 10) return { cmd, pre };
    }
  }
  return null;
}

function cacheRoot() {
  return process.env.NXD_NPM_HOME
    || (isWin ? path.join(process.env.LOCALAPPDATA || os.homedir(), "nxd-npm")
              : path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"), "nxd-npm"));
}

function checkPrivate(dir) {
  // Run on EVERY start. POSIX: must be a real dir owned by us, not group/world writable.
  if (isWin) return; // Windows: per-user %LOCALAPPDATA% ACLs; no extra check (documented)
  const st = fs.lstatSync(dir);
  if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== process.getuid() || (st.mode & 0o022)) {
    die(`refusing to use ${dir}: not a private directory owned by you`);
  }
}

function sleep(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

/** When a process started, as the OS reports it: an identity that a later process reusing the same pid will not share,
 *  in this boot or any later one (Linux: boot id + start ticks; macOS/BSD and Windows report wall-clock start times).
 *  null when it cannot be read (no such process, no permission, no tool). Same source for the holder and the waiter. */
function processStart(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    if (process.platform === "linux") {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8"); // field 3 = state, field 22 = start time in ticks since boot
      const f = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      if (f[0] === "Z" || f[0] === "X") return "gone"; // exited, not yet reaped: not running anything
      // Ticks count from boot, and the lock outlives a reboot (it is in the user cache): the boot id makes the identity
      // absolute, so a pid reused after a reboot with the same tick count is still not the holder.
      const boot = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
      return f[19] && boot ? `linux:${boot}:${f[19]}` : null;
    }
    const r = isWin
      ? spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
          `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToFileTimeUtc()`], { encoding: "utf8", windowsHide: true })
      : spawnSync("ps", ["-p", String(pid), "-o", "lstart="], { encoding: "utf8", env: { ...process.env, LC_ALL: "C", TZ: "UTC" } });
    const v = r.status === 0 && !r.error ? r.stdout.trim() : "";
    return v ? `${isWin ? "win" : "ps"}:${v}` : null;
  } catch (_) { return null; }
}

/** Is the launcher that holds the install lock still running? `holder` is the lock's owner record {pid, start}.
 *  A pid that is gone is not. A pid now running a process that started at another time is a reused pid: not the holder.
 *  When the start time cannot be read, a pid running something that is not node is a reused pid; anything still unsure
 *  counts as running: we wait, never steal. */
function holderAlive(holder, memo) {
  const pid = holder && holder.pid;
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); } catch (e) { if (e.code !== "EPERM") return false; }
  // The start time of a holder already seen running is re-read only every 30 s (on Windows it costs a PowerShell start);
  // the cheap pid check above still runs on every poll.
  if (memo && memo.text === holder.text && Date.now() - memo.at < 30 * 1000) return true;
  const now = processStart(pid);
  if (now === "gone") return false;
  if (holder.start && now) {
    const same = now === holder.start;
    if (same && memo) { memo.text = holder.text; memo.at = Date.now(); }
    return same;
  }
  if (isWin) return true;
  const r = spawnSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8" });
  if (r.status !== 0 || r.error) return r.status === 1 ? false : true;
  return /node/i.test(r.stdout);
}

/** The lock's owner record, or null while its holder has not written it yet. A bare pid is read as {pid}. */
function readOwner(file) {
  let text; try { text = fs.readFileSync(file, "utf8").trim(); } catch (_) { return null; }
  try { const o = JSON.parse(text); if (o && typeof o === "object") return { ...o, text }; return { pid: o, text }; }
  catch (_) { return null; }
}

/** Run `fn` while holding the install lock. Waits for another launcher's install however long it takes (no deadline);
 *  the lock is taken over only when its holder is gone, never because it is slow. `opts` is for tests. */
function withLock(root, fn, opts = {}) {
  const lock = path.join(root, `.lock-${VERSION}`);
  const owner = path.join(lock, "owner");
  const memo = {};
  const alive = opts.holderAlive || ((h) => holderAlive(h, memo));
  const wait = opts.sleep || sleep;
  const now = opts.now || Date.now;
  const me = JSON.stringify({ pid: process.pid, start: processStart(process.pid), id: require("crypto").randomBytes(8).toString("hex") });
  for (;;) {
    // The lock appears with its owner record already inside (built aside, then renamed into place in one step), so no
    // waiter ever sees a lock without its holder, and no waiter can move it aside before its record is written.
    let taken = false;
    if (!fs.existsSync(lock)) {
      const fresh = fs.mkdtempSync(`${lock}.new-`);
      fs.writeFileSync(path.join(fresh, "owner"), me);
      try { fs.renameSync(fresh, lock); taken = true; } catch (e) {
        fs.rmSync(fresh, { recursive: true, force: true });
        if (!["EEXIST", "ENOTEMPTY", "EPERM", "EACCES"].includes(e.code)) throw e;
      }
    }
    if (taken) break;
    {
      const held = readOwner(owner);
      let stale = false;
      try {
        // A lock with no readable record was not made by this launcher (or was damaged); one left like that for 15 minutes
        // is stale.
        stale = held ? !alive(held) : now() - fs.statSync(lock).mtimeMs > 15 * 60 * 1000;
      } catch (_) {}
      if (stale && takeOver(lock, held)) continue;
      wait(500);
    }
  }
  try {
    return fn();
  } finally {
    // Release only our own lock: never one another launcher holds.
    try { const o = readOwner(owner); if (!o || o.text === me) fs.rmSync(lock, { recursive: true, force: true }); } catch (_) {}
  }
}

/** Remove a stale lock without ever removing a live one. The lock is first moved aside (atomic: of two waiters taking over
 *  the same dead lock, one moves it), then checked: if what was moved is not the lock judged stale (another waiter already
 *  replaced it with its own), it is put back. True when the caller should retry taking the lock now. */
function takeOver(lock, held) {
  const aside = `${lock}.stale-${process.pid}-${require("crypto").randomBytes(4).toString("hex")}`;
  try { fs.renameSync(lock, aside); } catch (e) { return e.code === "ENOENT"; }
  const moved = readOwner(path.join(aside, "owner"));
  if ((moved ? moved.text : null) === (held ? held.text : null)) {
    fs.rmSync(aside, { recursive: true, force: true });
    return true;
  }
  // Put it back. Only if a third launcher took the free lock in that instant does this fail; the moved lock is then
  // removed rather than left behind (its holder releases only its own lock, so it never removes the third one's).
  try { fs.renameSync(aside, lock); } catch (_) { fs.rmSync(aside, { recursive: true, force: true }); }
  return false;
}

function install(py, root, venv) {
  const tmp = fs.mkdtempSync(path.join(root, `.tmp-${VERSION}-`));
  const tbin = path.join(tmp, isWin ? "Scripts" : "bin");
  const io = { stdio: ["ignore", 2, 2] };
  process.stderr.write("nxd: first run, installing the nxd Python package (one time)...\n");
  let r = spawnSync(py.cmd, py.pre.concat(["-I", "-m", "venv", tmp]), io);
  if (r.status === 0) {
    const spec = process.env.NXD_PIP_SPEC || `nxd==${VERSION}`;
    r = spawnSync(path.join(tbin, isWin ? "python.exe" : "python"),
      ["-I", "-m", "pip", "install", "--disable-pip-version-check", "-q", "--only-binary=nxd", spec], io);
  }
  if (r.status !== 0) {
    fs.rmSync(tmp, { recursive: true, force: true });
    die("failed to install the nxd Python package (needs a published wheel for your platform and Python)");
  }
  fs.writeFileSync(path.join(tmp, ".nxd-ok"), VERSION);
  fs.rmSync(venv, { recursive: true, force: true }); // only reached under the lock with no marker
  try { fs.renameSync(tmp, venv); } catch (e) {
    fs.rmSync(tmp, { recursive: true, force: true });
    die(`could not finalize install in ${venv}: ${e.message}`);
  }
}

function run(entry) {
  const root = cacheRoot();
  const venv = path.join(root, VERSION);
  const marker = path.join(venv, ".nxd-ok");
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  checkPrivate(root);
  if (!fs.existsSync(marker)) {
    withLock(root, () => {
      if (fs.existsSync(marker)) return; // another launcher finished while we waited
      const py = findPython();
      if (!py) die("Python 3.10+ is required. Install it from https://www.python.org/downloads/ and retry.");
      install(py, root, venv);
    });
  }
  checkPrivate(venv);
  // Run via the venv's python in isolated mode (-I: ignores cwd and PYTHON* env), not the
  // console script (the venv is built in a temp dir and renamed, so shebangs would be stale).
  const exe = path.join(venv, isWin ? "Scripts" : "bin", isWin ? "python.exe" : "python");
  if (!fs.existsSync(exe)) die(`cached install is broken; delete ${venv} and retry`);
  const mod = { "nxd": "nxd.cli", "nxd-mcp": "nxd.mcp_server" }[entry];
  const child = spawn(exe, ["-I", "-m", mod].concat(process.argv.slice(2)), { stdio: "inherit" });
  child.on("error", (e) => die(`could not start: ${e.message}`));
  const sigs = ["SIGINT", "SIGTERM", "SIGHUP"];
  const fwd = {};
  for (const s of sigs) { fwd[s] = () => { try { child.kill(s); } catch (_) {} }; process.on(s, fwd[s]); }
  child.on("exit", (code, signal) => {
    for (const s of sigs) process.removeListener(s, fwd[s]);
    if (signal) {
      process.exitCode = 128 + (os.constants.signals[signal] || 1);
      try { process.kill(process.pid, signal); } catch (_) {}
      setTimeout(() => process.exit(process.exitCode), 50);
    } else process.exit(code === null ? 1 : code);
  });
}

module.exports = { run, withLock, holderAlive, processStart };
