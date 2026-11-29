// TeX Live's downloader for systems without curl / wget (a slim Linux; tlmgr's Perl LWP isn't there
// either). electron/latex.cjs points TEXLIVE_DOWNLOAD_PROGRAM at a wrapper that runs this file with the
// app's own binary (ELECTRON_RUN_AS_NODE=1): tlmgr calls `<program> <dest|-> <url>`, "-" = stdout.
// Node's fetch carries its own CA certificates, so nothing from the system is needed.
// Kept as a real file (asarUnpack) so the binary in Node mode can run it.
const fs = require('fs');

async function main() {
  const [dest, url] = process.argv.slice(-2);
  if (!dest || !/^(https?|ftp):\/\//.test(url || '')) {
    process.stderr.write('usage: tl-download.cjs <dest|-> <url>\n');
    process.exit(2);
  }
  let lastError;
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, 2000 * attempt));
    try {
      const r = await fetch(url, { redirect: 'follow', headers: { 'User-Agent': 'texlive/manimui' }, signal: AbortSignal.timeout(300000) });
      if (r.status === 404) {
        process.stderr.write(`${url}: 404\n`);
        process.exit(1); // missing: tlmgr decides what to do (no point retrying)
      }
      if (!r.ok || !r.body) throw new Error(`HTTP ${r.status}`);
      const out = dest === '-' ? process.stdout : fs.createWriteStream(dest);
      const reader = r.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!out.write(value)) await new Promise((res) => out.once('drain', res));
      }
      if (dest !== '-') await new Promise((res, rej) => out.end((e) => (e ? rej(e) : res())));
      return;
    } catch (e) {
      lastError = e;
      if (dest === '-') break; // part of it may be on stdout already: let tlmgr retry
    }
  }
  process.stderr.write(`${url}: ${lastError && lastError.message}\n`);
  process.exit(1);
}

main();
