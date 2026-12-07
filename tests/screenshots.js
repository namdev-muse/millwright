// Millwright v0.1.0 — size sweep screenshots.
// Serves the game dir over local HTTP and captures the menu +
// gameplay at 1280x720, 2560x1080 and 1080x2340 (portrait), plus
// millworks 2 and 3 and a flood-fail state at 1280x720 (active-play
// evidence across the M1 curve).
// Inspect every shot by eye: no clipped or overlapping elements,
// no cut-off text, HUD fits. The 1280x720 menu + gameplay shots are
// also copied to docs/screenshots/ for the README.
//
// Run: node tests/screenshots.js (Chromium headless shell by default;
// PW_BROWSER=firefox for Firefox).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { execFile } from 'node:child_process';

const GAME_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SHOTS_DIR = path.join(os.tmpdir(), 'millwright-size-sweep');
// Same offline discipline as render-check.js: fulfil the pinned
// Three.js import-map URL from a local curl cache.
const THREE_URL = 'https://cdn.jsdelivr.net/npm/three@0.160.0/build/three.module.js';
const THREE_CACHE = path.join(os.tmpdir(), 'millwright-three-0.160.0.module.js');
const THREE_CACHE_FALLBACKS = [
  path.join(os.tmpdir(), 'emberline-three-0.160.0.module.js'),
  path.join(os.tmpdir(), 'knight-vigil-three-0.160.0.module.js'),
  path.join(os.tmpdir(), 'cinder-reef-three-0.160.0.module.js'),
  path.join(os.tmpdir(), 'tidebound-foundry-three-0.160.0.module.js'),
];
async function fetchThreeModule() {
  for (const candidate of [THREE_CACHE, ...THREE_CACHE_FALLBACKS]) {
    try {
      const st = fs.statSync(candidate);
      if (st.size > 100000) return candidate;
    } catch { /* not cached yet */ }
  }
  await new Promise((resolve, reject) => {
    execFile('curl', ['-s', '-o', THREE_CACHE, THREE_URL], (err) => (err ? reject(err) : resolve()));
  });
  const st = fs.statSync(THREE_CACHE);
  if (st.size < 100000) throw new Error('downloaded Three.js module is unexpectedly small');
  return THREE_CACHE;
}
async function routeThree(page, cached) {
  await page.route(THREE_URL, (route) => route.fulfill({ path: cached, contentType: 'text/javascript' }));
  // Route the three/addons/ imports (postprocessing, environment)
  // from jsdelivr via curl on demand, same cache as render-check.js.
  const addonCacheDir = path.join(os.tmpdir(), 'millwright-three-addons');
  fs.mkdirSync(addonCacheDir, { recursive: true });
  // Pre-fetch the addon graph before the page loads (see render-check.js).
  const ADDONS = [
    'postprocessing/EffectComposer.js', 'postprocessing/RenderPass.js',
    'postprocessing/UnrealBloomPass.js', 'postprocessing/OutputPass.js',
    'postprocessing/ShaderPass.js', 'postprocessing/MaskPass.js',
    'postprocessing/Pass.js', 'shaders/CopyShader.js',
    'shaders/LuminosityHighPassShader.js', 'shaders/OutputShader.js',
    'environments/RoomEnvironment.js',
  ];
  for (const rel of ADDONS) {
    const cacheFile = path.join(addonCacheDir, rel.replaceAll('/', '__'));
    try {
      if (fs.statSync(cacheFile).size >= 100) continue;
    } catch { /* fetch below */ }
    await new Promise((resolve, reject) => {
      execFile('curl', ['-s', '-o', cacheFile, `https://cdn.jsdelivr.net/npm/three@0.160.0/examples/jsm/${rel}`], (err) => (err ? reject(err) : resolve()));
    });
  }
  await page.route('https://cdn.jsdelivr.net/npm/three@0.160.0/examples/jsm/**', async (route) => {
    const url = route.request().url();
    const rel = url.split('/examples/jsm/')[1];
    const cacheFile = path.join(addonCacheDir, rel.replaceAll('/', '__'));
    try {
      const st = fs.statSync(cacheFile);
      if (st.size < 100) throw new Error('stale cache');
    } catch {
      await new Promise((resolve, reject) => {
        execFile('curl', ['-s', '-o', cacheFile, url], (err) => (err ? reject(err) : resolve()));
      });
    }
    await route.fulfill({ path: cacheFile, contentType: 'text/javascript' });
  });
}
const DOCS_DIR = path.join(GAME_DIR, 'docs', 'screenshots');
const SIZES = [
  { name: '1280x720', width: 1280, height: 720, deviceScaleFactor: 1 },
  { name: '2560x1080', width: 2560, height: 1080, deviceScaleFactor: 0.5 },
  { name: '1080x2340', width: 1080, height: 2340, deviceScaleFactor: 0.5 },
];

const MIME = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
};
function findHeadlessShell() {
  const base = path.join(os.homedir(), '.cache', 'ms-playwright');
  try {
    for (const entry of fs.readdirSync(base)) {
      const candidate = path.join(base, entry, 'chrome-headless-shell-linux64', 'chrome-headless-shell');
      if (fs.existsSync(candidate)) return candidate;
    }
  } catch { /* cache dir missing */ }
  return null;
}
function loadPlaywright() {
  const require = createRequire(import.meta.url);
  const candidates = [
    '../node_modules/playwright-core',
    '../../emberline/node_modules/playwright-core',
  ];
  for (const c of candidates) {
    try { return require(fileURLToPath(new URL(c, import.meta.url))); } catch { /* try next */ }
  }
  throw new Error('playwright-core not found (looked in millwright and emberline node_modules)');
}

// CDP capture: composited page incl. DOM, no font/network wait
// (page.screenshot stalls under swiftshader; canvas toDataURL is
// black without preserveDrawingBuffer).
async function snap(page, file) {
  try {
    const cdp = await page.context().newCDPSession(page);
    const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(file, Buffer.from(data, 'base64'));
    return;
  } catch (err) {
    console.log(`  (CDP capture failed for ${path.basename(file)} — falling back to page.screenshot)`);
  }
  await page.screenshot({ timeout: 300000, path: file });
}

const server = http.createServer((req, res) => {
  const urlPath = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
  const file = path.join(GAME_DIR, urlPath === '/' ? 'index.html' : urlPath);
  if (!file.startsWith(GAME_DIR) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404); res.end('not found'); return;
  }
  res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;

const { chromium, firefox } = loadPlaywright();
const PW_BROWSER = process.env.PW_BROWSER || 'chromium';
const errors = [];
let browser;
try {
  const cachedThree = await fetchThreeModule();
  if (PW_BROWSER === 'firefox') {
    browser = await firefox.launch({ args: ['--no-sandbox'] });
  } else {
    const executablePath = findHeadlessShell();
    browser = await chromium.launch({
      ...(executablePath ? { executablePath } : {}),
      args: ['--no-sandbox', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--autoplay-policy=no-user-gesture-required'],
    });
  }
  fs.mkdirSync(SHOTS_DIR, { recursive: true });
  fs.mkdirSync(DOCS_DIR, { recursive: true });

  for (const size of SIZES) {
    const context = await browser.newContext({
      viewport: { width: size.width, height: size.height },
      deviceScaleFactor: size.deviceScaleFactor,
      timezoneId: 'Asia/Bangkok',
    });
    const page = await context.newPage();
    await routeThree(page, cachedThree);
    page.on('console', (msg) => { if (msg.type() === 'error') errors.push(`console: ${msg.text()}`); });
    page.on('pageerror', (err) => errors.push(`pageerror: ${String(err)}`));
    await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'domcontentloaded', timeout: 90000 });
    await page.waitForFunction(() => window.__mill, null, { timeout: 30000 });
    await page.waitForTimeout(2500);
    await snap(page, path.join(SHOTS_DIR, `menu-${size.name}.png`));
    console.log(`  menu-${size.name}.png`);

    // Gameplay: millwork 1 after two solver-route acts (sluice open,
    // gear turned — wheel mid-turn, water running).
    await page.evaluate(() => {
      window.__mill.startMillwork(1);
      const sol = window.__mill.solution(1);
      window.__mill.act(sol.path[0].tool, sol.path[0].x, sol.path[0].y);
      window.__mill.act(sol.path[1].tool, sol.path[1].x, sol.path[1].y);
    });
    await page.waitForTimeout(1500);
    await snap(page, path.join(SHOTS_DIR, `gameplay-${size.name}.png`));
    console.log(`  gameplay-${size.name}.png`);

    if (size.name === '1280x720') {
      await page.evaluate(() => {
        window.__mill.startMillwork(2);
        const sol = window.__mill.solution(2);
        window.__mill.act(sol.path[0].tool, sol.path[0].x, sol.path[0].y);
        window.__mill.act(sol.path[1].tool, sol.path[1].x, sol.path[1].y);
      });
      await page.waitForTimeout(1500);
      await snap(page, path.join(SHOTS_DIR, 'millwork2-1280x720.png'));
      console.log('  millwork2-1280x720.png');

      await page.evaluate(() => {
        window.__mill.startMillwork(3);
        const sol = window.__mill.solution(3);
        for (const m of sol.path.slice(0, 4)) window.__mill.act(m.tool, m.x, m.y);
      });
      await page.waitForTimeout(1500);
      await snap(page, path.join(SHOTS_DIR, 'millwork3-1280x720.png'));
      console.log('  millwork3-1280x720.png');

      // Flood-fail state: open the wheel sluice, never touch the
      // drain — the pit floods out by turn 5.
      await page.evaluate(() => {
        window.__mill.startMillwork(1);
        window.__mill.act('sluice', 3, 1);
        for (let i = 0; i < 4; i++) { if (window.__mill.state.phase !== 'playing') break; window.__mill.act('wait'); }
      });
      await page.waitForFunction(() => window.__mill.state.phase === 'gameover', null, { timeout: 15000 });
      await page.waitForTimeout(1200);
      await snap(page, path.join(SHOTS_DIR, 'fail-1280x720.png'));
      console.log('  fail-1280x720.png');
    }
    await context.close();
  }

  for (const name of ['menu-1280x720.png', 'gameplay-1280x720.png']) {
    fs.copyFileSync(path.join(SHOTS_DIR, name), path.join(DOCS_DIR, name));
  }
  if (errors.length) {
    console.error(`size-sweep: FAIL — ${errors.length} console/page errors: ${errors.slice(0, 5).join(' | ')}`);
    process.exitCode = 1;
  } else {
    console.log(`size-sweep: PASS — shots in ${SHOTS_DIR} — INSPECT BY EYE at all 3 sizes (no clipped/overlapping elements)`);
  }
} finally {
  if (browser) await browser.close().catch(() => {});
  server.close();
}
