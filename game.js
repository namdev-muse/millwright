// Millwright v0.2.0 — Three.js presentation layer.
// Pure sim lives in physics.js (no DOM, no Three.js). This file owns
// rendering, input, audio, game feel and the screen stack.
//
// Every input is a discrete tap (click a cell / keyboard cursor +
// confirm), never a hold, so tap-only playtest tooling can genuinely
// play it (Tide/Cycle lessons). Water levels, gear mesh and the
// pressure gauge show where things ARE (state), never where to act:
// NO suggested gear, no flow preview, no next-step oracle of any
// kind — feedback shows where things are (water in the channels,
// meshed gears turning, pond rising), never where they should go
// (Orbit lesson).
import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import {
  VERSION, SAVE_KEY, MILLWORKS, millworkById,
  createRun, startRun, act as simAct, solve, rankFor, legalActions,
  flowState, poweredGears, millDriven,
  POND_CAP, FLOOD_LOSS, STALL_LOSS, MAX_SUPPLY,
  defaultSave, parseSave, serializeSave, recordBest, isMillworkUnlocked,
  FEEDBACK, clamp, mulberry32,
} from './physics.js';

const $ = (id) => document.getElementById(id);

// ------------------------------------------------------------------ save
let save;
try {
  save = parseSave(localStorage.getItem(SAVE_KEY) || '');
} catch {
  save = defaultSave();
}
function persistSave() {
  try { localStorage.setItem(SAVE_KEY, serializeSave(save)); } catch { /* private mode */ }
}
const settings = save.settings;

const params = new URLSearchParams(location.search);
const urlMillwork = Number(params.get('mill') || 0);
const urlUnlock = params.get('unlock') === '1';
if (urlUnlock) {
  save.unlocked = MILLWORKS.length;
  persistSave();
}

// ------------------------------------------------------------------ state
const state = {
  phase: 'menu', // 'menu' | 'playing' | 'pause' | 'complete' | 'gameover'
  screenStack: ['menu'],
  millworkId: 1,
  run: null, // active sim run (real or demo)
  demo: true,
  demoMillwork: 1,
  demoNextAt: 0, // real-time scheduling (frame dt is clamped, so
  // game-time timers crawl under swiftshader — Tide lesson)
  demoPath: [],
  demoIndex: 0,
  runTime: 0,
  hitStopUntil: 0,
  trauma: 0,
  flashT: 0,
  lastDenied: null,
  tool: 'gear',
  autopilot: false,
  autoNextAt: 0, // real-time scheduling (see demoNextAt)
  autoIndex: 0,
  autoPath: [],
  cursor: { x: 0, y: 0 },
  toastUntil: 0,
  ordersFilled: 0, // mills completed so far (music lifts with it)
  wheelAngle: 0, // waterwheel spin
  waterPhase: 0, // channel shimmer phase
};
const fxCounts = {
  rotate: 0, place: 0, take: 0, sluice: 0, engage: 0, wait: 0,
  grind: 0, denied: 0, flood: 0, stall: 0, late: 0, order: 0,
  clear: 0, fail: 0, restart: 0,
  sluiceOpen: 0, sluiceShut: 0, disengage: 0,
};
let denialMarker = null; // amber X flashed at a denied cell
let denialMarkerT = 0;
let cursorBeam = null; // vertical beam so the cursor reads above the millhouse
let prevScore = 0;
const DENIED_TEXT = {
  offboard: 'Off the millworks — that way is open meadow.',
  badcell: 'Not a cell.',
  badtool: 'Unknown tool.',
  none: 'This millwork is decided.',
  nogear: 'No gear there to turn.',
  clash: 'That gear drives a stone with an unfilled order — turning it would break the drive.',
  occupied: 'That mount already holds a gear.',
  empty: 'No spare gear to place — the rack is empty.',
  nosluice: 'No sluice gate there.',
  flooded: 'The pit is nearly flooded — opening that gate would drown the works.',
  nomill: 'No millstone there to engage.',
  done: 'That order is already filled.',
  nowater: 'The wheel stands still — no water reaches her, so the stone has no drive.',
  nopower: 'That stone has no drive — no powered gear reaches her. Mesh the train to her first.',
  nofacing: 'A gear stands beside her, but none faces the stone — turn one to face her.',
};
const DENIED_TOOL_TEXT = {
  gear: {
    occupied: 'That mount already holds a gear.',
    empty: 'No spare gear to place — the rack is empty.',
  },
};
function deniedText(tool, reason) {
  return (DENIED_TOOL_TEXT[tool] && DENIED_TOOL_TEXT[tool][reason])
    || DENIED_TEXT[reason]
    || 'That action is blocked.';
}

// ------------------------------------------------------------------ audio
let audioCtx = null;
let masterGain = null;
let musicOn = settings.music !== false;
let musicTimer = null;
let musicBeat = 0;
let musicPlaying = false;
function ensureAudio() {
  if (audioCtx) {
    if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
    return true;
  }
  try {
    audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    masterGain = audioCtx.createGain();
    masterGain.gain.value = settings.muted ? 0 : (settings.volume ?? 0.8);
    masterGain.connect(audioCtx.destination);
    return true;
  } catch {
    return false;
  }
}
function tone(freq, dur, type = 'sine', vol = 0.2, slideTo = null, delay = 0) {
  if (!audioCtx || settings.sfx === false) return;
  const t0 = audioCtx.currentTime + delay;
  const osc = audioCtx.createOscillator();
  const g = audioCtx.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, t0);
  if (slideTo) osc.frequency.exponentialRampToValueAtTime(Math.max(20, slideTo), t0 + dur);
  g.gain.setValueAtTime(0, t0);
  g.gain.linearRampToValueAtTime(vol, t0 + 0.012);
  g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
  osc.connect(g); g.connect(masterGain);
  osc.start(t0); osc.stop(t0 + dur + 0.05);
}
function noiseBurst(dur, vol, freq, delay = 0) {
  if (!audioCtx || settings.sfx === false) return;
  const t0 = audioCtx.currentTime + delay;
  const len = Math.max(1, Math.floor(audioCtx.sampleRate * dur));
  const buf = audioCtx.createBuffer(1, len, audioCtx.sampleRate);
  const data = buf.getChannelData(0);
  for (let i = 0; i < len; i++) data[i] = (Math.random() * 2 - 1) * (1 - i / len);
  const src = audioCtx.createBufferSource();
  src.buffer = buf;
  const filter = audioCtx.createBiquadFilter();
  filter.type = 'bandpass'; filter.frequency.value = freq; filter.Q.value = 0.9;
  const g = audioCtx.createGain();
  g.gain.setValueAtTime(vol, t0);
  g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
  src.connect(filter); filter.connect(g); g.connect(masterGain);
  src.start(t0);
}
const SFX = {
  rotate() { tone(220, 0.1, 'triangle', 0.14, 180); noiseBurst(0.08, 0.1, 500); tone(330, 0.08, 'square', 0.05, 290, 0.05); },
  place() { tone(180, 0.12, 'triangle', 0.16, 140); noiseBurst(0.1, 0.14, 400); tone(440, 0.1, 'sine', 0.08, null, 0.06); },
  take() { tone(330, 0.1, 'triangle', 0.14, 260); noiseBurst(0.08, 0.1, 600); },
  sluice() { noiseBurst(0.3, 0.16, 300); tone(90, 0.3, 'sawtooth', 0.1, 60); noiseBurst(0.2, 0.1, 900, 0.1); },
  engage() { tone(392, 0.16, 'triangle', 0.14, 330); noiseBurst(0.1, 0.1, 700, 0.03); tone(523, 0.12, 'sine', 0.08, null, 0.08); },
  disengage() { tone(330, 0.12, 'triangle', 0.1, 262); },
  wait() { noiseBurst(0.18, 0.07, 1200); tone(262, 0.14, 'sine', 0.05, 220); },
  grind() { noiseBurst(0.25, 0.14, 500); tone(140, 0.22, 'sawtooth', 0.07, 110); noiseBurst(0.2, 0.08, 1800, 0.05); },
  order() { tone(659, 0.18, 'sine', 0.12); tone(880, 0.24, 'sine', 0.10, null, 0.09); tone(1318, 0.2, 'sine', 0.05, null, 0.16); },
  denied() { tone(120, 0.14, 'square', 0.16, 85); noiseBurst(0.1, 0.12, 350); },
  'denied-nogear'() { noiseBurst(0.14, 0.12, 400); tone(98, 0.14, 'square', 0.1, 75); },
  'denied-clash'() { tone(180, 0.16, 'square', 0.14, 120); noiseBurst(0.12, 0.1, 500); },
  'denied-occupied'() { noiseBurst(0.14, 0.12, 300); tone(110, 0.14, 'square', 0.1, 85); },
  'denied-empty'() { tone(147, 0.16, 'square', 0.12, 110); },
  'denied-nosluice'() { noiseBurst(0.2, 0.08, 1400); },
  'denied-flooded'() { noiseBurst(0.3, 0.16, 600); tone(110, 0.2, 'sawtooth', 0.12, 70); },
  'denied-nowater'() { tone(220, 0.14, 'triangle', 0.1, 185); noiseBurst(0.1, 0.08, 500, 0.05); },
  'denied-nopower'() { tone(196, 0.14, 'triangle', 0.1, 165); noiseBurst(0.1, 0.08, 450, 0.05); },
  'denied-nofacing'() { tone(247, 0.14, 'triangle', 0.1, 208); noiseBurst(0.1, 0.08, 550, 0.05); },
  'denied-done'() { tone(392, 0.14, 'sine', 0.1, 330); },
  flood() { noiseBurst(0.5, 0.2, 800); tone(98, 0.5, 'sawtooth', 0.12, 55); noiseBurst(0.4, 0.14, 300, 0.15); },
  stall() { tone(160, 0.4, 'sawtooth', 0.14, 70); noiseBurst(0.3, 0.12, 400); },
  late() { tone(220, 0.5, 'triangle', 0.14, 110); tone(165, 0.6, 'triangle', 0.12, 82, 0.12); },
  clear() { [523, 659, 784, 1046, 1318].forEach((f, i) => tone(f, 0.45, 'sine', 0.16, null, i * 0.09)); tone(392, 0.8, 'triangle', 0.12, null, 0.05); },
  fail() { tone(220, 0.6, 'sawtooth', 0.14, 60); noiseBurst(0.5, 0.1, 400); },
  restart() { noiseBurst(0.2, 0.1, 1400); tone(330, 0.14, 'sine', 0.08, 440); },
  lowturns() { tone(440, 0.08, 'sine', 0.1); tone(440, 0.08, 'sine', 0.08, null, 0.12); },
  ui() { tone(520, 0.07, 'sine', 0.08); },
};
function playSfx(name) {
  if (!ensureAudio()) return;
  try { (SFX[name] || SFX.ui)(); } catch { /* audio is best-effort */ }
}
// Generative dawn music: slow plucks + pads; density and
// brightness lift as orders are filled (world-visible progression
// has an audible twin).
const MUSIC_SCALE = [196, 220, 261.6, 293.7, 329.6, 392, 440];
function ordersFrac() {
  if (!state.run || state.demo) return 0;
  const total = state.run.board.mills.length;
  return total ? state.ordersFilled / total : 0;
}
function musicTick() {
  if (!audioCtx || !musicOn) return;
  const frac = ordersFrac();
  const voices = 1 + Math.min(2, Math.floor(frac * 3));
  const beat = musicBeat++;
  const root = MUSIC_SCALE[(beat >> 2) % 4];
  tone(root / 2, 1.6, 'triangle', 0.05);
  if (voices >= 2 && beat % 2 === 0) tone(root * 1.5, 0.8, 'sine', 0.045);
  if (voices >= 3) tone(MUSIC_SCALE[(beat * 3 + 2) % MUSIC_SCALE.length] * 2, 0.35, 'sine', 0.05);
  if (frac >= 0.99 && beat % 2 === 1) {
    tone(MUSIC_SCALE[(beat + 4) % MUSIC_SCALE.length] * 3, 0.25, 'sine', 0.04);
  }
  // The wheel keeps time: a soft wooden knock on the beat while
  // it turns.
  if (state.run && !state.demo && state.run.wheelPowered && beat % 4 === 0) {
    noiseBurst(0.06, 0.05, 300);
  }
}
function startMusic() {
  if (!ensureAudio() || !musicOn) return;
  if (musicPlaying) return;
  musicPlaying = true;
  musicTimer = setInterval(musicTick, 420);
}
function stopMusic() {
  musicPlaying = false;
  if (musicTimer) { clearInterval(musicTimer); musicTimer = null; }
}
function audioInfo() {
  return {
    frac: ordersFrac(), voices: 1 + Math.min(2, Math.floor(ordersFrac() * 3)),
    playing: musicPlaying, musicOn,
  };
}

// ------------------------------------------------------------------ three
let renderer = null;
let composer = null; // selective bloom chain (lanterns/windows only)
let scene = null;
let camera = null;
let boardGroup = null;
let cellViews = []; // per-cell { group, kind, water, gear, pin, gate, stone, sacks, lamp }
let cursorRing = null;
let hoverRing = null;
let wheelView = null; // { group, wheel } the big waterwheel
let pondPool = null; // wheel-pit pool whose level shows pond + flood
let millhouseLamp = null; // { group, lamp, lampLight } dawn lamp
let flourPool = null; // pooled cream puffs
let splashPool = null; // pooled teal splashes
let camBase = new THREE.Vector3(0, 10, 12);
let camTarget = new THREE.Vector3(0, 0, 0);
let fpsSamples = [];
let webglOk = false;
let hoverCell = null;
const CELL = 1.6;

function canvasTexture(size, draw) {
  const c = document.createElement('canvas');
  c.width = size; c.height = size;
  const g = c.getContext('2d');
  draw(g, size);
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  return tex;
}
function plankTexture(base, fleck, seed) {
  return canvasTexture(256, (g, s) => {
    const rng = mulberry32(seed);
    g.fillStyle = base; g.fillRect(0, 0, s, s);
    for (let p = 0; p < 4; p++) {
      const y0 = p * 64;
      g.fillStyle = `rgba(0,0,0,${0.08 + rng() * 0.1})`;
      g.fillRect(0, y0, s, 3);
      for (let i = 0; i < 40; i++) {
        g.fillStyle = `rgba(${fleck},${0.05 + rng() * 0.12})`;
        const x = rng() * s, y = y0 + 4 + rng() * 56, w = 12 + rng() * 40;
        g.fillRect(x, y, w, 1.5);
      }
    }
    for (let i = 0; i < 12; i++) {
      g.fillStyle = 'rgba(0,0,0,0.18)';
      g.beginPath(); g.arc(rng() * s, rng() * s, 2 + rng() * 3, 0, Math.PI * 2); g.fill();
    }
  });
}
function stoneTexture(base, fleck, seed) {
  return canvasTexture(256, (g, s) => {
    const rng = mulberry32(seed);
    g.fillStyle = base; g.fillRect(0, 0, s, s);
    for (let i = 0; i < 900; i++) {
      g.fillStyle = `rgba(${fleck},${0.06 + rng() * 0.14})`;
      const x = rng() * s, y = rng() * s, r = 1 + rng() * 3;
      g.beginPath(); g.arc(x, y, r, 0, Math.PI * 2); g.fill();
    }
    g.strokeStyle = 'rgba(0,0,0,0.25)'; g.lineWidth = 3;
    for (let r = 0; r < 4; r++) {
      g.beginPath(); g.moveTo(0, r * 64); g.lineTo(s, r * 64); g.stroke();
      const off = (r % 2) * 42;
      for (let c = 0; c < 4; c++) {
        g.beginPath(); g.moveTo(off + c * 64, r * 64); g.lineTo(off + c * 64, (r + 1) * 64); g.stroke();
      }
    }
  });
}
function waterTexture(seed) {
  return canvasTexture(128, (g, s) => {
    const rng = mulberry32(seed);
    g.fillStyle = '#2a6a5a'; g.fillRect(0, 0, s, s);
    for (let i = 0; i < 60; i++) {
      g.strokeStyle = `rgba(111,196,168,${0.15 + rng() * 0.3})`;
      g.lineWidth = 1 + rng() * 2;
      g.beginPath();
      const x = rng() * s, y = rng() * s;
      g.moveTo(x, y);
      g.bezierCurveTo(x + 20, y - 6, x + 40, y + 6, x + 60, y);
      g.stroke();
    }
  });
}
function cellToWorld(board, x, y) {
  return {
    x: (x - (board.cols - 1) / 2) * CELL,
    z: (y - (board.rows - 1) / 2) * CELL,
  };
}
function worldToCell(board, wx, wz) {
  const x = Math.round(wx / CELL + (board.cols - 1) / 2);
  const y = Math.round(wz / CELL + (board.rows - 1) / 2);
  return { x, y };
}

function initThree() {
  const container = $('game-container');
  renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.0;
  container.appendChild(renderer.domElement);

  scene = new THREE.Scene();
  scene.fog = new THREE.Fog(0xcbb894, 30, 70);
  camera = new THREE.PerspectiveCamera(50, window.innerWidth / window.innerHeight, 0.1, 200);

  try {
    const pmrem = new THREE.PMREMGenerator(renderer);
    scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  } catch { /* IBL is a nicety, not a gate */ }

  // Dawn sky dome: amber horizon rising to pale blue.
  const skyCanvas = document.createElement('canvas');
  skyCanvas.width = 4; skyCanvas.height = 256;
  const sctx = skyCanvas.getContext('2d');
  const skyGrad = sctx.createLinearGradient(0, 0, 0, 256);
  skyGrad.addColorStop(0, '#7fa8c8');
  skyGrad.addColorStop(0.45, '#d8c9a8');
  skyGrad.addColorStop(0.62, '#f5c878');
  skyGrad.addColorStop(0.75, '#e8a860');
  skyGrad.addColorStop(1, '#8a6a4a');
  sctx.fillStyle = skyGrad; sctx.fillRect(0, 0, 4, 256);
  const skyTex = new THREE.CanvasTexture(skyCanvas);
  const skyDome = new THREE.Mesh(
    new THREE.SphereGeometry(70, 24, 16),
    new THREE.MeshBasicMaterial({ map: skyTex, side: THREE.BackSide, fog: false }),
  );
  scene.add(skyDome);

  // Dawn sun disc (blooms).
  const sunDisc = new THREE.Mesh(
    new THREE.CircleGeometry(4.5, 32),
    new THREE.MeshBasicMaterial({ color: 0xffe9b0, fog: false }),
  );
  sunDisc.position.set(-26, 12, -48);
  sunDisc.lookAt(0, 8, 0);
  scene.add(sunDisc);

  composer = new EffectComposer(renderer);
  composer.addPass(new RenderPass(scene, camera));
  const bloom = new UnrealBloomPass(
    new THREE.Vector2(window.innerWidth, window.innerHeight), 0.55, 0.4, 0.85,
  );
  composer.addPass(bloom);
  composer.addPass(new OutputPass());

  const hemi = new THREE.HemisphereLight(0xc8d8e8, 0x4a3826, 0.55);
  scene.add(hemi);
  const dawn = new THREE.DirectionalLight(0xffc490, 1.5);
  dawn.position.set(-14, 18, 8);
  dawn.castShadow = true;
  dawn.shadow.mapSize.set(2048, 2048);
  dawn.shadow.camera.left = -16; dawn.shadow.camera.right = 16;
  dawn.shadow.camera.top = 16; dawn.shadow.camera.bottom = -16;
  dawn.shadow.camera.far = 60;
  dawn.shadow.bias = -0.0005;
  scene.add(dawn);
  const cool = new THREE.DirectionalLight(0x6a90a8, 0.3);
  cool.position.set(12, 10, -10);
  scene.add(cool);

  // Backdrop: river valley — river plane, dawn-lit hills, the
  // millhouse behind the works, drifting mist.
  const backdrop = new THREE.Group();
  const rng = mulberry32(42);
  // Meadow ground under everything — the works stand on a river
  // bank, not on void (the area below the board was empty beige).
  const meadow = new THREE.Mesh(
    new THREE.CircleGeometry(60, 48),
    new THREE.MeshStandardMaterial({ color: 0x6a7a4a, roughness: 1 }),
  );
  meadow.rotation.x = -Math.PI / 2;
  meadow.position.y = -0.45;
  meadow.receiveShadow = true;
  backdrop.add(meadow);
  const riverTex = waterTexture(7);
  riverTex.repeat.set(6, 2);
  const river = new THREE.Mesh(
    new THREE.PlaneGeometry(90, 18),
    new THREE.MeshStandardMaterial({ map: riverTex, color: 0x9fd8c0, roughness: 0.25, metalness: 0.1 }),
  );
  river.rotation.x = -Math.PI / 2;
  river.position.set(0, -0.35, -16);
  river.receiveShadow = true;
  backdrop.add(river);
  const hillMat = new THREE.MeshStandardMaterial({ color: 0x5a7a52, roughness: 1 });
  for (let i = 0; i < 9; i++) {
    const h = 4 + rng() * 7;
    const hill = new THREE.Mesh(new THREE.ConeGeometry(5 + rng() * 6, h, 5), hillMat);
    const ang = (i / 9) * Math.PI * 2 + rng() * 0.4;
    const dist = 26 + rng() * 14;
    hill.position.set(Math.cos(ang) * dist, h / 2 - 0.5, Math.sin(ang) * dist - 6);
    backdrop.add(hill);
  }
  const farHillMat = new THREE.MeshStandardMaterial({ color: 0x7a9a72, roughness: 1 });
  for (let i = 0; i < 7; i++) {
    const h = 9 + rng() * 9;
    const hill = new THREE.Mesh(new THREE.ConeGeometry(9 + rng() * 8, h, 5), farHillMat);
    const ang = (i / 7) * Math.PI * 2 + rng() * 0.5 + 0.3;
    const dist = 42 + rng() * 12;
    hill.position.set(Math.cos(ang) * dist, h / 2 - 0.5, Math.sin(ang) * dist - 8);
    backdrop.add(hill);
  }
  // The millhouse: timber gable behind the works, lit windows
  // (bloom) and a lamp by the door.
  const millhouse = new THREE.Group();
  const timberMat = new THREE.MeshStandardMaterial({ color: 0x6b4a2f, roughness: 0.9 });
  const wallMat = new THREE.MeshStandardMaterial({ color: 0xd8c9a8, roughness: 0.95 });
  const body = new THREE.Mesh(new THREE.BoxGeometry(7, 3.4, 4.5), wallMat);
  body.position.y = 1.7; body.castShadow = true; body.receiveShadow = true;
  millhouse.add(body);
  const roof = new THREE.Mesh(
    new THREE.ConeGeometry(5.2, 2.2, 4),
    new THREE.MeshStandardMaterial({ color: 0x4a2f1d, roughness: 1 }),
  );
  roof.position.y = 4.5; roof.rotation.y = Math.PI / 4; roof.castShadow = true;
  millhouse.add(roof);
  for (let i = 0; i < 3; i++) {
    const win = new THREE.Mesh(
      new THREE.PlaneGeometry(0.7, 0.9),
      new THREE.MeshStandardMaterial({ color: 0x2a1a08, emissive: 0xffc878, emissiveIntensity: 2.2 }),
    );
    win.position.set(-2 + i * 2, 1.9, 2.26);
    millhouse.add(win);
  }
  const lampPost = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.08, 2.2, 8), timberMat);
  lampPost.position.set(4.2, 1.1, 2.6);
  millhouse.add(lampPost);
  const lamp = new THREE.Mesh(
    new THREE.SphereGeometry(0.22, 12, 10),
    new THREE.MeshStandardMaterial({ color: 0x2a1a08, emissive: 0xffc878, emissiveIntensity: 3 }),
  );
  lamp.position.set(4.2, 2.3, 2.6);
  millhouse.add(lamp);
  const lampLight = new THREE.PointLight(0xffc878, 6, 9, 1.6);
  lampLight.position.set(4.2, 2.3, 2.6);
  millhouse.add(lampLight);
  millhouse.position.set(-9, -0.45, -12);
  millhouse.rotation.y = 0.35;
  backdrop.add(millhouse);
  millhouseLamp = { group: millhouse, lamp, lampLight };
  // Mist: soft sprites drifting over the river.
  const mistTex = canvasTexture(128, (g, s) => {
    const grad = g.createRadialGradient(64, 64, 4, 64, 64, 62);
    grad.addColorStop(0, 'rgba(240,235,220,0.5)');
    grad.addColorStop(1, 'rgba(240,235,220,0)');
    g.fillStyle = grad; g.fillRect(0, 0, s, s);
  });
  for (let i = 0; i < 10; i++) {
    const spr = new THREE.Sprite(new THREE.SpriteMaterial({ map: mistTex, transparent: true, opacity: 0.35, depthWrite: false }));
    spr.scale.set(10 + rng() * 8, 3 + rng() * 2, 1);
    spr.position.set(-24 + rng() * 48, 0.6 + rng() * 1.2, -14 + rng() * 6);
    backdrop.add(spr);
  }
  scene.add(backdrop);

  // Particle pools (shared textures, hidden until spawned).
  const puffTex = canvasTexture(64, (g, s) => {
    const grad = g.createRadialGradient(32, 32, 2, 32, 32, 30);
    grad.addColorStop(0, 'rgba(255,255,255,0.9)');
    grad.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = grad; g.fillRect(0, 0, s, s);
  });
  function makePool(n, color) {
    const pool = [];
    for (let i = 0; i < n; i++) {
      const spr = new THREE.Sprite(new THREE.SpriteMaterial({
        map: puffTex, color, transparent: true, opacity: 0, depthWrite: false,
      }));
      spr.visible = false;
      spr.userData = { life: 0, max: 1, vel: new THREE.Vector3(), grow: 1 };
      scene.add(spr);
      pool.push(spr);
    }
    return pool;
  }
  flourPool = makePool(80, 0xf2e8d5);
  splashPool = makePool(80, 0x6fc4a8);

  // Cursor ring + hover ring + vertical beam.
  cursorRing = new THREE.Mesh(
    new THREE.RingGeometry(0.72, 0.92, 32),
    new THREE.MeshBasicMaterial({ color: 0xe8c878, transparent: true, opacity: 0.95, side: THREE.DoubleSide }),
  );
  cursorRing.rotation.x = -Math.PI / 2;
  cursorRing.position.y = 0.06;
  cursorRing.visible = false;
  scene.add(cursorRing);
  hoverRing = new THREE.Mesh(
    new THREE.RingGeometry(0.72, 0.86, 32),
    new THREE.MeshBasicMaterial({ color: 0x6fc4a8, transparent: true, opacity: 0.7, side: THREE.DoubleSide }),
  );
  hoverRing.rotation.x = -Math.PI / 2;
  hoverRing.position.y = 0.06;
  hoverRing.visible = false;
  scene.add(hoverRing);
  cursorBeam = new THREE.Mesh(
    new THREE.CylinderGeometry(0.06, 0.06, 1.6, 8, 1, true),
    new THREE.MeshBasicMaterial({ color: 0xe8c878, transparent: true, opacity: 0.35, side: THREE.DoubleSide, depthWrite: false }),
  );
  cursorBeam.position.y = 0.8;
  cursorBeam.visible = false;
  scene.add(cursorBeam);
  // Denial marker: amber X flashed at a refused cell.
  denialMarker = new THREE.Group();
  const xMat = new THREE.MeshBasicMaterial({ color: 0xe8a33a, transparent: true, opacity: 0.95 });
  for (const rot of [Math.PI / 4, -Math.PI / 4]) {
    const bar = new THREE.Mesh(new THREE.BoxGeometry(1.1, 0.16, 0.16), xMat);
    bar.rotation.z = rot;
    denialMarker.add(bar);
  }
  denialMarker.position.y = 0.5;
  denialMarker.visible = false;
  scene.add(denialMarker);

  boardGroup = new THREE.Group();
  scene.add(boardGroup);

  window.addEventListener('resize', () => {
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(window.innerWidth, window.innerHeight);
    composer.setSize(window.innerWidth, window.innerHeight);
  });
  webglOk = true;
}

// Reachable water cells (visual twin of physics.flowState's BFS —
// the sim's answer is authoritative; this only decides which
// channel water renders bright). Spillway is a sink: seen, never
// expanded from.
function reachableCells(board, sluiceOpen) {
  const seen = new Set();
  const queue = [];
  const push = (x, y) => {
    if (x < 0 || y < 0 || x >= board.cols || y >= board.rows) return;
    const i = y * board.cols + x;
    if (seen.has(i)) return;
    const t = board.terrain[i];
    if (t === 'channel') { seen.add(i); queue.push(i); return; }
    if (t === 'spillway') { seen.add(i); return; }
    if (t === 'sluice') {
      const s = board.sluices.findIndex((sl) => sl.x === x && sl.y === y);
      if (s >= 0 && sluiceOpen[s]) { seen.add(i); queue.push(i); }
    }
  };
  const D = [[0, -1], [1, 0], [0, 1], [-1, 0]];
  for (const [dx, dy] of D) push(board.headrace.x + dx, board.headrace.y + dy);
  for (let q = 0; q < queue.length; q++) {
    const i = queue[q];
    const x = i % board.cols, y = Math.floor(i / board.cols);
    for (const [dx, dy] of D) push(x + dx, y + dy);
  }
  return seen;
}

let plankMat = null;
let stoneMat = null;
let brassMat = null;
let brassDarkMat = null;
let timberMat = null;
let riverMat = null;
let flourMat = null;
let waterTex = null;
function buildMillworkView(board) {
  if (!boardGroup) return;
  while (boardGroup.children.length) {
    const c = boardGroup.children.pop();
    c.traverse((o) => { if (o.geometry) o.geometry.dispose(); });
  }
  cellViews = [];
  wheelView = null;
  pondPool = null;
  if (!plankMat) {
    plankMat = new THREE.MeshStandardMaterial({ map: plankTexture('#7a5a38', '50,32,16', 11), roughness: 0.85 });
    stoneMat = new THREE.MeshStandardMaterial({ map: stoneTexture('#6a6458', '32,30,26', 23), roughness: 0.95 });
    brassMat = new THREE.MeshStandardMaterial({ color: 0xc9a24a, metalness: 0.85, roughness: 0.35 });
    brassDarkMat = new THREE.MeshStandardMaterial({ color: 0x8a6a2a, metalness: 0.7, roughness: 0.5 });
    timberMat = new THREE.MeshStandardMaterial({ color: 0x6b4a2f, roughness: 0.9 });
    flourMat = new THREE.MeshStandardMaterial({ color: 0xefe6cf, roughness: 1 });
    waterTex = waterTexture(5);
    riverMat = new THREE.MeshStandardMaterial({
      map: waterTex, color: 0x8fd8c0, roughness: 0.2, metalness: 0.1,
      transparent: true, opacity: 0.9,
    });
  }
  const slab = new THREE.Mesh(
    new THREE.BoxGeometry(board.cols * CELL + 1.2, 0.5, board.rows * CELL + 1.2),
    new THREE.MeshStandardMaterial({ color: 0x3a2a1a, roughness: 1 }),
  );
  slab.position.y = -0.35;
  slab.receiveShadow = true;
  boardGroup.add(slab);

  const gearGeo = new THREE.CylinderGeometry(0.62, 0.62, 0.16, 24);
  const toothGeo = new THREE.BoxGeometry(0.14, 0.14, 0.18);
  const pinGeo = new THREE.BoxGeometry(1.15, 0.1, 0.3);
  const hubGeo = new THREE.CylinderGeometry(0.14, 0.14, 0.24, 12);
  const ringGeo = new THREE.TorusGeometry(0.6, 0.07, 10, 28);
  const gateGeo = new THREE.BoxGeometry(1.3, 1.0, 0.12);
  const postGeo = new THREE.BoxGeometry(0.16, 1.3, 0.16);
  const stoneGeo = new THREE.CylinderGeometry(0.62, 0.68, 0.22, 24);
  const hopperGeo = new THREE.ConeGeometry(0.42, 0.5, 4);
  const sackGeo = new THREE.BoxGeometry(0.34, 0.26, 0.34);

  for (let y = 0; y < board.rows; y++) {
    for (let x = 0; x < board.cols; x++) {
      const i = y * board.cols + x;
      const t = board.terrain[i];
      const w = cellToWorld(board, x, y);
      const view = { group: new THREE.Group(), kind: t, water: null, gear: null, pin: null, gate: null, stone: null, sacks: [], lamp: null };
      view.group.position.set(w.x, 0, w.z);
      boardGroup.add(view.group);
      cellViews[i] = view;
      if (t === 'wall') {
        const block = new THREE.Mesh(new THREE.BoxGeometry(CELL, 1.2, CELL), stoneMat);
        block.position.y = 0.6;
        block.castShadow = true; block.receiveShadow = true;
        view.group.add(block);
        const cap = new THREE.Mesh(new THREE.BoxGeometry(CELL + 0.06, 0.14, CELL + 0.06),
          new THREE.MeshStandardMaterial({ color: 0x5a5248, roughness: 1 }));
        cap.position.y = 1.26;
        cap.castShadow = true;
        view.group.add(cap);
      } else if (t === 'floor' || t === 'slot' || t === 'gear' || t === 'mill') {
        const plank = new THREE.Mesh(new THREE.BoxGeometry(CELL, 0.18, CELL), plankMat);
        plank.position.y = -0.02;
        plank.receiveShadow = true;
        view.group.add(plank);
      } else if (t === 'channel' || t === 'headrace' || t === 'sluice') {
        const bed = new THREE.Mesh(new THREE.BoxGeometry(CELL, 0.3, CELL),
          new THREE.MeshStandardMaterial({ color: 0x2a3a34, roughness: 1 }));
        bed.position.y = -0.12;
        view.group.add(bed);
        const water = new THREE.Mesh(new THREE.PlaneGeometry(CELL - 0.12, CELL - 0.12), riverMat.clone());
        water.rotation.x = -Math.PI / 2;
        water.position.y = 0.1;
        view.group.add(water);
        view.water = water;
        if (t === 'headrace') {
          const rim = new THREE.Mesh(new THREE.BoxGeometry(CELL, 0.3, 0.24), stoneMat);
          rim.position.set(0, 0.15, -CELL / 2 + 0.12);
          rim.castShadow = true;
          view.group.add(rim);
        }
      } else if (t === 'spillway') {
        const pit = new THREE.Mesh(new THREE.BoxGeometry(CELL, 0.3, CELL),
          new THREE.MeshStandardMaterial({ color: 0x1a241f, roughness: 1 }));
        pit.position.y = -0.12;
        view.group.add(pit);
        for (let b = -1; b <= 1; b++) {
          const bar = new THREE.Mesh(new THREE.BoxGeometry(0.12, 0.08, CELL - 0.2), brassDarkMat);
          bar.position.set(b * 0.45, 0.06, 0);
          view.group.add(bar);
        }
      }
      if (t === 'wheel') {
        const pit = new THREE.Mesh(new THREE.BoxGeometry(CELL, 0.3, CELL),
          new THREE.MeshStandardMaterial({ color: 0x2a3a34, roughness: 1 }));
        pit.position.y = -0.12;
        view.group.add(pit);
        const water = new THREE.Mesh(new THREE.PlaneGeometry(CELL - 0.12, CELL - 0.12), riverMat.clone());
        water.rotation.x = -Math.PI / 2;
        water.position.y = 0.08;
        view.group.add(water);
        view.water = water;
        // The big waterwheel: vertical disc facing the camera,
        // rim + spokes + paddles, spins around Z when powered.
        const wheel = new THREE.Group();
        const rim = new THREE.Mesh(new THREE.TorusGeometry(0.72, 0.09, 10, 28), timberMat);
        rim.castShadow = true;
        wheel.add(rim);
        const rim2 = new THREE.Mesh(new THREE.TorusGeometry(0.5, 0.06, 8, 24), brassDarkMat);
        wheel.add(rim2);
        for (let s = 0; s < 8; s++) {
          const spoke = new THREE.Mesh(new THREE.BoxGeometry(0.09, 1.36, 0.09), timberMat);
          spoke.rotation.z = (s / 8) * Math.PI;
          wheel.add(spoke);
          const paddle = new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.22, 0.1), timberMat);
          const a = (s / 8) * Math.PI * 2;
          paddle.position.set(Math.cos(a) * 0.72, Math.sin(a) * 0.72, 0);
          paddle.rotation.z = a + Math.PI / 2;
          wheel.add(paddle);
        }
        const axle = new THREE.Mesh(new THREE.CylinderGeometry(0.14, 0.14, 0.5, 12), brassMat);
        axle.rotation.x = Math.PI / 2;
        wheel.add(axle);
        wheel.position.y = 0.85;
        view.group.add(wheel);
        wheelView = { group: wheel, wheel };
        const frame = new THREE.Mesh(new THREE.BoxGeometry(0.18, 1.9, 0.18), timberMat);
        frame.position.set(-0.85, 0.95, 0);
        view.group.add(frame);
        const frame2 = frame.clone();
        frame2.position.x = 0.85;
        view.group.add(frame2);
        // The wheel pit pool: level shows pond + flood.
        const pool = new THREE.Mesh(
          new THREE.CircleGeometry(0.7, 24),
          new THREE.MeshStandardMaterial({ color: 0x3f8f7a, roughness: 0.15, metalness: 0.2, transparent: true, opacity: 0.85 }),
        );
        pool.rotation.x = -Math.PI / 2;
        pool.position.y = 0.14;
        view.group.add(pool);
        pondPool = pool;
      }
      if (t === 'gear' || t === 'slot') {
        const g = board.gears.find((gg) => gg.x === x && gg.y === y);
        if (t === 'slot') {
          const ring = new THREE.Mesh(ringGeo, brassDarkMat);
          ring.rotation.x = -Math.PI / 2;
          ring.position.y = 0.12;
          view.group.add(ring);
          const plate = new THREE.Mesh(new THREE.CylinderGeometry(0.55, 0.55, 0.06, 24),
            new THREE.MeshStandardMaterial({ color: 0x4a3826, roughness: 1 }));
          plate.position.y = 0.1;
          view.group.add(plate);
        } else if (g) {
          const disc = new THREE.Group();
          const body = new THREE.Mesh(gearGeo, brassMat);
          body.castShadow = true;
          disc.add(body);
          for (let k = 0; k < 8; k++) {
            const tooth = new THREE.Mesh(toothGeo, brassDarkMat);
            const a = (k / 8) * Math.PI * 2;
            tooth.position.set(Math.cos(a) * 0.66, 0, Math.sin(a) * 0.66);
            tooth.rotation.y = -a;
            disc.add(tooth);
          }
          const hub = new THREE.Mesh(hubGeo, brassDarkMat);
          disc.add(hub);
          disc.position.y = 0.16;
          view.group.add(disc);
          // The pin bar: the axis indicator. It does NOT spin with
          // the disc — it lerps to the gear's current axis so the
          // drive direction stays readable.
          const pin = new THREE.Mesh(pinGeo, new THREE.MeshStandardMaterial({ color: 0x2e1d11, metalness: 0.4, roughness: 0.6 }));
          pin.position.y = 0.3;
          pin.rotation.y = g.axis === 'NS' ? 0 : Math.PI / 2;
          pin.castShadow = true;
          view.group.add(pin);
          view.gear = disc;
          view.pin = pin;
          view.gearDef = g;
        }
      }
      if (t === 'sluice') {
        const s = board.sluices.find((sl) => sl.x === x && sl.y === y);
        for (const side of [-0.72, 0.72]) {
          const post = new THREE.Mesh(postGeo, timberMat);
          post.position.set(side, 0.65, 0);
          post.castShadow = true;
          view.group.add(post);
        }
        const gate = new THREE.Mesh(gateGeo, new THREE.MeshStandardMaterial({ color: 0x8a6a45, roughness: 0.85 }));
        gate.castShadow = true;
        gate.position.y = s && s.open ? 1.05 : 0.5;
        view.group.add(gate);
        view.gate = gate;
        view.sluiceDef = s;
      }
      if (t === 'mill') {
        const mi = board.mills.findIndex((m) => m.x === x && m.y === y);
        const plinth = new THREE.Mesh(new THREE.CylinderGeometry(0.72, 0.78, 0.16, 24), stoneMat);
        plinth.position.y = 0.08;
        plinth.receiveShadow = true;
        view.group.add(plinth);
        const stone = new THREE.Mesh(stoneGeo, new THREE.MeshStandardMaterial({ color: 0x9a9488, roughness: 0.9 }));
        stone.position.y = 0.28;
        stone.castShadow = true;
        view.group.add(stone);
        view.stone = stone;
        const hopper = new THREE.Mesh(hopperGeo, timberMat);
        hopper.rotation.x = Math.PI;
        hopper.rotation.y = Math.PI / 4;
        hopper.position.y = 0.85;
        hopper.castShadow = true;
        view.group.add(hopper);
        const chute = new THREE.Mesh(new THREE.BoxGeometry(0.14, 0.3, 0.14), timberMat);
        chute.position.y = 0.55;
        view.group.add(chute);
        view.millIndex = mi;
        // Flour sacks: one cream sack per sack ground (max quota),
        // appearing beside the stone as the order fills.
        for (let s = 0; s < board.mills[mi].quota; s++) {
          const sack = new THREE.Mesh(sackGeo, flourMat);
          sack.position.set(0.62 + (s % 2) * 0.12, 0.13, 0.5 - Math.floor(s / 2) * 0.36);
          sack.rotation.y = (s * 0.7) % 0.8;
          sack.castShadow = true;
          sack.visible = false;
          view.group.add(sack);
          view.sacks.push(sack);
        }
        // A warm lamp over each millstone (blooms when grinding).
        const lamp = new THREE.Mesh(
          new THREE.SphereGeometry(0.12, 10, 8),
          new THREE.MeshStandardMaterial({ color: 0x2a1a08, emissive: 0xffc878, emissiveIntensity: 0.25 }),
        );
        lamp.position.set(0, 1.35, 0);
        view.group.add(lamp);
        view.lamp = lamp;
      }
    }
  }
  // Frame the board: fit its width to ~85% and its projected
  // height to ~78% of the viewport, whichever needs the camera
  // farther away. Portrait's narrow horizontal FOV is what makes
  // the fit — without it the board crops at the sides.
  const boardW = board.cols * CELL;
  const projH = board.rows * CELL * 0.75 + 1.5; // foreshortened depth + walls
  const tanHalf = Math.tan(THREE.MathUtils.degToRad(25)); // 50° vertical FOV
  const aspect = window.innerWidth / window.innerHeight;
  const dW = (boardW / 0.85) / (2 * tanHalf * aspect);
  const dH = (projH / 0.78) / (2 * tanHalf);
  const dist = Math.max(dW, dH);
  const elev = THREE.MathUtils.degToRad(40);
  camBase.set(0, dist * Math.sin(elev), dist * Math.cos(elev));
  camTarget.set(0, 0, 0);
  camera.position.copy(camBase);
  camera.lookAt(camTarget);
}

// Sync visuals from the run state (called after every act and once
// per frame for continuous motion).
function syncBoardView(run, dt) {
  if (!run || !boardGroup) return;
  const board = run.board;
  const reach = reachableCells(board, run.sluiceOpen);
  const powered = poweredGears(board, run.gears, run.wheelPowered);
  for (let i = 0; i < cellViews.length; i++) {
    const v = cellViews[i];
    if (!v) continue;
    if (v.water) {
      const lit = reach.has(i) || v.kind === 'wheel';
      v.water.material.opacity = lit ? 0.9 : 0.35;
      v.water.material.color.setHex(lit ? 0x8fd8c0 : 0x3a5a4a);
    }
    if (v.gear) {
      const g = run.gears.find((gg) => gg.x === v.gearDef.x && gg.y === v.gearDef.y);
      if (g) {
        const target = g.axis === 'NS' ? 0 : Math.PI / 2;
        const cur = v.pin.rotation.y;
        // Shortest-path lerp on a half-turn axis (NS/EW are 90° apart).
        const d = target - cur;
        v.pin.rotation.y = cur + d * Math.min(1, (dt || 0.016) * 10);
        if (powered.has(`${g.x},${g.y}`)) {
          v.gear.rotation.y += (dt || 0.016) * 2.2;
        }
      }
    }
    if (v.gate && v.sluiceDef) {
      const si = board.sluices.findIndex((s) => s.x === v.sluiceDef.x && s.y === v.sluiceDef.y);
      const open = si >= 0 && run.sluiceOpen[si];
      const targetY = open ? 1.05 : 0.5;
      v.gate.position.y += (targetY - v.gate.position.y) * Math.min(1, (dt || 0.016) * 8);
    }
    if (v.stone && v.millIndex !== undefined && v.millIndex >= 0) {
      const mi = v.millIndex;
      const grinding = run.engaged[mi] && millDriven(board, run.gears, powered, mi) && run.wheelPowered && run.phase === 'playing';
      if (grinding) v.stone.rotation.y += (dt || 0.016) * 3.5;
      for (let s = 0; s < v.sacks.length; s++) {
        v.sacks[s].visible = s < run.flour[mi];
      }
      if (v.lamp) {
        v.lamp.material.emissiveIntensity = grinding ? 3 : (run.engaged[mi] ? 1.2 : 0.25);
      }
    }
  }
  if (wheelView) {
    const spin = run.wheelPowered ? 2.4 : 0.25;
    wheelView.wheel.rotation.z -= (dt || 0.016) * spin;
    state.wheelAngle = wheelView.wheel.rotation.z;
  }
  if (pondPool) {
    const level = run.pond + run.flood;
    const target = 0.35 + level * 0.22;
    pondPool.scale.setScalar(target / 0.7);
    pondPool.material.opacity = run.flood > 0 ? 0.95 : 0.8;
    pondPool.material.color.setHex(run.flood > 0 ? 0x8a5a3a : 0x3f8f7a);
  }
  if (waterTex) {
    state.waterPhase += (dt || 0.016) * 0.12;
    waterTex.offset.y = state.waterPhase;
    waterTex.offset.x = state.waterPhase * 0.6;
  }
}

// ------------------------------------------------------------------ particles / pops
function spawnBurst(pool, x, y, n, spread = 0.8, up = 1.2, life = 0.8, size = 0.5) {
  if (!pool) return 0;
  let spawned = 0;
  const w = state.run ? cellToWorld(state.run.board, x, y) : { x: 0, z: 0 };
  for (const spr of pool) {
    if (spawned >= n) break;
    if (spr.userData.life > 0) continue;
    spr.visible = true;
    spr.position.set(w.x + (Math.random() - 0.5) * 0.4, 0.4, w.z + (Math.random() - 0.5) * 0.4);
    spr.userData.vel.set((Math.random() - 0.5) * spread, Math.random() * up + 0.4, (Math.random() - 0.5) * spread);
    spr.userData.life = life * (0.7 + Math.random() * 0.6);
    spr.userData.max = spr.userData.life;
    spr.userData.grow = size * (0.8 + Math.random() * 0.5);
    spr.scale.setScalar(spr.userData.grow * 0.4);
    spr.material.opacity = 0.95;
    spawned++;
  }
  return spawned;
}
function updateParticles(pool, dt) {
  if (!pool) return 0;
  let alive = 0;
  for (const spr of pool) {
    if (spr.userData.life <= 0) continue;
    spr.userData.life -= dt;
    if (spr.userData.life <= 0) { spr.visible = false; spr.material.opacity = 0; continue; }
    alive++;
    spr.position.addScaledVector(spr.userData.vel, dt);
    spr.userData.vel.y -= dt * 1.4;
    spr.userData.vel.multiplyScalar(1 - dt * 1.2);
    const frac = spr.userData.life / spr.userData.max;
    spr.material.opacity = 0.95 * frac;
    spr.scale.setScalar(spr.userData.grow * (1.4 - frac * 0.6));
  }
  return alive;
}
function flourAlive() { return (flourPool || []).filter((s) => s.userData.life > 0).length; }
function splashAlive() { return (splashPool || []).filter((s) => s.userData.life > 0).length; }
function showPop(text, x, y, cls = 'pop-info') {
  const pops = $('pops');
  const el = document.createElement('div');
  el.className = `pop ${cls}`;
  el.textContent = text;
  const w = state.run ? cellToWorld(state.run.board, x, y) : { x: 0, z: 0 };
  // Project the cell to screen space for the pop.
  const v = new THREE.Vector3(w.x, 1.2, w.z).project(camera);
  el.style.left = `${(v.x * 0.5 + 0.5) * window.innerWidth}px`;
  el.style.top = `${(-v.y * 0.5 + 0.5) * window.innerHeight}px`;
  pops.appendChild(el);
  setTimeout(() => el.remove(), 950);
}
let toastTimer = null;
function hideToast() {
  $('hud-toast').classList.add('hidden');
  state.toastUntil = 0;
  if (toastTimer) { clearTimeout(toastTimer); toastTimer = null; }
}
function showToast(text, ms = 2600) {
  const t = $('hud-toast');
  t.textContent = text;
  t.classList.remove('hidden');
  state.toastUntil = performance.now() + ms;
  // Belt and braces (M3, sticky-toast fix): the rAF loop also hides
  // the toast at expiry, but expiry must not depend on the loop —
  // a throttled or occluded tab stops rAF and the toast would sit
  // forever. A wall-clock timer owns the deadline; the loop is the
  // backup. A new toast replaces the old timer, never stacks one.
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(hideToast, ms);
  $('sr-status').textContent = text;
}
function applyFeel(fb) {
  if (!fb) return;
  state.trauma = Math.min(1, state.trauma + fb.trauma);
  if (fb.hitStop) state.hitStopUntil = performance.now() + fb.hitStop * 1000;
  if (fb.flash && settings.flash !== false) {
    state.flashT = fb.flash;
    const el = $('hit-flash');
    el.style.opacity = String(fb.flash);
    setTimeout(() => { el.style.opacity = '0'; }, 120);
  }
}
function fireFx(name, opts = {}) {
  const fb = FEEDBACK[name] || FEEDBACK.wait;
  applyFeel(fb);
  fxCounts[name] = (fxCounts[name] || 0) + 1;
  const run = state.run;
  if (run && opts.cell) {
    if (name === 'grind' || name === 'clear' || name === 'engage') {
      spawnBurst(flourPool, opts.cell.x, opts.cell.y, fb.particles, 0.7, 1.4, 0.9, 0.55);
    } else if (name === 'flood' || name === 'sluiceOpen') {
      spawnBurst(splashPool, opts.cell.x, opts.cell.y, fb.particles, 1.1, 1.6, 0.9, 0.7);
    } else if (name === 'denied') {
      spawnBurst(flourPool, opts.cell.x, opts.cell.y, fb.particles, 0.4, 0.8, 0.5, 0.4);
    } else {
      spawnBurst(flourPool, opts.cell.x, opts.cell.y, fb.particles, 0.7, 1.2, 0.7, 0.5);
    }
  }
  if (opts.pop && run) {
    const c = opts.cell || { x: Math.floor(run.board.cols / 2), y: Math.floor(run.board.rows / 2) };
    showPop(opts.pop, c.x, c.y, opts.popCls || 'pop-info');
  }
  if (fb.sfx) playSfx(fb.sfx);
}

// ------------------------------------------------------------------ HUD
function fmtTime(sec) {
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}
function updateHud() {
  const run = state.run;
  if (!run) return;
  const board = run.board;
  $('hud-millwork').textContent = `Millwork ${board.id} — ${board.name}`;
  $('hud-time').textContent = `Time ${fmtTime(state.runTime)}`;
  $('hud-score').textContent = `Score ${run.score}`;
  $('hud-actions').textContent = `Turns ${run.turn} · par ${board.parActions}`;
  const left = board.budget - run.turn;
  const turnsEl = $('hud-turns');
  turnsEl.textContent = `TURNS ${left}`;
  turnsEl.classList.toggle('low', left <= 3 && run.phase === 'playing');
  $('hud-turns-fill').style.width = `${Math.max(0, (left / board.budget) * 100)}%`;
  $('hud-turns-fill').classList.toggle('low', left <= 3);
  $('hud-pond-count').textContent = `${run.pond}/${POND_CAP}`;
  $('hud-pond-fill').style.width = `${(run.pond / POND_CAP) * 100}%`;
  $('hud-pond-fill').classList.toggle('high', run.pond >= 2 || run.flood > 0);
  // M3: the flood count lives in the header now, not only in the
  // wheel cursor readout — three marks and the pit drowns.
  const floodEl = $('hud-flood-count');
  floodEl.textContent = `${run.flood}/${FLOOD_LOSS}`;
  floodEl.classList.toggle('danger', run.flood >= 2);
  const pressEl = $('hud-pressure-count');
  pressEl.textContent = `${run.supply}/${run.demand}`;
  pressEl.classList.toggle('stall', run.demand > run.supply && run.wheelPowered);
  pressEl.title = run.wheelPowered
    ? (run.demand > run.supply ? 'Overdrawn — the wheel will stall' : 'Pressure holds')
    : 'Wheel off — no pressure';
  // Order board: flour pips per millstone, deadline beside each.
  const pips = $('hud-orders-pips');
  pips.innerHTML = '';
  board.mills.forEach((m, i) => {
    const wrap = document.createElement('span');
    wrap.className = 'order-mill';
    wrap.title = `${m.name}: ${run.flour[i]}/${m.quota} sacks, due turn ${m.deadline}`;
    for (let s = 0; s < m.quota; s++) {
      const pip = document.createElement('span');
      pip.className = `flour-pip${s < run.flour[i] ? ' full' : ''}`;
      wrap.appendChild(pip);
    }
    const dl = document.createElement('span');
    dl.className = 'order-dl';
    dl.textContent = ` ${m.name.split(' ')[0]} ${run.flour[i]}/${m.quota} · due ${m.deadline}`;
    wrap.appendChild(dl);
    pips.appendChild(wrap);
    if (i < board.mills.length - 1) {
      const sep = document.createElement('span');
      sep.className = 'order-sep';
      sep.textContent = '·';
      pips.appendChild(sep);
    }
  });
  $('hud-hint').textContent = board.hint;
  document.body.classList.toggle('low-turns', left <= 3 && run.phase === 'playing' && !state.demo);
  // Tool buttons: selected state + contextual GEAR label.
  const toolBtns = {
    gear: $('tool-gear'), rotate: $('tool-rotate'), sluice: $('tool-sluice'),
    engage: $('tool-engage'), wait: $('tool-wait'),
  };
  for (const [t, btn] of Object.entries(toolBtns)) {
    btn.classList.toggle('selected', state.tool === t);
    btn.setAttribute('aria-pressed', String(state.tool === t));
  }
  const gearLabel = run.inventory > 0 ? `⚙ GEAR (${run.inventory})` : '⚙ GEAR';
  $('tool-gear').textContent = gearLabel;
  $('hud-cursor').textContent = cursorReadoutText();
}
function cellStateText(run, x, y) {
  const board = run.board;
  if (x < 0 || y < 0 || x >= board.cols || y >= board.rows) return 'Off the millworks';
  const t = board.terrain[y * board.cols + x];
  let name = {
    wall: 'Stone wall', floor: 'Timber floor', channel: 'Channel',
    headrace: 'Headrace', wheel: 'Waterwheel', spillway: 'Spillway',
    mill: 'Millstone', gear: 'Gear', slot: 'Empty gear mount', sluice: 'Sluice gate',
  }[t] || t;
  const g = run.gears.find((gg) => gg.x === x && gg.y === y);
  if (g) name = 'Gear'; // a placed gear owns its mount — never "Empty" once filled
  if (g) {
    const powered = poweredGears(board, run.gears, run.wheelPowered);
    return `${name} — ${g.axis === 'NS' ? 'facing north-south' : 'facing east-west'}${powered.has(`${x},${y}`) ? ', turning' : ', still'}`;
  }
  const s = board.sluices.findIndex((sl) => sl.x === x && sl.y === y);
  if (s >= 0) {
    const def = board.sluices[s];
    return `${name} — ${def.role === 'drain' ? 'drain' : 'wheel'} sluice, ${run.sluiceOpen[s] ? 'open' : 'shut'}`;
  }
  const mi = board.mills.findIndex((m) => m.x === x && m.y === y);
  if (mi >= 0) {
    const m = board.mills[mi];
    return `${m.name} — ${run.flour[mi]}/${m.quota} sacks, due turn ${m.deadline}${run.engaged[mi] ? ', engaged' : ''}`;
  }
  if (t === 'wheel') return `${name} — ${run.wheelPowered ? 'turning' : 'still'}, pond ${run.pond}/${POND_CAP}, flood ${run.flood}/${FLOOD_LOSS}`;
  if (t === 'channel') {
    const reach = reachableCells(board, run.sluiceOpen);
    return `${name} — ${reach.has(y * board.cols + x) ? 'water running' : 'dry'}`;
  }
  return name;
}
function cursorReadoutText() {
  const run = state.run;
  if (!run || state.demo) return '';
  const cell = hoverCell || state.cursor;
  const col = String.fromCharCode(65 + cell.x);
  const toolName = { gear: 'GEAR', rotate: 'TURN', sluice: 'SLUICE', engage: 'ENGAGE', wait: 'WAIT' }[state.tool];
  return `Cursor ${col}${cell.y + 1} · ${cellStateText(run, cell.x, cell.y)} · ${toolName} ready`;
}
function feelInfo() {
  return {
    fxCounts: { ...fxCounts },
    flourAlive: flourAlive(),
    splashAlive: splashAlive(),
    trauma: state.trauma,
    flashT: state.flashT,
    shakeSetting: (settings.shake ?? 100) / 100,
    flashEnabled: settings.flash !== false,
    wheelAngle: state.wheelAngle,
    wheelPowered: state.run ? state.run.wheelPowered : false,
    waterPhase: state.waterPhase,
    cursor: { ...state.cursor },
    cursorReadout: cursorReadoutText(),
    tool: state.tool,
    lastDenied: state.lastDenied,
    denialMarkerVisible: !!(denialMarker && denialMarker.visible),
    ordersFilled: state.ordersFilled,
    toastVisible: !$('hud-toast').classList.contains('hidden'),
    lowTurns: !!(state.run && !state.demo && (state.run.board.budget - state.run.turn) <= 3 && state.run.phase === 'playing'),
  };
}

// ------------------------------------------------------------------ screens
const SCREENS = ['menu', 'millworks', 'howto', 'settings', 'pause', 'complete', 'gameover'];
function showScreen(name) {
  for (const s of SCREENS) $(s).classList.toggle('hidden', s !== name);
  const inGame = name === null;
  $('hud').classList.toggle('hidden', !inGame && name !== 'pause');
  // A toast is gameplay feedback — it never survives a screen
  // change (M3 sticky-toast fix: the toast lives outside #hud, so
  // hiding the HUD alone left it painted over menus).
  hideToast();
}
function pushScreen(name) {
  state.screenStack.push(name);
  showScreen(name);
  const focusId = {
    menu: 'btn-play', millworks: 'btn-millworks-back', howto: 'btn-howto-close',
    settings: 'btn-settings-close', pause: 'btn-resume',
    complete: 'btn-next', gameover: 'btn-retry',
  }[name];
  if (focusId) setTimeout(() => { const el = $(focusId); if (el) el.focus(); }, 30);
}
function popScreen() {
  state.screenStack.pop();
  const top = state.screenStack[state.screenStack.length - 1];
  if (top) showScreen(top);
  else showScreen(null);
}
function resetScreens(name) {
  state.screenStack = name ? [name] : [];
  showScreen(name);
}

function renderMillworkCards() {
  const grid = $('millwork-grid');
  grid.innerHTML = '';
  for (const board of MILLWORKS) {
    const unlocked = isMillworkUnlocked(save, board.id) || urlUnlock;
    const best = save.best[board.id];
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'level-card';
    card.disabled = !unlocked;
    const sysTxt = board.id === 3 ? 'pressure · deadlines' : board.id === 2 ? 'pressure trap' : 'water first';
    card.innerHTML = unlocked
      ? `${best ? '<span class="card-flag">⚑</span> ' : ''}Millwork ${board.id} — ${board.name} · ${board.cols}×${board.rows} · ${board.mills.length} mill${board.mills.length === 1 ? '' : 's'} · par ${board.parActions} · ${sysTxt}${best ? ` · Best ${best.score} <span class="card-rank">RANK ${best.rank || ''}</span>` : ''}`
      : `Millwork ${board.id} — Locked`;
    card.addEventListener('click', () => { playSfx('ui'); startMillworkById(board.id); });
    grid.appendChild(card);
  }
  $('millworks-hint').textContent = 'Fill a millwork to unlock the next. Ranks: S within 1 turn of par · A within 4 · B any clear.';
}

function updateMenuLines() {
  const cleared = Object.keys(save.best).length;
  $('menu-best').textContent = cleared > 0
    ? `${cleared} of ${MILLWORKS.length} millworks filled — best scores saved per millwork.`
    : `${MILLWORKS.length} millworks to fill. Route, mesh, grind.`;
}

function nextUnclearedId() {
  for (const board of MILLWORKS) {
    if (!save.best[board.id]) return board.id;
  }
  return MILLWORKS.length;
}

// ------------------------------------------------------------------ game flow
function startDemo() {
  state.demo = true;
  state.demoMillwork = 1;
  startDemoMillwork(1);
}
function startDemoMillwork(id) {
  const run = startRun(id);
  if (!run) return;
  state.run = run;
  state.demoMillwork = id;
  state.demoPath = run.board.parPath || [];
  state.demoIndex = 0;
  state.demoNextAt = performance.now() + 700;
  state.ordersFilled = 0;
  buildMillworkView(run.board);
}
function startMillworkById(id) {
  const run = startRun(id);
  if (!run) return false;
  state.demo = false;
  state.millworkId = id;
  state.run = run;
  state.phase = 'playing';
  state.runTime = 0;
  state.autopilot = false;
  state.autoIndex = 0;
  state.ordersFilled = 0;
  prevScore = run.score;
  state.cursor = { x: Math.floor(run.board.cols / 2), y: Math.floor(run.board.rows / 2) };
  buildMillworkView(run.board);
  resetScreens(null);
  updateHud();
  ensureAudio();
  startMusic();
  showToast(`${run.board.name} — ${run.board.hint}`, 4200);
  return true;
}
function restartMillwork() {
  if (state.demo || !state.run) return;
  const id = state.millworkId;
  startMillworkById(id);
  fireFx('restart');
  showToast('Millwork reset — fresh crew, full budget.', 1400);
}
function quitToMenu() {
  document.body.classList.remove('low-turns');
  state.phase = 'menu';
  state.autopilot = false;
  resetScreens('menu');
  renderMillworkCards();
  updateMenuLines();
  startDemo();
}
function pauseGame() {
  if (state.phase !== 'playing') return;
  state.phase = 'pause';
  stopMusic(); // the mill holds its breath
  pushScreen('pause');
}
function resumeGame() {
  if (state.phase !== 'pause') return;
  state.phase = 'playing';
  state.screenStack = [];
  showScreen(null);
  startMusic();
}

function onRunEnd() {
  document.body.classList.remove('low-turns');
  const run = state.run;
  if (run.phase === 'won') {
    fireFx('clear', { pop: `+${run.score}`, cell: { x: Math.floor(run.board.cols / 2), y: Math.floor(run.board.rows / 2) } });
    const rank = rankFor(run);
    recordBest(save, run.board.id, { score: run.score, turns: run.turn, rank, won: true });
    persistSave();
    state.phase = 'complete';
    hideToast();
    $('complete-title').textContent = `${run.board.name} Filled`;
    $('complete-score').textContent = `Score ${run.score}`;
    const p = run.scoreParts;
    $('complete-parts').textContent = `Clear ${p.clear} + Mills ${p.mills} + Flour ${p.flour} + Turns spare ${p.spare} = ${run.score}`;
    $('complete-detail').textContent = `Filled in ${run.turn} turns (par ${run.board.parActions}) with ${run.board.budget - run.turn} turns to spare. ${run.board.mills.length} mill${run.board.mills.length === 1 ? '' : 's'} filled.`;
    $('complete-rank').textContent = `RANK ${rank}`;
    $('btn-next').disabled = run.board.id >= MILLWORKS.length;
    pushScreen('complete');
  } else if (run.phase === 'lost') {
    // The 'late' bundle already fired in doAct (large tier) — it IS
    // the fail feedback for a missed deadline; firing 'fail' on top
    // would double a large tier. Flood/stall/budget losses escalate
    // from their warning bundle into 'fail' here.
    if (run.failReason !== 'late') fireFx('fail');
    stopMusic(); // the music dies with the millwork
    state.phase = 'gameover';
    hideToast();
    if (run.failReason === 'flood') {
      $('gameover-title').textContent = 'The Pit Flooded';
      $('gameover-detail').textContent = 'The wheel pit overflowed three times and the works drowned. Open the drain sluice before the pond tops out.';
    } else if (run.failReason === 'stall') {
      $('gameover-title').textContent = 'The Wheel Stalled';
      $('gameover-detail').textContent = 'Too many stones drew at once and the wheel ground to a halt. Run fewer stones together, or shut the drain to raise the pressure.';
    } else if (run.failReason === 'late') {
      $('gameover-title').textContent = 'An Order Went Late';
      $('gameover-detail').textContent = 'A millstone missed its deadline. Grind the due stone first — the order board is the clock.';
    } else {
      $('gameover-title').textContent = 'The Budget Ran Out';
      $('gameover-detail').textContent = `The turn budget ran out with orders still unfilled. Set the water up first, then grind — chasing flour loses.`;
    }
    pushScreen('gameover');
  }
}

function doAct(tool, x, y) {
  if (!state.run || state.demo) return false;
  if (state.phase !== 'playing') return false;
  const run = state.run;
  // GEAR is contextual: on a mount it places, on a gear it takes.
  let effTool = tool;
  if (tool === 'gear') {
    const g = run.gears.find((gg) => gg.x === x && gg.y === y);
    effTool = g ? 'take' : 'place';
  }
  const beforeFlour = run.flour.reduce((a, b) => a + b, 0);
  const beforeFlood = run.flood;
  const beforeStall = run.stall;
  const beforeDone = run.board.mills.map((m, i) => run.flour[i] >= m.quota);
  const ok = simAct(run, effTool, x, y);
  if (!ok) {
    state.lastDenied = run.deniedReason;
    const cellOk = typeof x === 'number' && typeof y === 'number' && x >= 0 && y >= 0 && x < run.board.cols && y < run.board.rows;
    if (cellOk && denialMarker) {
      const w = cellToWorld(run.board, x, y);
      denialMarker.position.set(w.x, 0.5, w.z);
      denialMarker.visible = true;
      denialMarkerT = 0.6;
    }
    fireFx('denied', { cell: cellOk ? { x, y } : null });
    playSfx(`denied-${run.deniedReason}`);
    showToast(deniedText(tool, run.deniedReason), 2200);
    updateHud();
    return false;
  }
  state.lastDenied = null;
  const ev = run.lastEvent || {};
  // Orders filled count (music lifts with it).
  state.ordersFilled = run.board.mills.filter((m, i) => run.flour[i] >= m.quota).length;
  // Feedback by what happened this tick. kind is the applied
  // action ('sluiceOpen'/'sluiceShut', 'engage'/'disengage',
  // 'rotate'/'place'/'take'/'wait') — FEEDBACK has one per kind.
  fireFx(ev.kind || effTool, { cell: ev.kind === 'wait' ? null : { x, y } });
  if (ev.ground && ev.ground.length) {
    for (const g of ev.ground) {
      const m = run.board.mills[g.mill];
      fireFx('grind', { cell: { x: m.x, y: m.y } });
      showPop('+1 sack', m.x, m.y, 'pop-good');
    }
  }
  if (run.flood > beforeFlood) {
    fireFx('flood', { cell: { x: run.board.wheel.x, y: run.board.wheel.y }, pop: 'FLOOD!', popCls: 'pop-bad' });
    showToast('The pit floods — open the drain sluice!', 2200);
  }
  if (run.stall > beforeStall) {
    fireFx('stall', { cell: { x: run.board.wheel.x, y: run.board.wheel.y }, pop: 'STALL!', popCls: 'pop-bad' });
    showToast('The wheel stalls — too many stones drawing at once.', 2200);
  }
  if (run.phase === 'lost' && run.failReason === 'late') {
    // M3: the 'late' bundle existed in FEEDBACK but nothing ever
    // fired it — a missed deadline only got the generic 'fail'.
    // It fires here (large tier); onRunEnd skips 'fail' for late.
    fireFx('late', { cell: { x: run.board.wheel.x, y: run.board.wheel.y }, pop: 'LATE!', popCls: 'pop-bad' });
    showToast('An order went late — the millstone missed its deadline. Grind the due stone first.', 2600);
  }
  // A mill whose quota completed on this tick gets its own bundle:
  // the grind burst already fired per sack, but the filled order is
  // a distinct moment (music lifts, pips fill, sacks pile).
  run.board.mills.forEach((m, i) => {
    if (!beforeDone[i] && run.flour[i] >= m.quota) {
      fireFx('order', { cell: { x: m.x, y: m.y }, pop: 'ORDER FILLED!', popCls: 'pop-good' });
    }
  });
  if (run.score > prevScore) {
    const gained = run.score - prevScore;
    if (gained > 0 && ev.ground && ev.ground.length) showPop(`+${gained}`, run.board.mills[ev.ground[0].mill].x, run.board.mills[ev.ground[0].mill].y, 'pop-good');
  }
  prevScore = run.score;
  if (run.board.budget - run.turn === 3 && run.phase === 'playing') playSfx('lowturns');
  updateHud();
  syncBoardView(run, 0.016);
  if (run.phase !== 'playing') onRunEnd();
  return true;
}

// ------------------------------------------------------------------ input
const raycaster = new THREE.Raycaster();
const pointerNDC = new THREE.Vector2();
const groundPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
function pickCell(clientX, clientY) {
  if (!state.run || !renderer) return null;
  pointerNDC.set((clientX / window.innerWidth) * 2 - 1, -(clientY / window.innerHeight) * 2 + 1);
  raycaster.setFromCamera(pointerNDC, camera);
  const hit = new THREE.Vector3();
  if (!raycaster.ray.intersectPlane(groundPlane, hit)) return null;
  const cell = worldToCell(state.run.board, hit.x, hit.z);
  if (cell.x < 0 || cell.y < 0 || cell.x >= state.run.board.cols || cell.y >= state.run.board.rows) return null;
  return cell;
}
function setTool(t) {
  state.tool = t;
  updateHud();
  playSfx('ui');
}
const TOOL_ORDER = ['gear', 'rotate', 'sluice', 'engage', 'wait'];
function cycleTool() {
  const i = TOOL_ORDER.indexOf(state.tool);
  setTool(TOOL_ORDER[(i + 1) % TOOL_ORDER.length]);
}
function onPointerMove(e) {
  if (!state.run || state.demo || state.phase !== 'playing') { hoverCell = null; return; }
  hoverCell = pickCell(e.clientX, e.clientY);
  if (hoverCell) state.cursor = { ...hoverCell };
  updateHud();
}
function onPointerDown(e) {
  if (!state.run || state.demo || state.phase !== 'playing') return;
  const cell = pickCell(e.clientX, e.clientY);
  if (!cell) return;
  state.cursor = { ...cell };
  doAct(state.tool, cell.x, cell.y);
}
function onKey(e) {
  const run = state.run;
  const inGame = state.screenStack.length === 0 && state.phase === 'playing' && !state.demo;
  if (e.key === 'Escape') {
    if (state.screenStack.length > 1) { popScreen(); return; }
    if (state.phase === 'playing') { pauseGame(); return; }
    return;
  }
  if (e.key === 'm' || e.key === 'M') { toggleMute(); return; }
  if (!inGame) {
    if ((e.key === 'Enter' || e.key === ' ') && state.phase === 'pause') { resumeGame(); }
    return;
  }
  const k = e.key.toLowerCase();
  if (e.key === 'ArrowUp' || k === 'w') { state.cursor.y = Math.max(0, state.cursor.y - 1); updateHud(); e.preventDefault(); return; }
  if (e.key === 'ArrowDown' || k === 's') { state.cursor.y = Math.min(run.board.rows - 1, state.cursor.y + 1); updateHud(); e.preventDefault(); return; }
  if (e.key === 'ArrowLeft' || k === 'a') { state.cursor.x = Math.max(0, state.cursor.x - 1); updateHud(); e.preventDefault(); return; }
  if (e.key === 'ArrowRight' || k === 'd') { state.cursor.x = Math.min(run.board.cols - 1, state.cursor.x + 1); updateHud(); e.preventDefault(); return; }
  if (e.key === 'Enter') { doAct(state.tool, state.cursor.x, state.cursor.y); return; }
  if (e.key === ' ') { doAct('wait'); e.preventDefault(); return; }
  if (k === '1') setTool('gear');
  else if (k === '2') setTool('rotate');
  else if (k === '3') setTool('sluice');
  else if (k === '4') setTool('engage');
  else if (e.key === 'Tab') { cycleTool(); e.preventDefault(); }
  else if (k === 'r') restartMillwork();
  else if (k === 'p') pauseGame();
}

// ------------------------------------------------------------------ hook (tests + deep links)
function layoutInfo() {
  return {
    version: VERSION,
    phase: state.phase,
    millworkId: state.millworkId,
    demo: state.demo,
    demoMillwork: state.demoMillwork,
    screenStack: [...state.screenStack],
    tool: state.tool,
    cursor: { ...state.cursor },
    hudVisible: !$('hud').classList.contains('hidden'),
    viewport: { w: window.innerWidth, h: window.innerHeight },
    aspect: window.innerWidth / window.innerHeight,
    portrait: window.innerWidth / window.innerHeight < 1,
    webglOk,
  };
}
window.__mill = {
  version: VERSION,
  millworks() { return MILLWORKS.map((b) => ({ id: b.id, name: b.name, par: b.parActions, budget: b.budget })); },
  info() {
    const run = state.run;
    const base = {
      ...layoutInfo(),
      layout: layoutInfo(),
      run: run ? {
        turn: run.turn, phase: run.phase, failReason: run.failReason,
        score: run.score, flour: [...run.flour], pond: run.pond, flood: run.flood,
        stall: run.stall, wheelPowered: run.wheelPowered, supply: run.supply,
        demand: run.demand, inventory: run.inventory,
        sluiceOpen: [...run.sluiceOpen], engaged: [...run.engaged],
        gears: run.gears.map((g) => ({ ...g })),
        deniedReason: run.deniedReason,
      } : null,
    };
    if (run) {
      // Flattened run fields (Emberline-hook style) for tests.
      Object.assign(base, {
        turn: run.turn, turnsLeft: run.board.budget - run.turn,
        failReason: run.failReason, score: run.score, flour: [...run.flour],
        pond: run.pond, flood: run.flood, stall: run.stall,
        wheelPowered: run.wheelPowered, supply: run.supply, demand: run.demand,
        inventory: run.inventory, sluiceOpen: [...run.sluiceOpen],
        engaged: [...run.engaged], deniedReason: run.deniedReason,
        par: run.board.parActions, budget: run.board.budget,
      });
    }
    return base;
  },
  state: {
    get phase() { return state.phase; },
    get demo() { return state.demo; },
    get millworkId() { return state.millworkId; },
    get demoMillwork() { return state.demoMillwork; },
    get screenStack() { return [...state.screenStack]; },
    get tool() { return state.tool; },
  },
  act(tool, x, y) { return doAct(tool, x, y); },
  setTool(t) { setTool(t); },
  startMillwork(id) { return startMillworkById(id); },
  solution(id) {
    const board = millworkById(id);
    if (!board) return null;
    const sol = solve(board);
    return sol ? { actions: sol.actions, path: sol.path } : null;
  },
  autopilot(id) {
    const board = millworkById(id);
    if (!board) return false;
    startMillworkById(id);
    const sol = solve(board);
    if (!sol) return false;
    state.autopilot = true;
    state.autoPath = sol.path;
    state.autoIndex = 0;
    state.autoNextAt = performance.now() + 350;
    return true;
  },
  save: {
    get data() { return JSON.parse(JSON.stringify(save)); },
    get settings() { return JSON.parse(JSON.stringify(save.settings)); },
    get unlocked() { return save.unlocked; },
    get best() { return JSON.parse(JSON.stringify(save.best)); },
  },
  feel() { return feelInfo(); },
  audio() { return audioInfo(); },
  cellScreen(x, y) {
    if (!state.run) return null;
    const w = cellToWorld(state.run.board, x, y);
    const v = new THREE.Vector3(w.x, 0.5, w.z).project(camera);
    return { x: (v.x * 0.5 + 0.5) * window.innerWidth, y: (-v.y * 0.5 + 0.5) * window.innerHeight };
  },
  setShake(v) { settings.shake = Math.round(v * 100); persistSave(); },
  setFlash(v) { settings.flash = v; persistSave(); },
  setMusic(v) { settings.music = v; musicOn = v; if (v) startMusic(); else stopMusic(); persistSave(); },
  setTextSize(v) {
    settings.textSize = v; persistSave();
    document.body.classList.toggle('text-large', v === 'large');
    document.body.classList.toggle('text-xlarge', v === 'xlarge');
  },
  setContrast(v) { settings.contrast = v; persistSave(); document.body.classList.toggle('high-contrast', !!v); },
  layout: layoutInfo,
};

// ------------------------------------------------------------------ animate
let lastT = performance.now();
let fpsTimer = 0;
function animate(now) {
  requestAnimationFrame(animate);
  const rawDt = Math.min(0.1, (now - lastT) / 1000 || 0.016);
  lastT = now;
  // Hit-stop: freeze the world briefly on big moments.
  const dt = now < state.hitStopUntil ? 0 : rawDt;
  if (state.run && state.phase === 'playing' && !state.demo) state.runTime += rawDt;
  // Demo: replay the solver route behind the menu, cycling millworks.
  // Scheduled on real time: frame dt is clamped, so a game-time
  // timer would crawl under swiftshader (one act per ~5s at DSF 2).
  if (state.demo && state.run) {
    if (now >= state.demoNextAt) {
      state.demoNextAt = now + 700;
      if (state.demoIndex < state.demoPath.length && state.run.phase === 'playing') {
        const mv = state.demoPath[state.demoIndex++];
        simAct(state.run, mv.tool, mv.x, mv.y);
        state.ordersFilled = state.run.board.mills.filter((m, i) => state.run.flour[i] >= m.quota).length;
        if (state.run.lastEvent && state.run.lastEvent.ground.length) {
          for (const g of state.run.lastEvent.ground) {
            const m = state.run.board.mills[g.mill];
            spawnBurst(flourPool, m.x, m.y, 8, 0.7, 1.2, 0.8, 0.5);
          }
        }
        syncBoardView(state.run, 0.016);
      } else {
        const next = (state.demoMillwork % MILLWORKS.length) + 1;
        startDemoMillwork(next);
      }
    }
  }
  // Autopilot: solver route via real acts, on real time (see demo).
  if (state.autopilot && state.phase === 'playing' && !state.demo && state.run) {
    if (now >= state.autoNextAt && state.autoIndex < state.autoPath.length) {
      state.autoNextAt = now + 350;
      const mv = state.autoPath[state.autoIndex++];
      doAct(mv.tool, mv.x, mv.y);
      if (state.run.phase !== 'playing') state.autopilot = false;
    }
  }
  // Trauma shake decays; camera follows with a shake offset.
  state.trauma = Math.max(0, state.trauma - dt * 1.6);
  const shake = state.trauma * state.trauma * ((settings.shake ?? 100) / 100);
  const aspect = window.innerWidth / window.innerHeight;
  const menuOffset = state.demo && aspect >= 1 ? -Math.max(state.run.board.cols, state.run.board.rows) * CELL * 0.34 : 0;
  camera.position.set(
    camBase.x + (Math.random() - 0.5) * shake * 0.5,
    camBase.y + (Math.random() - 0.5) * shake * 0.4,
    camBase.z + (Math.random() - 0.5) * shake * 0.5,
  );
  camera.lookAt(camTarget.x + menuOffset, camTarget.y, camTarget.z);
  // Denial marker fades.
  if (denialMarker && denialMarker.visible) {
    denialMarkerT -= dt;
    denialMarker.scale.setScalar(1 + (0.6 - Math.max(0, denialMarkerT)) * 0.4);
    if (denialMarkerT <= 0) denialMarker.visible = false;
  }
  // Cursor ring + beam follow the cursor.
  if (cursorRing && state.run && !state.demo && state.phase === 'playing') {
    const w = cellToWorld(state.run.board, state.cursor.x, state.cursor.y);
    cursorRing.position.set(w.x, 0.06, w.z);
    cursorRing.visible = true;
    cursorBeam.position.set(w.x, 0.8, w.z);
    cursorBeam.visible = true;
  } else if (cursorRing) {
    cursorRing.visible = false;
    cursorBeam.visible = false;
  }
  if (hoverRing && hoverCell && state.run && !state.demo && state.phase === 'playing') {
    const w = cellToWorld(state.run.board, hoverCell.x, hoverCell.y);
    hoverRing.position.set(w.x, 0.06, w.z);
    hoverRing.visible = true;
  } else if (hoverRing) {
    hoverRing.visible = false;
  }
  if (state.run) syncBoardView(state.run, dt);
  updateParticles(flourPool, dt);
  updateParticles(splashPool, dt);
  // Toast expiry (backup to the wall-clock timer in showToast).
  if (state.toastUntil && now > state.toastUntil) {
    hideToast();
  }
  // FPS readout.
  fpsSamples.push(1 / Math.max(rawDt, 0.001));
  if (fpsSamples.length > 60) fpsSamples.shift();
  fpsTimer += rawDt;
  if (fpsTimer > 1) {
    fpsTimer = 0;
    const avg = Math.round(fpsSamples.reduce((a, b) => a + b, 0) / fpsSamples.length);
    const perf = $('perf-readout');
    if (perf) perf.textContent = `Performance: ${avg} fps`;
  }
  if (composer) composer.render();
  else if (renderer) renderer.render(scene, camera);
}

// ------------------------------------------------------------------ settings / wiring
function toggleMute() {
  settings.muted = !settings.muted;
  persistSave();
  if (masterGain) masterGain.gain.value = settings.muted ? 0 : (settings.volume ?? 0.8);
  syncMuteButtons();
}
function syncMuteButtons() {
  const label = settings.muted ? 'Sound: Off' : 'Sound: On';
  for (const id of ['btn-mute-hud', 'btn-mute-menu', 'btn-mute-pause']) {
    const el = $(id);
    if (el) el.textContent = label;
  }
}
function applySettingsToDom() {
  document.body.classList.toggle('text-large', settings.textSize === 'large');
  document.body.classList.toggle('text-xlarge', settings.textSize === 'xlarge');
  document.body.classList.toggle('high-contrast', !!settings.contrast);
  document.body.classList.toggle('reduce-flashing', !!settings.reduceFlashing);
  $('volume-range').value = Math.round((settings.volume ?? 0.8) * 100);
  $('volume-value').textContent = `${Math.round((settings.volume ?? 0.8) * 100)}%`;
  $('shake-range').value = settings.shake ?? 100;
  $('shake-value').textContent = `${settings.shake ?? 100}%`;
  $('music-toggle').checked = settings.music !== false;
  $('sfx-toggle').checked = settings.sfx !== false;
  $('reduce-flashing').checked = !!settings.reduceFlashing;
  $('text-size-select').value = settings.textSize || 'normal';
  $('high-contrast-toggle').checked = !!settings.contrast;
  syncMuteButtons();
}
function wireButtons() {
  $('btn-play').addEventListener('click', () => { playSfx('ui'); startMillworkById(nextUnclearedId()); });
  $('btn-millworks').addEventListener('click', () => { playSfx('ui'); renderMillworkCards(); pushScreen('millworks'); });
  $('btn-millworks-back').addEventListener('click', () => { playSfx('ui'); popScreen(); });
  $('btn-howto').addEventListener('click', () => { playSfx('ui'); pushScreen('howto'); });
  $('btn-howto-close').addEventListener('click', () => { playSfx('ui'); popScreen(); });
  $('btn-settings').addEventListener('click', () => { playSfx('ui'); pushScreen('settings'); });
  $('btn-settings-close').addEventListener('click', () => { playSfx('ui'); popScreen(); });
  $('btn-next').addEventListener('click', () => { playSfx('ui'); startMillworkById(Math.min(state.millworkId + 1, MILLWORKS.length)); });
  $('btn-replay').addEventListener('click', () => { playSfx('ui'); startMillworkById(state.millworkId); });
  $('btn-menu-complete').addEventListener('click', () => { playSfx('ui'); quitToMenu(); });
  $('btn-retry').addEventListener('click', () => { playSfx('ui'); startMillworkById(state.millworkId); });
  $('btn-menu-gameover').addEventListener('click', () => { playSfx('ui'); quitToMenu(); });
  $('btn-resume').addEventListener('click', () => { playSfx('ui'); resumeGame(); });
  $('btn-restart').addEventListener('click', () => { playSfx('ui'); restartMillwork(); });
  $('btn-quit').addEventListener('click', () => { playSfx('ui'); quitToMenu(); });
  $('btn-pause').addEventListener('click', () => { playSfx('ui'); pauseGame(); });
  for (const id of ['btn-mute-hud', 'btn-mute-menu', 'btn-mute-pause']) {
    $(id).addEventListener('click', () => { ensureAudio(); toggleMute(); });
  }
  $('tool-gear').addEventListener('click', () => setTool('gear'));
  $('tool-rotate').addEventListener('click', () => setTool('rotate'));
  $('tool-sluice').addEventListener('click', () => setTool('sluice'));
  $('tool-engage').addEventListener('click', () => setTool('engage'));
  $('tool-wait').addEventListener('click', () => { doAct('wait'); });
  $('chip-pressure').addEventListener('click', () => {
    showToast('Pressure — the headrace flow is finite, and every grinding stone draws on it. Locked until the millworks grow (M4).', 3200);
    playSfx('ui');
  });
  $('chip-orders').addEventListener('click', () => {
    showToast('Order schedule — mills will post orders with deadlines in turns. Locked until the millworks grow (M4).', 3200);
    playSfx('ui');
  });
  $('volume-range').addEventListener('input', (e) => {
    settings.volume = Number(e.target.value) / 100;
    $('volume-value').textContent = `${e.target.value}%`;
    if (masterGain) masterGain.gain.value = settings.muted ? 0 : settings.volume;
    persistSave();
  });
  $('shake-range').addEventListener('input', (e) => {
    settings.shake = Number(e.target.value);
    $('shake-value').textContent = `${e.target.value}%`;
    persistSave();
  });
  $('music-toggle').addEventListener('change', (e) => {
    settings.music = e.target.checked;
    musicOn = e.target.checked;
    if (musicOn) startMusic(); else stopMusic();
    persistSave();
  });
  $('sfx-toggle').addEventListener('change', (e) => { settings.sfx = e.target.checked; persistSave(); });
  $('reduce-flashing').addEventListener('change', (e) => {
    settings.reduceFlashing = e.target.checked;
    document.body.classList.toggle('reduce-flashing', e.target.checked);
    persistSave();
  });
  $('text-size-select').addEventListener('change', (e) => {
    settings.textSize = e.target.value;
    document.body.classList.toggle('text-large', e.target.value === 'large');
    document.body.classList.toggle('text-xlarge', e.target.value === 'xlarge');
    persistSave();
  });
  $('high-contrast-toggle').addEventListener('change', (e) => {
    settings.contrast = e.target.checked;
    document.body.classList.toggle('high-contrast', e.target.checked);
    persistSave();
  });
  window.addEventListener('pointermove', onPointerMove);
  window.addEventListener('pointerdown', onPointerDown);
  window.addEventListener('keydown', onKey);
}

// ------------------------------------------------------------------ boot
function boot() {
  try {
    initThree();
  } catch (err) {
    console.error('WebGL init failed', err);
    $('webgl-error').classList.remove('hidden');
  }
  wireButtons();
  applySettingsToDom();
  renderMillworkCards();
  updateMenuLines();
  if (urlMillwork >= 1 && urlMillwork <= MILLWORKS.length) {
    // Deep link: jump straight into a millwork (unlocked check
    // still applies unless ?unlock=1).
    if (isMillworkUnlocked(save, urlMillwork) || urlUnlock) {
      startMillworkById(urlMillwork);
    } else {
      startDemo();
    }
  } else {
    startDemo();
  }
  requestAnimationFrame(animate);
}
boot();
