#!/usr/bin/env node
// ------------------------------------------------------------------------
// iSmartSchool – Cloudflare build (Settings → Build → Build command:
//   node cloudflare-build.mjs
// Does what the GitHub workflow does before building:
//   1. refuses files a browser renamed ("app (2).js") — they would be ignored;
//   2. puts files uploaded through the GitHub website back into folders;
//   3. checks every JavaScript file for syntax errors;
//   4. runs scripts/build.mjs --cloudflare  → _site/ with security headers.
// The Apps Script URL comes from the APPS_SCRIPT_URL build variable
// (Cloudflare → your Worker → Settings → Build → Variables and secrets).
// ------------------------------------------------------------------------
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(fileURLToPath(import.meta.url), '..');
const at = (...p) => join(root, ...p);
const fail = (m) => { console.error('✖ ' + m); process.exit(1); };

const renamed = readdirSync(root).filter((n) => / \(\d+\)\./.test(n));
if (renamed.length) fail('These files have a browser-added number in their name and would NOT be used: ' + renamed.join(', ') +
  '. Delete the old file with the plain name, then rename each to its plain name (e.g. "app (2).js" → "app.js").');

const LAYOUT = {
  'site': ['index.html', 'config.js', 'manifest.webmanifest', 'sw.js'],
  'site/assets/css': ['app.css', 'offline.css'],
  'site/assets/js': ['api.js', 'app.js', 'sync-ui.js', 'pwa.js', 'theme-init.js', 'frame-guard.js', 'moved.js'],
  'site/assets/icons': ['apple-touch-icon.png', 'favicon-32.png', 'favicon.svg', 'icon-192.png', 'icon-512.png', 'maskable-512.png'],
  'site/assets/vendor': ['exceljs.min.js'],
  'scripts': ['build.mjs', 'make-gas-index.mjs']
};
if (existsSync(at('site', 'index.html'))) {
  console.log('✔ Folder layout already present');
} else {
  const missing = [];
  for (const [dir, files] of Object.entries(LAYOUT)) {
    mkdirSync(at(dir), { recursive: true });
    for (const f of files) {
      if (existsSync(at(f))) renameSync(at(f), at(dir, f));
      else if (!existsSync(at(dir, f))) missing.push(f);
    }
  }
  if (missing.length) fail('Missing from the repository: ' + missing.join(', '));
  console.log('✔ Arranged uploaded files into site/ and scripts/');
}

const node = process.execPath;
const js = ['site/sw.js', 'site/config.js', 'scripts/build.mjs', 'scripts/make-gas-index.mjs']
  .concat(readdirSync(at('site/assets/js')).filter((f) => f.endsWith('.js')).map((f) => 'site/assets/js/' + f));
for (const f of js) {
  try { execFileSync(node, ['--check', at(f)], { stdio: 'pipe' }); }
  catch (e) { fail('Syntax error in ' + f + ':\n' + String(e.stderr || e.message)); }
}
console.log('✔ JavaScript syntax OK (' + js.length + ' files)');

execFileSync(node, [at('scripts', 'build.mjs'), '--cloudflare'], { stdio: 'inherit', env: process.env });
