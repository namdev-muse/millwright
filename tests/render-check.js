// Millwright v0.1.0 — headless browser render check.
// Serves the game dir over local HTTP, loads it in a headless browser,
// and asserts the M1 build by hook and by eye:
//   - the menu renders over a LIVE demo (the demo millwright replays
//     the solver route behind the panels), with the version readable,
//     no engine text, one clear primary Play action, 3 millworks
//   - Play starts millwork 1 with the HUD (turns gauge, pond gauge,
//     pressure gauge, order pips, GEAR/TURN/SLUICE/ENGAGE/WAIT tools,
//     locked ? chips); a real keyboard cursor + Enter act, a real
//     cell click, and hook acts all spend turns
//   - named denied cues: rotating a floor cell / engaging an
//     undriven stone names its reason (Tide lesson), never silence;
//     locked pressure/orders chips name their locks on click
//   - the autopilot (solver route, real acts) clears millwork 1 at
//     exactly par in the real browser; the complete screen shows
//     score + parts + rank S; the best score is saved; millwork 2
//     unlocks
//   - restart (R) resets; pause focuses Resume; Enter resumes
//   - budget fail: wasting turns ends the run with a summary
//   - ?mill=2 jumps straight in; ?unlock=1 unlocks all cards
//   - accessibility toggles (shake/flash/music/text/contrast) apply
//     and persist; portrait layout fits with the HUD visible
//   - zero console errors and zero page errors
//
// Run: node tests/render-check.js (Chromium headless shell by default;
// PW_BROWSER=firefox for Firefox).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { execFile } from 'node:child_process';

const GAME_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SHOTS_DIR = path.join(os.tmpdir(), 'millwright-render-check');
// The headless browser cannot reach the CDN through this VM's proxy,
// so fetch the pinned Three.js module via curl (which honours the
// proxy env) and fulfil the import-map URL locally — the tidebound-
// foundry pattern. The shipped game still loads from jsdelivr.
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
  // M5: the game now imports postprocessing/environment addons via the
  // import map's three/addons/ prefix. Route those from jsdelivr the
  // same way — curl each file on demand into a /tmp cache keyed by
  // its path under examples/jsm/ (addons import each other
  // relatively, so on-demand fetching covers the whole graph).
  const addonCacheDir = path.join(os.tmpdir(), 'millwright-three-addons');
  fs.mkdirSync(addonCacheDir, { recursive: true });
  // Pre-fetch the addon graph before the page loads so the route
  // handler never waits on curl mid-module-load (boot-timeout flake).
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

let passed = 0;
let failed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log('  PASS ' + name); }
  else { failed++; console.error('  FAIL ' + name + (extra !== undefined ? ' — ' + extra : '')); }
}
async function shot(page, name) {
  // CDP capture first: composited page incl. DOM, no font/network
  // wait (page.screenshot stalls under swiftshader at DSF 2, and
  // canvas toDataURL is black without preserveDrawingBuffer).
  try {
    const cdp = await page.context().newCDPSession(page);
    const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(SHOTS_DIR, name), Buffer.from(data, 'base64'));
    return;
  } catch (err) {
    console.log(`  (CDP screenshot ${name} failed — falling back to page.screenshot)`);
  }
  await page.screenshot({ timeout: 60000, path: path.join(SHOTS_DIR, name) });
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
  const context = await browser.newContext({
    viewport: { width: 1280, height: 720 },
    deviceScaleFactor: 2,
    timezoneId: 'Asia/Bangkok',
  });
  const page = await context.newPage();
  await routeThree(page, cachedThree);
  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    if (msg.text().includes('InvalidStateError: Navigated away from page')) return;
    errors.push(`console: ${msg.text()}`);
  });
  page.on('pageerror', (err) => errors.push(`pageerror: ${String(err)}`));

  await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'domcontentloaded', timeout: 90000 });
  await page.waitForFunction(() => window.__mill, null, { timeout: 60000 });
  await page.waitForTimeout(2000);
  const menuText = await page.evaluate(() => document.body.innerText);
  check('menu shows the game title', /MILLWRIGHT/i.test(menuText));
  check('menu has one clear primary Play action', await page.evaluate(() => {
    const primaries = [...document.querySelectorAll('#menu button.primary')];
    return primaries.length === 1 && primaries[0].id === 'btn-play';
  }));
  check('menu shows the game version (live version verifiable by eye)', /Millwright v0\.2\.0/.test(menuText), menuText.slice(0, 200));
  check('no engine text on the player-facing menu', !/three\.js|webgl/i.test(menuText.replace(/needs WebGL/i, '')));
  check('menu lists 12 millworks (M2)', await page.evaluate(() => window.__mill.millworks().length === 12));
  check('hook reports version 0.2.0', await page.evaluate(() => window.__mill.version === '0.2.0'));
  check('hook certifies pars 6/6/8/9/10/11/12/13/14/15/16/17 + budgets 11/11/13/14/15/16/17/18/19/20/21/22', await page.evaluate(() => {
    const bs = window.__mill.millworks();
    return bs.length === 12
      && bs.map((b) => b.par).join(',') === '6,6,8,9,10,11,12,13,14,15,16,17'
      && bs.map((b) => b.budget).join(',') === '11,11,13,14,15,16,17,18,19,20,21,22';
  }));
  // Solver routes are checked one millwork per evaluate: the live
  // solve of M12 takes ~15s, and all 12 in one evaluate would risk
  // the 30s evaluate timeout.
  const PARS12 = [6, 6, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17];
  let solsOk = true;
  let solsDetail = '';
  for (let n = 1; n <= 12; n++) {
    const s = await page.evaluate((id) => window.__mill.solution(id), n);
    if (!s || s.actions !== PARS12[n - 1] || s.path.length !== s.actions) {
      solsOk = false; solsDetail = `M${n}: ${JSON.stringify(s && s.actions)}`; break;
    }
  }
  check('hook solver routes match par on all 12 millworks', solsOk, solsDetail);
  const demo1 = await page.evaluate(() => ({ info: window.__mill.info(), demo: window.__mill.state.demo, demoMillwork: window.__mill.state.demoMillwork }));
  check('live demo runs behind the menu (demo on, millwork 1)', demo1.demo === true && demo1.demoMillwork === 1, JSON.stringify(demo1));
  await page.waitForFunction((s) => {
    const i = window.__mill.info();
    return i.turn !== s.turn || window.__mill.state.demoMillwork !== s.demoMillwork;
  }, { turn: demo1.info.turn, demoMillwork: demo1.demoMillwork }, { timeout: 90000 }).catch(() => {});
  const demo2 = await page.evaluate(() => ({ info: window.__mill.info(), demoMillwork: window.__mill.state.demoMillwork }));
  check('live demo plays behind the menu (turns advance / millwork cycles)',
    demo2.info.turn !== demo1.info.turn || demo2.demoMillwork !== demo1.demoMillwork,
    JSON.stringify({ demo1, demo2 }));
  check('the waterwheel turns in the demo world (wheel angle moves)', await page.evaluate(() => {
    const a = window.__mill.feel().wheelAngle;
    return Math.abs(a) > 0.05;
  }), JSON.stringify(await page.evaluate(() => window.__mill.feel())));
  await shot(page, 'menu-1280x720.png');

  await page.click('#btn-millworks', { timeout: 120000 });
  await page.waitForFunction(() => !document.getElementById('millworks').classList.contains('hidden'), null, { timeout: 5000 });
  await page.waitForTimeout(800);
  check('millwork select shows 12 millwork cards', await page.evaluate(() => document.querySelectorAll('#millwork-grid .level-card').length === 12));
  check('millwork 1 unlocked, 2-12 locked on a fresh save', await page.evaluate(() => {
    const cards = [...document.querySelectorAll('#millwork-grid .level-card')];
    return cards.length === 12 && !cards[0].disabled && cards.slice(1).every((c) => c.disabled);
  }));
  await shot(page, 'millworks-1280x720.png');
  await page.click('#btn-millworks-back', { timeout: 120000 });
  await page.waitForFunction(() => window.__mill.state.phase === 'menu', null, { timeout: 5000 });

  await page.click('#btn-play', { timeout: 120000 });
  await page.waitForFunction(() => window.__mill.state.phase === 'playing', null, { timeout: 5000 });
  check('Play starts millwork 1', await page.evaluate(() => window.__mill.state.millworkId === 1));
  check('HUD is visible while playing', await page.evaluate(() => !document.getElementById('hud').classList.contains('hidden')));
  check('HUD clock shows run time (Time M:SS)', await page.evaluate(() =>
    /^Time \d+:\d{2}$/.test(document.getElementById('hud-time').textContent)));
  check('HUD shows turns gauge + pond + pressure + orders (current state, no oracle)', await page.evaluate(() => {
    const hud = document.getElementById('hud').textContent;
    return /TURNS 11/.test(hud) && /POND/.test(hud) && /PRESSURE/.test(hud) && /ORDERS/.test(hud) && !/suggest|recommend/i.test(hud);
  }), await page.evaluate(() => document.getElementById('hud').textContent.slice(0, 200)));
  check('hint names the pond and the drain (state, no oracle)', await page.evaluate(() =>
    /pond/i.test(document.getElementById('hud-hint').textContent) && /drain/i.test(document.getElementById('hud-hint').textContent)),
    await page.evaluate(() => document.getElementById('hud-hint').textContent));
  check('order board shows 4 flour pips for the one millstone', await page.evaluate(() =>
    document.querySelectorAll('#hud-orders-pips .flour-pip').length === 4));
  check('GEAR tool selected by default; locked chips show ? PRESSURE / ? ORDERS', await page.evaluate(() =>
    document.getElementById('tool-gear').classList.contains('selected')
    && document.getElementById('chip-pressure').textContent.trim() === '? PRESSURE'
    && document.getElementById('chip-orders').textContent.trim() === '? ORDERS'
    && document.getElementById('chip-pressure').classList.contains('locked')
    && document.getElementById('chip-orders').classList.contains('locked')));
  const audio = await page.evaluate(() => window.__mill.audio());
  check('music loop runs after Play (audio live, scheduler on)', audio.musicOn && audio.playing, JSON.stringify(audio));
  check('millwork 1 starts with full budget, wheel off, pond 1/3', await page.evaluate(() => {
    const i = window.__mill.info();
    return i.phase === 'playing' && i.turn === 0 && i.turnsLeft === 11 && i.wheelPowered === false && i.pond === 1;
  }));
  await shot(page, 'gameplay-1280x720.png');

  // Real keyboard act: cursor starts at (5,3); drive it to the
  // wheel sluice (3,1) — parPath[0] — with the SLUICE tool (key 3).
  await page.keyboard.press('3');
  check('3 selects the sluice tool', await page.evaluate(() => window.__mill.info().tool === 'sluice'
    && document.getElementById('tool-sluice').classList.contains('selected')));
  const cursor0 = await page.evaluate(() => window.__mill.info().cursor);
  for (let i = 0; i < Math.abs(3 - cursor0.x); i++) await page.keyboard.press(3 > cursor0.x ? 'ArrowRight' : 'ArrowLeft');
  for (let i = 0; i < Math.abs(1 - cursor0.y); i++) await page.keyboard.press(1 > cursor0.y ? 'ArrowDown' : 'ArrowUp');
  check('arrow keys move the selection cursor to (3,1)', await page.evaluate(() => {
    const c = window.__mill.info().cursor;
    return c.x === 3 && c.y === 1;
  }), JSON.stringify(await page.evaluate(() => window.__mill.info().cursor)));
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => window.__mill.info().turn === 1, null, { timeout: 5000 });
  const afterKey = await page.evaluate(() => ({ info: window.__mill.info(), feel: window.__mill.feel() }));
  check('real keyboard act opens the wheel sluice (turn spent)', afterKey.info.turn === 1 && afterKey.info.sluiceOpen[0] === true && afterKey.info.wheelPowered === true, JSON.stringify(afterKey.info));
  check('sluice bundle fires (sluiceOpen counter + splash particles)', afterKey.feel.fxCounts.sluiceOpen >= 1 && afterKey.feel.splashAlive >= 1, JSON.stringify(afterKey.feel));
  check('HUD turns gauge follows the act', await page.evaluate(() =>
    /TURNS 10/.test(document.getElementById('hud-turns').textContent)));
  check('screen-space cell projects inside the viewport', await page.evaluate(() => {
    const p = window.__mill.cellScreen(3, 1);
    return p.x > 0 && p.x < window.innerWidth && p.y > 0 && p.y < window.innerHeight;
  }));

  // Tool keys: 2 selects rotate, 1 selects gear, Tab cycles, Space waits.
  await page.keyboard.press('2');
  check('2 selects the rotate tool', await page.evaluate(() => window.__mill.info().tool === 'rotate'
    && document.getElementById('tool-rotate').classList.contains('selected')));
  await page.keyboard.press('1');
  check('1 selects the gear tool', await page.evaluate(() => window.__mill.info().tool === 'gear'));
  await page.keyboard.press('Tab');
  check('Tab cycles the tool (gear -> rotate)', await page.evaluate(() => window.__mill.info().tool === 'rotate'));
  await page.keyboard.press('Tab');
  check('Tab cycles the tool again (rotate -> sluice)', await page.evaluate(() => window.__mill.info().tool === 'sluice'));
  await page.evaluate(() => { if (document.activeElement) document.activeElement.blur(); });
  await page.keyboard.press(' ');
  await page.waitForFunction(() => window.__mill.info().turn === 2, null, { timeout: 5000 });
  check('Space waits a turn', await page.evaluate(() => window.__mill.info().turn === 2));

  // Real cell click: click the drain sluice (2,3) with the sluice tool.
  await page.evaluate(() => window.__mill.startMillwork(1));
  await page.evaluate(() => window.__mill.setTool('sluice'));
  await page.waitForFunction(() => window.__mill.feel().trauma === 0, null, { timeout: 20000 }).catch(() => {});
  await page.waitForTimeout(600);
  const clickPoint = await page.evaluate(() => window.__mill.cellScreen(2, 3));
  await page.mouse.click(clickPoint.x, clickPoint.y);
  await page.waitForFunction(() => window.__mill.info().turn === 1, null, { timeout: 15000 });
  const afterClick = await page.evaluate(() => ({ info: window.__mill.info(), feel: window.__mill.feel() }));
  check('real cell click opens the drain sluice (turn spent)', afterClick.info.turn === 1 && afterClick.info.sluiceOpen[1] === true, JSON.stringify(afterClick.info));

  // Denied acts name their reasons (never silence), free of charge.
  const denied = await page.evaluate(() => {
    window.__mill.act('rotate', 1, 1); // headrace — no gear there
    const toast = document.getElementById('hud-toast');
    return { turn: window.__mill.info().turn, toast: toast.textContent, hidden: toast.classList.contains('hidden'), deniedFx: window.__mill.feel().fxCounts.denied, lastDenied: window.__mill.feel().lastDenied, trauma: window.__mill.feel().trauma };
  });
  check('rotating a gearless cell is denied with a named reason (never silence)',
    denied.turn === 1 && denied.deniedFx >= 1 && denied.lastDenied === 'nogear' && !denied.hidden && /No gear/i.test(denied.toast), JSON.stringify(denied));
  check('denied bundle includes shake', denied.trauma > 0.02, JSON.stringify(denied));
  check('denial flashes the amber X marker at the refused cell', await page.evaluate(() =>
    window.__mill.feel().denialMarkerVisible === true));
  const toastCleared = await page.waitForFunction(() =>
    document.getElementById('hud-toast').classList.contains('hidden'), null, { timeout: 25000 })
    .then(() => true).catch(() => false);
  check('denial toast is short-lived (clears promptly, no linger)', toastCleared);
  check('cursor readout names the cell state (no oracle)', await page.evaluate(() =>
    /Cursor [A-J]\d+ · (Stone wall|Timber floor|Channel|Headrace|Waterwheel|Spillway|Millstone|Gear|Empty gear mount|Sluice gate)/.test(document.getElementById('hud-cursor').textContent)),
    await page.evaluate(() => document.getElementById('hud-cursor').textContent));
  const deniedNowater = await page.evaluate(() => {
    window.__mill.act('engage', 5, 4); // millstone with no drive yet
    return { turn: window.__mill.info().turn, toast: document.getElementById('hud-toast').textContent, lastDenied: window.__mill.feel().lastDenied };
  });
  check('engaging an undriven stone is denied with a named reason',
    deniedNowater.turn === 1 && deniedNowater.lastDenied === 'nowater' && /no drive/i.test(deniedNowater.toast), JSON.stringify(deniedNowater));

  // Locked chips name their locks. DOM clicks (not pointer clicks):
  // the toast text is what is under test, and the pointer-click
  // stability wait is flaky under swiftshader load; pointer
  // mechanics are already covered by the cell-click test above.
  await page.evaluate(() => document.getElementById('chip-pressure').click());
  check('locked pressure chip names its lock', await page.evaluate(() =>
    /Pressure.*locked|M4/i.test(document.getElementById('hud-toast').textContent)),
    await page.evaluate(() => document.getElementById('hud-toast').textContent));
  await page.evaluate(() => document.getElementById('chip-orders').click());
  check('locked orders chip names its lock', await page.evaluate(() =>
    /Order schedule.*locked|M4/i.test(document.getElementById('hud-toast').textContent)),
    await page.evaluate(() => document.getElementById('hud-toast').textContent));

  // Autopilot clears millwork 1 at exactly par; save + unlock land.
  await page.evaluate(() => { window.__mill.autopilot(1); });
  await page.waitForFunction(() => window.__mill.state.phase === 'complete', null, { timeout: 240000 });
  const done = await page.evaluate(() => ({
    info: window.__mill.info(),
    title: document.getElementById('complete-title').textContent,
    score: document.getElementById('complete-score').textContent,
    parts: document.getElementById('complete-parts').textContent,
    detail: document.getElementById('complete-detail').textContent,
    rank: document.getElementById('complete-rank').textContent,
    best: window.__mill.save.best[1],
    unlocked: window.__mill.save.unlocked,
    stored: JSON.parse(localStorage.getItem('millwright-save-v1') || '{}'),
  }));
  check('autopilot clears millwork 1 at exactly par 6', done.info.run.phase === 'won' && done.info.turn === 6, JSON.stringify(done.info));
  check('complete screen shows score 1650 + parts + RANK S',
    /Score 1650/.test(done.score) && /Clear 1000/.test(done.parts) && /RANK S/.test(done.rank) && /First Light Filled/.test(done.title),
    JSON.stringify(done));
  check('best score saved + millwork 2 unlocked (persisted)',
    done.best && done.best.score === 1650 && done.unlocked === 2 && done.stored.best && done.stored.best[1].score === 1650,
    JSON.stringify({ best: done.best, unlocked: done.unlocked }));
  await shot(page, 'complete-1280x720.png');

  // Restart (R) + pause/resume. DOM click (not a pointer click): the
  // complete panel's entrance animation never settles under the
  // SwiftShader software renderer, so Playwright's stability wait on a
  // pointer click times out even though the button is visible/enabled
  // and its handler is trivial — same SwiftShader flakiness the chip
  // clicks below already work around. Pointer mechanics are covered by
  // the real cell-click test above.
  await page.evaluate(() => document.getElementById('btn-replay').click());
  await page.waitForFunction(() => window.__mill.state.phase === 'playing', null, { timeout: 5000 });
  await page.evaluate(() => window.__mill.act('wait'));
  await page.keyboard.press('r');
  check('R restarts the millwork (turn 0)', await page.evaluate(() => window.__mill.info().turn === 0));
  await page.keyboard.press('p');
  await page.waitForFunction(() => window.__mill.state.phase === 'pause', null, { timeout: 5000 });
  let pauseFocused = true;
  try {
    // 10s, not 3s: waitForFunction polls on rAF, and under
    // swiftshader a frame can take >3s, so a 3s timeout can expire
    // before a single poll (the focus itself is synchronous in
    // showScreen — this check flaked once in the concurrent run).
    await page.waitForFunction(() => document.activeElement && document.activeElement.id === 'btn-resume', null, { timeout: 10000 });
  } catch { pauseFocused = false; }
  check('pause focuses Resume', pauseFocused);
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => window.__mill.state.phase === 'playing', null, { timeout: 5000 });
  check('Enter resumes from pause', true);

  // Budget fail: open the drain, then waste every remaining turn.
  await page.evaluate(() => {
    window.__mill.startMillwork(1);
    window.__mill.act('sluice', 2, 3);
    for (let i = 0; i < 10; i++) { if (window.__mill.state.phase !== 'playing') break; window.__mill.act('wait'); }
  });
  await page.waitForFunction(() => window.__mill.state.phase === 'gameover', null, { timeout: 10000 });
  check('budget fail ends the run with a named summary', await page.evaluate(() =>
    /Budget Ran Out/.test(document.getElementById('gameover-title').textContent)
    && /turn budget ran out/.test(document.getElementById('gameover-detail').textContent)),
    await page.evaluate(() => document.getElementById('gameover-detail').textContent));
  await shot(page, 'gameover-1280x720.png');

  // Deep links.
  await page.goto(`http://127.0.0.1:${port}/?mill=2`, { waitUntil: 'domcontentloaded', timeout: 180000 });
  await page.waitForFunction(() => window.__mill, null, { timeout: 30000 });
  await page.waitForFunction(() => window.__mill.state.phase === 'playing' && window.__mill.state.millworkId === 2, null, { timeout: 15000 });
  check('?mill=2 jumps straight into millwork 2', true);
  await page.goto(`http://127.0.0.1:${port}/?unlock=1`, { waitUntil: 'domcontentloaded', timeout: 180000 });
  await page.waitForFunction(() => window.__mill, null, { timeout: 30000 });
  // DOM click, not a pointer click: same SwiftShader stability flakiness
  // as #btn-replay above (panel entrance animation never settles).
  await page.evaluate(() => document.getElementById('btn-millworks').click());
  await page.waitForFunction(() => !document.getElementById('millworks').classList.contains('hidden'), null, { timeout: 5000 });
  check('?unlock=1 unlocks all millwork cards', await page.evaluate(() => {
    const cards = [...document.querySelectorAll('#millwork-grid .level-card')];
    return cards.length === 12 && cards.every((c) => !c.disabled);
  }));
  await page.evaluate(() => document.getElementById('btn-millworks-back').click());

  // Accessibility toggles apply + persist across reload.
  await page.evaluate(() => {
    window.__mill.setShake(0.25);
    window.__mill.setFlash(false);
    window.__mill.setMusic(false);
    window.__mill.setTextSize('large');
    window.__mill.setContrast(true);
  });
  check('a11y toggles apply (shake/flash/music/text/contrast)', await page.evaluate(() => {
    const f = window.__mill.feel();
    return Math.abs(f.shakeSetting - 0.25) < 0.01 && f.flashEnabled === false
      && window.__mill.audio().musicOn === false
      && document.body.classList.contains('text-large') && document.body.classList.contains('high-contrast');
  }));
  await page.reload({ waitUntil: 'domcontentloaded', timeout: 180000 });
  await page.waitForFunction(() => window.__mill, null, { timeout: 30000 });
  check('a11y toggles persist across reload (save v1)', await page.evaluate(() => {
    const s = window.__mill.save.settings;
    return s.shake === 25 && s.flash === false && s.music === false && s.textSize === 'large' && s.contrast === true;
  }), await page.evaluate(() => JSON.stringify(window.__mill.save.settings)));
  await page.evaluate(() => {
    window.__mill.setShake(1); window.__mill.setFlash(true); window.__mill.setMusic(true);
    window.__mill.setTextSize('normal'); window.__mill.setContrast(false);
  });

  // Portrait: HUD fits, no horizontal overflow.
  await page.setViewportSize({ width: 1080, height: 2340 });
  await page.evaluate(() => window.__mill.startMillwork(3));
  await page.waitForTimeout(1200);
  check('portrait layout fits (no horizontal overflow, HUD visible)', await page.evaluate(() =>
    document.documentElement.scrollWidth <= window.innerWidth + 1
    && !document.getElementById('hud').classList.contains('hidden')
    && window.__mill.info().layout.portrait === true));
  check('millwork 3 shows 6 flour pips (three orders of 2)', await page.evaluate(() =>
    document.querySelectorAll('#hud-orders-pips .flour-pip').length === 6));
  await shot(page, 'portrait-1080x2340.png');

  check('zero console errors and zero page errors', errors.length === 0, errors.slice(0, 5).join(' | '));
} finally {
  if (browser) await browser.close().catch(() => {});
  server.close();
}

console.log(`\nrender-check: ${passed} passed, ${failed} failed (screenshots in ${SHOTS_DIR})`);
process.exit(failed ? 1 : 0);
