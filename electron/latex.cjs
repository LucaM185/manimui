// "Install LaTeX": one click from the viewer's "LaTeX is not installed" error. Downloads TinyTeX
// (a small TeX Live by the R / Quarto folks, ~55–70 MB) into its standard per-user folder, adds the
// packages of ManimGL's preamble + dvisvgm with TinyTeX's own tlmgr, and that's it: no admin
// password, no PATH or shell-profile changes. The engine (studio_runtime._tex_bin_dir) looks in
// the same folder and picks it up on the next formula, without a restart.
//
// Plain Node (no Electron imports), so tests can drive it directly: createLatexInstaller({...}).
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const WIN = process.platform === 'win32';
const MAC = process.platform === 'darwin';

/** TinyTeX's own default folder (what its install scripts use), so an existing TinyTeX is reused. */
function defaultTinyTexDir() {
  if (MAC) return path.join(os.homedir(), 'Library', 'TinyTeX');
  if (WIN) {
    // TeX dislikes spaces / non-ASCII in its root: TinyTeX's installer falls back to ProgramData too
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    const base = /^[!-~]+$/.test(appData) ? appData : (process.env.ProgramData || 'C:\\ProgramData');
    return path.join(base, 'TinyTeX');
  }
  return path.join(os.homedir(), '.TinyTeX');
}

// ManimGL's default preamble (manimlib/tex_templates.yml) on top of TinyTeX-1, + dvisvgm (DVI → SVG).
// The engine drops any \usepackage that is still missing, so a failed extra never breaks formulas.
const PACKAGES = [
  'dvisvgm', 'standalone', 'preview', 'babel-english', 'doublestroke', 'setspace', 'relsize',
  'jknapltx', 'rsfs', 'calligra', 'fundus-calligra', 'wasy', 'wasysym', 'ragged2e', 'physics', 'microtype',
  'xkeyval', 'currfile', 'filehook', 'cm-super',
];

/** Release asset for this OS / CPU. */
function assetPattern() {
  if (MAC) return /^TinyTeX-1-darwin-v[\d.]+\.tar\.xz$/;
  if (WIN) return /^TinyTeX-1-windows-v[\d.]+\.exe$/;
  return process.arch === 'arm64' ? /^TinyTeX-1-linux-arm64-v[\d.]+\.tar\.xz$/ : /^TinyTeX-1-linux-x86_64-v[\d.]+\.tar\.xz$/;
}

// used when GitHub's API can't be reached (rate limit, proxy): a known release with its checksums
const PINNED = {
  version: '2026.11',
  sha256: {
    darwin: '9416a257c4caea2f82351fa2f89252b8bd75dceeb0ce6e442d25530b1922a02d',
    'linux-x86_64': '5b75befa848deae702ae6fa12ff0eef3f110d7e4e2a979ae99f101eba3c9c70d',
    'linux-arm64': 'b351c365e4085a179c8d76fddadff612d4e4fd16a946953fb8b9d331f4f7344a',
    windows: '375e8adec0177cd9ec6a1f8c76efe0c22b1a0c260e76a00386bcea52d88e5354',
  },
};
function pinnedAsset() {
  const key = MAC ? 'darwin' : WIN ? 'windows' : process.arch === 'arm64' ? 'linux-arm64' : 'linux-x86_64';
  const name = `TinyTeX-1-${key}-v${PINNED.version}.${WIN ? 'exe' : 'tar.xz'}`;
  return { name, url: `https://github.com/rstudio/tinytex-releases/releases/download/v${PINNED.version}/${name}`, sha256: PINNED.sha256[key], size: 0 };
}

/** bin/<platform> folder of a TinyTeX root (bin/universal-darwin, bin/x86_64-linux, bin/windows) */
function binDir(root) {
  try {
    for (const d of fs.readdirSync(path.join(root, 'bin'))) {
      const full = path.join(root, 'bin', d);
      if (fs.existsSync(path.join(full, WIN ? 'tlmgr.bat' : 'tlmgr'))) return full;
    }
  } catch (e) { /* no bin/ */ }
  return null;
}
const exe = (name) => (WIN ? `${name}.exe` : name);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const onPath = (name) => (process.env.PATH || '').split(path.delimiter).some((d) => {
  try {
    fs.accessSync(path.join(d, name), fs.constants.X_OK);
    return true;
  } catch (e) {
    return false;
  }
});
const hasTex = (root) => {
  const b = binDir(root);
  return !!b && fs.existsSync(path.join(b, exe('latex'))) && fs.existsSync(path.join(b, exe('dvisvgm')));
};

/** Runs a command; onLine gets each output line. Rejects with the last lines of output. */
function run(cmd, args, { cwd, env, onLine, windowsBat } = {}) {
  return new Promise((resolve, reject) => {
    let p;
    if (windowsBat) {
      // .bat files need cmd.exe (Node refuses to spawn them directly since 18.20)
      const line = [cmd, ...args].map((a) => (/[\s&()^]/.test(a) ? `"${a}"` : a)).join(' ');
      p = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${line}"`], { cwd, env, windowsVerbatimArguments: true, windowsHide: true });
    } else {
      p = spawn(cmd, args, { cwd, env, windowsHide: true });
    }
    const tail = [];
    let buf = '';
    const feed = (chunk) => {
      buf += chunk.toString();
      const lines = buf.split(/\r?\n|\r/);
      buf = lines.pop();
      for (const l of lines) {
        if (!l.trim()) continue;
        tail.push(l);
        if (tail.length > 30) tail.shift();
        if (onLine) onLine(l);
      }
    };
    p.stdout.on('data', feed);
    p.stderr.on('data', feed);
    p.on('error', reject);
    p.on('close', (code) => {
      if (buf.trim()) tail.push(buf);
      if (code === 0) resolve(tail);
      else reject(new Error(`${path.basename(cmd)} ${args[0] || ''} failed (exit ${code}): ${tail.slice(-8).join(' | ')}`));
    });
  });
}

/**
 * @param {object} o
 * @param {string} o.python   a Python 3 that can extract .tar.xz (the engine's)
 * @param {Function} [o.fetch] fetch implementation (Electron's net.fetch: system proxy + certificates)
 * @param {(s: object) => void} [o.onState]
 * @param {string} [o.dir]    install folder (default: TinyTeX's own, or MANIMUI_TINYTEX_DIR)
 */
function createLatexInstaller({ python, fetch: fetchFn = globalThis.fetch, onState, dir } = {}) {
  const root = dir || process.env.MANIMUI_TINYTEX_DIR || defaultTinyTexDir();
  // a marker left by an interrupted install (app quit / crash): offer the install again, it resumes
  const interrupted = fs.existsSync(path.join(root, '.manimui-installing'));
  let state = { state: hasTex(root) && !interrupted ? 'done' : 'idle', dir: root };
  let running = null;

  const set = (patch) => {
    state = { ...state, ...patch };
    if (onState) try { onState(state); } catch (e) { /* window gone */ }
  };

  async function resolveAsset() {
    if (process.env.MANIMUI_TINYTEX_URL) return { name: path.basename(process.env.MANIMUI_TINYTEX_URL), url: process.env.MANIMUI_TINYTEX_URL, sha256: process.env.MANIMUI_TINYTEX_SHA256 || null, size: 0 };
    try {
      const r = await fetchFn('https://api.github.com/repos/rstudio/tinytex-releases/releases/latest', {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'ManimUI' },
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const rel = await r.json();
      const a = (rel.assets || []).find((x) => assetPattern().test(x.name));
      if (!a) throw new Error('no TinyTeX build for this platform in the latest release');
      const sha = /^sha256:([0-9a-f]{64})$/.exec(a.digest || '');
      return { name: a.name, url: a.browser_download_url, sha256: sha ? sha[1] : null, size: a.size || 0 };
    } catch (e) {
      console.error('[latex] latest TinyTeX release not found, using the pinned one:', e.message);
      return pinnedAsset();
    }
  }

  async function download(asset, file) {
    const ctrl = new AbortController();
    let stall = null;
    const kick = () => {
      clearTimeout(stall);
      stall = setTimeout(() => ctrl.abort(new Error('the download stalled (no data for 60 s)')), 60000);
    };
    kick();
    try {
      const r = await fetchFn(asset.url, { signal: ctrl.signal, headers: { 'User-Agent': 'ManimUI' } });
      if (!r.ok || !r.body) throw new Error(`download failed: HTTP ${r.status}`);
      const total = Number(r.headers.get('content-length')) || asset.size || 0;
      const hash = crypto.createHash('sha256');
      const out = fs.createWriteStream(file);
      let received = 0;
      let lastReport = 0;
      const reader = r.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        kick();
        hash.update(value);
        if (!out.write(value)) await new Promise((res) => out.once('drain', res));
        received += value.length;
        if (Date.now() - lastReport > 150) {
          lastReport = Date.now();
          set({ step: 'download', received, total });
        }
      }
      await new Promise((res, rej) => out.end((e) => (e ? rej(e) : res())));
      set({ step: 'download', received, total: total || received });
      const digest = hash.digest('hex');
      if (asset.sha256 && digest !== asset.sha256) throw new Error('the download is corrupt (checksum mismatch) — try again');
    } finally {
      clearTimeout(stall);
    }
  }

  /** Unpacks the bundle into `work` and returns the TinyTeX root inside it. */
  async function extract(file, work) {
    set({ step: 'extract' });
    if (WIN) {
      // a 7-Zip self-extractor: `-y` unpacks TinyTeX\ into the working folder (as TinyTeX's script
      // does). Windows Defender scans a freshly written .exe and holds it meanwhile: starting it then
      // fails with EBUSY / EPERM / EACCES (seen in CI) — wait and try again, up to ~90 s.
      for (let attempt = 1; ; attempt++) {
        try {
          await run(file, ['-y'], { cwd: work });
          break;
        } catch (e) {
          const held = ['EBUSY', 'EPERM', 'EACCES', 'UNKNOWN'].includes(e.code);
          console.error(`[latex] starting the TinyTeX extractor (attempt ${attempt}): ${e.code || ''} ${e.message}`);
          if (attempt >= (held ? 30 : 3)) { // (an exit code: a file locked mid-extraction, retried a few times)
            throw held ? new Error(`Windows did not let the TinyTeX installer run (${e.code}) — an antivirus may be blocking it. Try again in a minute.`) : e;
          }
          await sleep(3000);
        }
      }
      // (the folder may appear a moment after the extractor exits)
      for (let i = 0; i < 60 && !fs.readdirSync(work).some((d) => binDir(path.join(work, d))); i++) await sleep(1000);
    } else {
      // Python's tarfile reads .tar.xz everywhere (GNU tar needs the separate xz tool); the "tar"
      // filter keeps TinyTeX's relative symlinks (latex → pdftex) and refuses paths outside `work`
      // -B: never write .pyc into the app (it would break the Mac bundle's signature; -I ignores PYTHONDONTWRITEBYTECODE)
      await run(python, ['-I', '-B', '-c', 'import sys, tarfile; tarfile.open(sys.argv[1]).extractall(sys.argv[2], filter="tar")', file, work]);
    }
    const found = fs.readdirSync(work).map((d) => path.join(work, d)).find((d) => binDir(d));
    if (!found) throw new Error(`the TinyTeX bundle has an unexpected layout (${fs.readdirSync(work).join(', ')})`);
    return found;
  }

  async function tlmgr(args, onLine) {
    const b = binDir(root);
    // a clean environment for TeX Live: a user's TEXMF* / PERL5LIB settings would point it elsewhere
    const env = { ...process.env };
    for (const k of Object.keys(env)) if (/^(TEXMF|TEXINPUTS|PERL5LIB|PERLLIB|KPSE)/i.test(k)) delete env[k];
    if (WIN) return run(path.join(b, 'tlmgr.bat'), args, { env, onLine, windowsBat: true });
    const dl = appDownloader();
    if (dl) Object.assign(env, { TEXLIVE_DOWNLOAD_PROGRAM: dl, TEXLIVE_DOWNLOAD_ARGS: '' });
    return run(path.join(b, 'tlmgr'), args, { env, onLine });
  }

  /**
   * tlmgr downloads with curl / wget / aria2c (or Perl's LWP, rarely installed). A slim Linux may
   * have none: then it gets ours — this app's binary in Node mode running tl-download.cjs. TeX Live
   * runs the program through a shell and splits on spaces, so it's a small wrapper script in a
   * folder without spaces. Returns its path, or null when the system has a downloader.
   */
  function appDownloader() {
    const forced = process.env.MANIMUI_TL_DOWNLOADER === 'app';
    if (!forced && ['curl', 'wget', 'aria2c'].some(onPath)) return null;
    // packaged builds: resources/scripts (a real file outside app.asar)
    const script = __dirname.includes(`${path.sep}app.asar`) ? path.join(process.resourcesPath, 'scripts', 'tl-download.cjs') : path.join(__dirname, 'tl-download.cjs');
    const q = (x) => `'${String(x).replace(/'/g, `'\\''`)}'`;
    const dir = /\s/.test(root) ? os.tmpdir() : root;
    const wrapper = path.join(dir, '.manimui-download');
    fs.writeFileSync(wrapper, `#!/bin/sh\nELECTRON_RUN_AS_NODE=1 exec ${q(process.execPath)} ${q(script)} "$@"\n`, { mode: 0o755 });
    console.error(`[latex] no curl / wget: tlmgr downloads through ${wrapper}`);
    return wrapper;
  }

  async function installPackages() {
    set({ step: 'packages', done: 0, count: PACKAGES.length, received: undefined, total: undefined });
    // a TinyTeX release is frozen; the package repository moves on daily and wants a current tlmgr
    await tlmgr(['update', '--self']).catch((e) => console.error('[latex] tlmgr update --self:', e.message));
    const progress = (l) => {
      // "[3/19, 00:02/00:20] install: dvisvgm [12k]"
      const m = /^\[(\d+)\/(\d+),/.exec(l);
      if (m) set({ step: 'packages', done: Number(m[1]), count: Number(m[2]) });
    };
    // tlmgr picks a random CTAN mirror each run: a flaky one gets a second chance
    for (let attempt = 1; ; attempt++) {
      try {
        await tlmgr(['install', ...PACKAGES], progress);
        return;
      } catch (e) {
        if (attempt < 2) continue;
        // latex + dvisvgm are what formulas need; the engine drops any \usepackage still missing
        if (hasTex(root)) return console.error('[latex] some packages failed, LaTeX works without them:', e.message);
        throw e;
      }
    }
  }

  async function checkPerl() {
    if (WIN) return; // TinyTeX for Windows carries its own Perl
    try {
      await run('perl', ['-mFile::Find', '-e', '1']); // (TinyTeX's own check: perl-base alone isn't enough)
    } catch (e) {
      throw new Error('TinyTeX needs Perl, which is not installed. Install it (Ubuntu/Debian: sudo apt install perl · Fedora: sudo dnf install perl) and try again.');
    }
  }

  // while it's there the engine ignores this TinyTeX (studio_runtime._tex_bin_dir): no formula
  // compiles against a half-installed package index (and caches "amsmath is missing")
  const MARKER = '.manimui-installing';
  const mark = (dir) => fs.writeFileSync(path.join(dir, MARKER), `${process.pid}\n`);

  async function doInstall() {
    set({ state: 'installing', step: 'prepare', error: null, received: 0, total: 0, done: 0, count: 0 });
    try {
      await installSteps();
    } finally {
      fs.rmSync(path.join(root, MARKER), { force: true });
    }
    set({ state: 'done', step: null }); // (after the marker is gone: the renderer re-renders on this)
  }

  async function installSteps() {
    await checkPerl();
    if (binDir(root)) mark(root);
    if (!binDir(root)) {
      const parent = path.dirname(root);
      fs.mkdirSync(parent, { recursive: true });
      // a leftover without tlmgr (an interrupted install…): keep it aside rather than delete it
      if (fs.existsSync(root)) fs.renameSync(root, `${root}.old-${Date.now()}`);
      const work = fs.mkdtempSync(path.join(parent, '.manimui-tinytex-'));
      try {
        const asset = await resolveAsset();
        const file = path.join(work, asset.name);
        await download(asset, file);
        const unpacked = await extract(file, work);
        mark(unpacked);
        // Windows: an antivirus scanning the fresh files can hold the folder for a moment
        for (let i = 0; ; i++) {
          try {
            fs.renameSync(unpacked, root);
            break;
          } catch (e) {
            if (!WIN || i >= 20) throw e;
            await sleep(500);
          }
        }
      } finally {
        // (Windows: files an antivirus is still scanning can't go yet; never hide the real error)
        try {
          fs.rmSync(work, { recursive: true, force: true, maxRetries: 20, retryDelay: 500 });
        } catch (e) {
          console.error('[latex] could not remove', work, e.message);
        }
      }
    }
    await installPackages();
    if (!hasTex(root)) throw new Error('TinyTeX was installed but latex / dvisvgm are missing');
  }

  return {
    dir: root,
    get: () => state,
    install() {
      if (running) return running;
      running = doInstall()
        .catch((e) => {
          console.error('[latex] install failed:', e);
          set({ state: 'error', error: String(e.message || e) });
        })
        .finally(() => { running = null; })
        .then(() => state);
      return running;
    },
  };
}

module.exports = { createLatexInstaller, defaultTinyTexDir, PACKAGES };
