#!/usr/bin/env node
// ------------------------------------------------------------------------
// iSmartSchool – build for GitHub Pages or Cloudflare
//
//   node scripts/build.mjs               → GitHub Pages build in _site/
//   node scripts/build.mjs --cloudflare  → Cloudflare build in _site/ (adds _headers:
//                                          security headers, no .nojekyll)
//
// 1. Copies site/ to _site/.
// 2. If APPS_SCRIPT_URL is set (GitHub repository variable), writes it into
//    config.js so the URL never has to be committed.
// 3. Hashes every file and stamps the service worker with a BUILD_ID and
//    the exact precache list. Any change to any file → new BUILD_ID → the
//    app offers "Update now" and old copies are removed from devices.
// 4. Checks the result (all referenced files exist, config looks right).
// ------------------------------------------------------------------------
import { createHash } from 'node:crypto';
import { cpSync, existsSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(fileURLToPath(import.meta.url), '..', '..');
const SRC = join(root, 'site');
const OUT = join(root, '_site');
const fail = (msg) => { console.error('✖ ' + msg); process.exit(1); };
const CLOUDFLARE = process.argv.includes('--cloudflare');

rmSync(OUT, { recursive: true, force: true });
cpSync(SRC, OUT, { recursive: true });

// --- 2. API URL ---------------------------------------------------------
const apiUrl = (process.env.APPS_SCRIPT_URL || '').trim();
const cfgPath = join(OUT, 'config.js');
let cfg = readFileSync(cfgPath, 'utf8');
if (apiUrl) {
  if (!/^https:\/\/script\.google\.com\/macros\/s\/[\w-]+\/exec$/.test(apiUrl)) {
    fail('APPS_SCRIPT_URL must look like https://script.google.com/macros/s/<id>/exec (got: ' + apiUrl + ')');
  }
  cfg = cfg.replace(/apiUrl:\s*'[^']*'/, `apiUrl: '${apiUrl}'`);
  writeFileSync(cfgPath, cfg);
  console.log('✔ API URL set from APPS_SCRIPT_URL');
} else {
  const m = /apiUrl:\s*'([^']*)'/.exec(cfg);
  if (!m || !m[1]) console.warn('⚠ No API URL: set the APPS_SCRIPT_URL repository variable or fill apiUrl in site/config.js. The app will show a "not connected" message.');
  else if (!/^https:\/\/script\.google\.com\/macros\/s\/[\w-]+\/exec$/.test(m[1])) fail('apiUrl in config.js does not look like an Apps Script web app URL ending in /exec');
}

// --- 2b. Moved address (only for the OLD copy after a move) -------------
// The Cloudflare copy IS the new address, so it never carries movedTo (no loop).
const movedTo = CLOUDFLARE ? '' : (process.env.MOVED_TO_URL || '').trim().replace(/\/?$/, '/');
if (movedTo && movedTo !== '/' ) {
  if (!/^https:\/\/[a-z0-9.-]+\.[a-z]{2,}(\/[\w.\/-]*)?$/i.test(movedTo)) fail('MOVED_TO_URL must be an https:// address (got: ' + movedTo + ')');
  cfg = readFileSync(cfgPath, 'utf8');
  if (!/movedTo:\s*'[^']*'/.test(cfg)) fail('config.js has no movedTo setting; upload the latest config.js.');
  writeFileSync(cfgPath, cfg.replace(/movedTo:\s*'[^']*'/, `movedTo: '${movedTo}'`));
  console.log('✔ This copy will send staff to ' + movedTo);
} else {
  cfg = readFileSync(cfgPath, 'utf8');
  if (/movedTo:\s*'[^']+'/.test(cfg)) writeFileSync(cfgPath, cfg.replace(/movedTo:\s*'[^']*'/, "movedTo: ''"));
}
if (CLOUDFLARE) rmSync(join(OUT, '.nojekyll'), { force: true });   // GitHub-only file

// --- 3. Precache list + build id ---------------------------------------
const walk = (dir) => readdirSync(dir).flatMap((n) => {
  const p = join(dir, n);
  return statSync(p).isDirectory() ? walk(p) : [p];
});
const SKIP = new Set(['sw.js', '.nojekyll', '404.html', '_headers', '_redirects', '.assetsignore']);
const LAZY = new Set(['assets/vendor/exceljs.min.js']);
const files = walk(OUT).map((p) => relative(OUT, p).split(sep).join('/')).filter((f) => !SKIP.has(f)).sort();
const precache = ['./'].concat(files.filter((f) => !LAZY.has(f)));

const hash = createHash('sha256');
for (const f of files) { hash.update(f); hash.update(readFileSync(join(OUT, f))); }
const buildId = hash.digest('hex').slice(0, 12);

const swPath = join(OUT, 'sw.js');
let sw = readFileSync(swPath, 'utf8');
if (!sw.includes('__BUILD_ID__') || !sw.includes('/*__PRECACHE_LIST__*/')) fail('sw.js is missing its build markers');
sw = sw.replace("'__BUILD_ID__'", JSON.stringify(buildId))
       .replace(/\/\*__PRECACHE_LIST__\*\/[\s\S]*?\/\*__END_PRECACHE_LIST__\*\//, JSON.stringify(precache, null, 2));
writeFileSync(swPath, sw);

// --- 4. Checks ----------------------------------------------------------
const index = readFileSync(join(OUT, 'index.html'), 'utf8');
for (const [, ref] of index.matchAll(/(?:src|href)="([^"#:]+)"/g)) {
  if (!existsSync(join(OUT, ref.split('?')[0]))) fail('index.html references a missing file: ' + ref);
}
// The Content-Security-Policy allows no inline script: an inline <script> or on…= handler
// would silently not run (and log a CSP error), so the build refuses them.
if (/<script(?![^>]*\bsrc=)[^>]*>/i.test(index)) fail('index.html contains an inline <script>; move it into a file under assets/js/.');
if (/\son[a-z]+\s*=\s*["']/i.test(index)) fail('index.html contains an inline event handler (on…="…"); attach it in assets/js/app.js instead.');
if (!/http-equiv="Content-Security-Policy"/.test(index)) fail('index.html lost its Content-Security-Policy meta tag.');
if (index.indexOf('assets/js/frame-guard.js') < 0) fail('index.html must load assets/js/frame-guard.js in <head> (clickjacking protection).');
const manifest = JSON.parse(readFileSync(join(OUT, 'manifest.webmanifest'), 'utf8'));
for (const icon of manifest.icons) if (!existsSync(join(OUT, icon.src))) fail('manifest icon missing: ' + icon.src);
if (!CLOUDFLARE && !existsSync(join(OUT, '.nojekyll'))) writeFileSync(join(OUT, '.nojekyll'), '');

// --- 5. Cloudflare security headers ----------------------------------
// The Content-Security-Policy is taken from index.html, so the page and the
// header can never disagree. The header adds what a <meta> tag cannot do:
// frame-ancestors (clickjacking), plus the other protective headers.
if (CLOUDFLARE) {
  const csp = (/http-equiv="Content-Security-Policy"\s+content="([^"]+)"/.exec(index) || [])[1];
  if (!csp) fail('Could not read the Content-Security-Policy from index.html.');
  const allowFraming = /allowFraming:\s*true/.test(readFileSync(cfgPath, 'utf8'));
  const headers = [
    '# Generated by scripts/build.mjs --cloudflare. Do not edit; change index.html or build.mjs.',
    '/*',
    '  Content-Security-Policy: ' + csp + (allowFraming ? '' : "; frame-ancestors 'none'"),
    '  Strict-Transport-Security: max-age=63072000; includeSubDomains',
    '  X-Content-Type-Options: nosniff',
    '  Referrer-Policy: strict-origin-when-cross-origin',
    '  Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=(), usb=(), serial=(), hid=(), midi=(), magnetometer=(), gyroscope=(), accelerometer=(), browsing-topics=()',
    '  Cross-Origin-Opener-Policy: same-origin',
    '  Cross-Origin-Resource-Policy: same-origin',
    '  X-Robots-Tag: noindex, nofollow',
    ...(allowFraming ? [] : ['  X-Frame-Options: DENY']),
    ''
    // No Cache-Control rules: Cloudflare already sends "max-age=0, must-revalidate"
    // with an ETag for every file, so each update is picked up at once (and a
    // second Cache-Control rule would be merged into the first, not replace it).
  ].join('\n');
  if (headers.split('\n').some((l) => l.length > 2000)) fail('A _headers line is longer than Cloudflare allows (2,000 characters).');
  writeFileSync(join(OUT, '_headers'), headers);
  console.log('✔ Cloudflare security headers written (_headers)' + (allowFraming ? ' — framing ALLOWED by config.js' : ''));
}

const kb = Math.round(files.reduce((t, f) => t + statSync(join(OUT, f)).size, 0) / 1024);
console.log(`✔ Built _site/  build ${buildId}  ·  ${precache.length} files precached  ·  ${kb} KB total`);
