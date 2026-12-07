// Millwright v0.1.0 — pure simulation core (no DOM, no Three.js).
//
// A 3D watermill gear-routing puzzle. The ONE verb: ROUTE THE WATER.
// Each turn the player performs ONE action — ROTATE a gear 90°, PLACE
// or TAKE a gear, open/close a SLUICE, ENGAGE a millstone, or WAIT —
// then the sim advances one tick: water flows through open sluices,
// meshed gears turn, engaged millstones grind when powered. Fill every
// mill order (flour quotas) inside the turn budget, without flooding
// the wheel pit or stalling the wheel.
//
// Every input is a discrete tap (click a cell / keyboard cursor +
// confirm), never a hold, so tap-only playtest tooling can genuinely
// play it (Tide/Cycle lessons). Water levels, gear mesh and the
// pressure gauge show where things ARE (state), never where to act:
// no suggested gear, no flow preview, no next-step oracle (Orbit
// lesson).
//
// Coordinates: grid cells (x east, y south, matching map rows).
//
// Deterministic: millworks are hand-built from fixed definitions;
// the flow/gear/grind rules and the IDA* solver give identical
// results for identical inputs. No Math.random anywhere in the sim.
//
// Water model (deterministic, integer units):
//  - The headrace feeds a millpond (level 0..3, starts at 1). Each
//    tick the pond rises +1 while the drain is shut; while the
//    drain sluice stands open the pond drains -1 (and flood drains
//    -1). A pond already at 3 with the drain shut overflows: flood
//    +1 per tick; flood 3 loses the run ('flood').
//  - Water reaches the wheel only through open sluices: a BFS from
//    the headrace through channels and open sluice cells decides
//    whether the wheel is powered and whether the spillway drains.
//  - Pressure: the wheel delivers supply 2 when powered with the
//    drain shut, supply 1 when the drain also stands open (flow
//    splits), 0 when unpowered. Every engaged millstone that is
//    driven by a powered gear draws 1 pressure; demand over supply
//    stalls the wheel (nothing grinds that tick, stall +1; stall 2
//    loses the run — 'stall').
//  - Gears: any gear adjacent to the powered wheel is powered, and
//    power floods through 4-adjacent gears. A millstone grinds only
//    when an adjacent powered gear's pin axis points AT it (axis NS
//    drives mills above/below, EW drives mills left/right) —
//    rotating a gear re-aims its drive. One shared driver gear can
//    therefore serve two mills only one at a time: sequencing.
//
// Depth systems (seeded at M1, LIVE from M4):
//  (a) Water-pressure economy — headrace flow is finite per tick
//      (supply 2 at most); each powered gear train draws pressure;
//      sluices route flow between channels; overdraw stalls the
//      wheel. Live as a trap from Millwork 2 (engaging two mills
//      with the drain open stalls) and binding in Millwork 3 (three
//      mills, supply 2 — one mill must always wait).
//  (b) Order schedule — every mill posts an order with a deadline
//      in turns; an order unfilled when its deadline turn ends
//      fails the run ('late'). Millworks 1–2 run deadlines one past
//      the budget (no bite — the budget always ends the run first,
//      so 'late' can never mask a 'budget' loss); Millwork 3
//      staggers them (8/10/12) so the grinding order is itself a
//      decision.
// The systems interact (M4): pressure scarcity changes which
// trains can run together; deadlines change which mill gets power
// when. A one-strategy bot (gear-only / sluice-only / greedy /
// deadline-blind / pressure-wasteful) must fail late millworks —
// proven on synthetic boards in the tests.

export const VERSION = '0.3.0';
export const SAVE_KEY = 'millwright-save-v1';

export const TOOLS = ['rotate', 'place', 'take', 'sluice', 'engage', 'wait'];
export const POND_CAP = 3;
export const FLOOD_LOSS = 3;
export const STALL_LOSS = 2;
export const MAX_SUPPLY = 2;

export const SCORE = { clear: 1000, mill: 300, flour: 25, spareTurn: 50 };

export function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------- millworks
// Millworks are authored as ASCII maps so the works read at a glance:
//   '#' stone wall     '.' timber floor   '~' channel
//   'H' headrace       'W' waterwheel     '=' spillway (drain outlet)
//   'M' millstone      '|' gear, pin NS   '-' gear, pin EW
//   'o' empty gear mount
//   's' wheel sluice (shut)   'S' wheel sluice (open)
//   'd' drain sluice (shut)   'D' drain sluice (open)
// parActions is certified by the IDA* solver below (tests/bot.js
// replays it through the public act() hook); budgets sit at
// par + 5 tuned so a random-act bot wins 0/200 on every millwork
// (the anti-slop gate outranks convenience — Windward Ledger M1
// lesson).

const TERRAIN = {
  '#': 'wall', '.': 'floor', '~': 'channel', 'H': 'headrace',
  'W': 'wheel', '=': 'spillway', 'M': 'mill',
  '|': 'gear', '-': 'gear', 'o': 'slot',
  's': 'sluice', 'S': 'sluice', 'd': 'sluice', 'D': 'sluice',
};

export function parseMillwork(def) {
  const rows = def.map.length;
  const cols = def.map[0].length;
  const terrain = [];
  const gears = [];
  const slots = [];
  const sluices = [];
  let wheel = null;
  let headrace = null;
  for (let y = 0; y < rows; y++) {
    if (def.map[y].length !== cols) throw new Error(`millwork ${def.id}: ragged map row ${y}`);
    for (let x = 0; x < cols; x++) {
      const ch = def.map[y][x];
      const t = TERRAIN[ch];
      if (!t) throw new Error(`millwork ${def.id}: unknown map char '${ch}'`);
      terrain.push(t);
      if (ch === '|') gears.push({ x, y, axis: 'NS' });
      if (ch === '-') gears.push({ x, y, axis: 'EW' });
      if (ch === 'o') slots.push({ x, y });
      if (ch === 's') sluices.push({ x, y, role: 'wheel', open: false });
      if (ch === 'S') sluices.push({ x, y, role: 'wheel', open: true });
      if (ch === 'd') sluices.push({ x, y, role: 'drain', open: false });
      if (ch === 'D') sluices.push({ x, y, role: 'drain', open: true });
      if (ch === 'W') wheel = { x, y };
      if (ch === 'H') headrace = { x, y };
    }
  }
  if (!wheel) throw new Error(`millwork ${def.id}: no waterwheel`);
  if (!headrace) throw new Error(`millwork ${def.id}: no headrace`);
  const mills = (def.mills || []).map((m) => {
    if (terrain[m.y * cols + m.x] !== 'mill') {
      throw new Error(`millwork ${def.id}: mill ${m.name} at (${m.x},${m.y}) is not on a millstone cell`);
    }
    return { ...m };
  });
  if (mills.length === 0) throw new Error(`millwork ${def.id}: no mills`);
  return {
    ...def,
    cols,
    rows,
    terrain,
    gears,
    slots,
    sluices,
    wheel,
    headrace,
    mills,
    inventory: def.inventory || 0,
    pondStart: def.pondStart ?? 1,
  };
}

export const MILLWORKS = [
  parseMillwork({
    id: 1,
    name: 'First Light',
    hint: 'The pond stands a third full and the drain sluice stands shut — water in needs water out. The wheel turns three gears to reach the stone, but only the last gear faces her. Open the drain, then the headrace sluice, turn the last gear to face the stone, then tap the millstone herself to engage her, and grind.',
    map: [
      '##########',
      '#H~sW....#',
      '#.~.|-...#',
      '#.d=.-...#',
      '#....M...#',
      '#........#',
      '##########',
    ],
    mills: [{ x: 5, y: 4, quota: 4, deadline: 12, name: 'Millstone' }],
    budget: 11, parActions: 6,
    parPath: [
      { tool: 'sluice', x: 3, y: 1 }, { tool: 'rotate', x: 5, y: 3 },
      { tool: 'engage', x: 5, y: 4 }, { tool: 'sluice', x: 2, y: 3 },
      { tool: 'wait' }, { tool: 'wait' },
    ],
  }),
  parseMillwork({
    id: 2,
    name: 'Two Channels',
    hint: 'Two channels, two sluices, two stones — and one gear that can face only one stone at a time. The drain must stand open or the pond floods; the wheel sluice must stand open or nothing turns.',
    map: [
      '#########',
      '#H~s~W..#',
      '#.~..|..#',
      '#.d=.-M.#',
      '#....M..#',
      '#########',
    ],
    mills: [
      { x: 6, y: 3, quota: 2, deadline: 12, name: 'East Stone' },
      { x: 5, y: 4, quota: 2, deadline: 12, name: 'South Stone' },
    ],
    budget: 11, parActions: 6,
    parPath: [
      { tool: 'sluice', x: 3, y: 1 }, { tool: 'engage', x: 6, y: 3 },
      { tool: 'sluice', x: 2, y: 3 }, { tool: 'rotate', x: 5, y: 3 },
      { tool: 'engage', x: 5, y: 4 }, { tool: 'wait' },
    ],
  }),
  parseMillwork({
    id: 3,
    name: 'Three Mills',
    hint: 'Three stones, one wheel, and only so much pressure — two stones at full pressure, never three. The north stone is due first, then the middle, then the west. Shut the drain for the hard grind, but mind the pond.',
    map: [
      '###########',
      '#H~s~W....#',
      '#.d..|-o..#',
      '#.=..|MM..#',
      '#....M....#',
      '#.........#',
      '###########',
    ],
    mills: [
      { x: 6, y: 3, quota: 2, deadline: 8, name: 'North Stone' },
      { x: 5, y: 4, quota: 2, deadline: 10, name: 'Middle Stone' },
      { x: 7, y: 3, quota: 2, deadline: 12, name: 'West Stone' },
    ],
    inventory: 1,
    budget: 13, parActions: 8,
    parPath: [
      { tool: 'sluice', x: 3, y: 1 }, { tool: 'engage', x: 5, y: 4 },
      { tool: 'sluice', x: 2, y: 2 }, { tool: 'rotate', x: 6, y: 2 },
      { tool: 'engage', x: 6, y: 3 }, { tool: 'place', x: 7, y: 2 },
      { tool: 'engage', x: 7, y: 3 }, { tool: 'wait' },
    ],
  }),
  parseMillwork({
    id: 4,
    name: 'First Shift',
    hint: 'Two stones now, and the east order is the bigger one — the east stone must finish first, or the south stone never gets her turn.',
    map: [
      '##########',
      '#H~s~W...#',
      '#.~..|-..#',
      '#.d=..-M.#',
      '#.....M..#',
      '#........#',
      '##########',
    ],
    mills: [
      { x: 7, y: 3, quota: 4, deadline: 15, name: 'East Stone' },
      { x: 6, y: 4, quota: 3, deadline: 15, name: 'South Stone' },
    ],
    budget: 14, parActions: 9,
    parPath: [
      { tool: 'sluice', x: 3, y: 1 }, { tool: 'engage', x: 7, y: 3 },
      { tool: 'sluice', x: 2, y: 3 }, { tool: 'wait' }, { tool: 'wait' },
      { tool: 'rotate', x: 6, y: 3 }, { tool: 'engage', x: 6, y: 4 }, { tool: 'wait' },
      { tool: 'wait' }
    ],
  }),
  parseMillwork({
    id: 5,
    name: 'Long Reach',
    hint: 'Three stones on one long train — the north stone sits above the third gear, and the train only reaches her when that gear faces up.',
    map: [
      '###########',
      '#H~s~W.M..#',
      '#.~..|--..#',
      '#.d=...-M.#',
      '#......M..#',
      '#.........#',
      '###########',
    ],
    mills: [
      { x: 7, y: 1, quota: 3, deadline: 16, name: 'North Stone' },
      { x: 8, y: 3, quota: 3, deadline: 16, name: 'East Stone' },
      { x: 7, y: 4, quota: 4, deadline: 16, name: 'South Stone' },
    ],
    budget: 15, parActions: 10,
    parPath: [
      { tool: 'sluice', x: 3, y: 1 }, { tool: 'engage', x: 8, y: 3 },
      { tool: 'sluice', x: 2, y: 3 }, { tool: 'rotate', x: 7, y: 2 },
      { tool: 'rotate', x: 7, y: 3 }, { tool: 'engage', x: 7, y: 4 },
      { tool: 'sluice', x: 2, y: 3 }, { tool: 'engage', x: 7, y: 1 }, { tool: 'wait' },
      { tool: 'sluice', x: 2, y: 3 }
    ],
  }),
  parseMillwork({
    id: 6,
    name: 'Three Stones, One Clock',
    hint: 'Three stones, three deadlines, and the middle stone is due first — the order you grind them in is the puzzle now.',
    map: [
      '###########',
      '#H~s~W....#',
      '#.d..|-o..#',
      '#.=..|MM..#',
      '#....M....#',
      '#.........#',
      '###########',
    ],
    mills: [
      { x: 6, y: 3, quota: 5, deadline: 10, name: 'North Stone' },
      { x: 5, y: 4, quota: 2, deadline: 9, name: 'Middle Stone' },
      { x: 7, y: 3, quota: 5, deadline: 13, name: 'West Stone' },
    ],
    inventory: 1,
    budget: 16, parActions: 11,
    parPath: [
      { tool: 'sluice', x: 3, y: 1 }, { tool: 'rotate', x: 6, y: 2 },
      { tool: 'engage', x: 6, y: 3 }, { tool: 'sluice', x: 2, y: 2 },
      { tool: 'place', x: 7, y: 2 }, { tool: 'sluice', x: 2, y: 2 },
      { tool: 'engage', x: 7, y: 3 }, { tool: 'engage', x: 5, y: 4 }, { tool: 'wait' },
      { tool: 'sluice', x: 2, y: 2 }, { tool: 'wait' }
    ],
  }),
  parseMillwork({
    id: 7,
    name: 'Millrace Bend',
    hint: 'The race bends around the yard and the yard stone has no driver at all — a spare gear from the rack is the only way to reach her.',
    map: [
      '###########',
      '#H~~~.....#',
      '#.~.~sW...#',
      '#.d=..-|M.#',
      '#.....Mo..#',
      '#......M..#',
      '#.........#',
      '###########',
    ],
    mills: [
      { x: 8, y: 3, quota: 4, deadline: 14, name: 'East Stone' },
      { x: 6, y: 4, quota: 4, deadline: 10, name: 'Middle Stone' },
      { x: 7, y: 5, quota: 5, deadline: 11, name: 'Yard Stone' },
    ],
    inventory: 1,
    budget: 17, parActions: 12,
    parPath: [
      { tool: 'sluice', x: 5, y: 2 }, { tool: 'sluice', x: 2, y: 3 },
      { tool: 'rotate', x: 6, y: 3 }, { tool: 'engage', x: 6, y: 4 },
      { tool: 'place', x: 7, y: 4 }, { tool: 'engage', x: 7, y: 5 },
      { tool: 'sluice', x: 2, y: 3 }, { tool: 'rotate', x: 7, y: 3 },
      { tool: 'engage', x: 8, y: 3 }, { tool: 'wait' }, { tool: 'wait' },
      { tool: 'sluice', x: 2, y: 3 }
    ],
  }),
  parseMillwork({
    id: 8,
    name: 'Four Hands',
    hint: 'Four stones and one wheel — two can grind at full pressure, never three, and the last stone on the board is due before the budget runs out.',
    map: [
      '###########',
      '#H~s~W....#',
      '#.d..|M...#',
      '#.=..|-M..#',
      '#....|M...#',
      '#....oM...#',
      '#.........#',
      '###########',
    ],
    mills: [
      { x: 6, y: 2, quota: 3, deadline: 10, name: 'North Stone' },
      { x: 7, y: 3, quota: 3, deadline: 6, name: 'East Stone' },
      { x: 6, y: 4, quota: 4, deadline: 14, name: 'Middle Stone' },
      { x: 6, y: 5, quota: 4, deadline: 15, name: 'Low Stone' },
    ],
    inventory: 1,
    budget: 18, parActions: 13,
    parPath: [
      { tool: 'sluice', x: 3, y: 1 }, { tool: 'engage', x: 7, y: 3 },
      { tool: 'sluice', x: 2, y: 2 }, { tool: 'place', x: 5, y: 5 },
      { tool: 'rotate', x: 6, y: 3 }, { tool: 'engage', x: 6, y: 2 },
      { tool: 'rotate', x: 5, y: 5 }, { tool: 'sluice', x: 2, y: 2 },
      { tool: 'engage', x: 6, y: 4 }, { tool: 'engage', x: 6, y: 5 },
      { tool: 'rotate', x: 5, y: 4 }, { tool: 'wait' }, { tool: 'sluice', x: 2, y: 2 }
    ],
  }),
  parseMillwork({
    id: 9,
    name: 'The Long Grind',
    hint: 'The orders are heavy and the deadlines are staggered — grind the due stone first, park the rest, and mind the pond while the wheel turns.',
    map: [
      '############',
      '#H~s~W.....#',
      '#.d..|M....#',
      '#.=..|-M...#',
      '#....|M....#',
      '#....oM....#',
      '#..........#',
      '############',
    ],
    mills: [
      { x: 6, y: 2, quota: 4, deadline: 12, name: 'North Stone' },
      { x: 7, y: 3, quota: 4, deadline: 7, name: 'East Stone' },
      { x: 6, y: 4, quota: 5, deadline: 13, name: 'Middle Stone' },
      { x: 6, y: 5, quota: 4, deadline: 16, name: 'Low Stone' },
    ],
    inventory: 1,
    budget: 19, parActions: 14,
    parPath: [
      { tool: 'sluice', x: 3, y: 1 }, { tool: 'engage', x: 7, y: 3 },
      { tool: 'sluice', x: 2, y: 2 }, { tool: 'rotate', x: 5, y: 2 },
      { tool: 'rotate', x: 5, y: 4 }, { tool: 'engage', x: 6, y: 2 },
      { tool: 'place', x: 5, y: 5 }, { tool: 'engage', x: 6, y: 4 },
      { tool: 'sluice', x: 2, y: 2 }, { tool: 'rotate', x: 5, y: 5 },
      { tool: 'engage', x: 6, y: 5 }, { tool: 'rotate', x: 6, y: 3 }, { tool: 'wait' },
      { tool: 'sluice', x: 2, y: 2 }
    ],
  }),
  parseMillwork({
    id: 10,
    name: 'Spare Hands',
    hint: 'Four stones down a long train, and the low stone waits at the bottom of it all — the spare gear is the last thing you place, not the first.',
    map: [
      '############',
      '#H~~~......#',
      '#.~.~sW....#',
      '#.d=..|M...#',
      '#.....|-M..#',
      '#.....|M...#',
      '#.....oM...#',
      '#..........#',
      '############',
    ],
    mills: [
      { x: 7, y: 3, quota: 5, deadline: 13, name: 'North Stone' },
      { x: 8, y: 4, quota: 4, deadline: 7, name: 'East Stone' },
      { x: 7, y: 5, quota: 4, deadline: 14, name: 'Middle Stone' },
      { x: 7, y: 6, quota: 5, deadline: 17, name: 'Low Stone' },
    ],
    inventory: 1,
    budget: 20, parActions: 15,
    parPath: [
      { tool: 'sluice', x: 5, y: 2 }, { tool: 'engage', x: 8, y: 4 },
      { tool: 'sluice', x: 2, y: 3 }, { tool: 'rotate', x: 6, y: 3 },
      { tool: 'rotate', x: 6, y: 5 }, { tool: 'engage', x: 7, y: 3 },
      { tool: 'place', x: 6, y: 6 }, { tool: 'rotate', x: 6, y: 6 },
      { tool: 'sluice', x: 2, y: 3 }, { tool: 'engage', x: 7, y: 5 },
      { tool: 'engage', x: 7, y: 6 }, { tool: 'rotate', x: 7, y: 4 }, { tool: 'wait' },
      { tool: 'sluice', x: 2, y: 3 }, { tool: 'wait' }
    ],
  }),
  parseMillwork({
    id: 11,
    name: 'The Roving Gear',
    hint: 'No spare on the rack this time — the gear you need is already on the works, driving nothing. Take it, carry it down the train, and set it where the low stone waits.',
    map: [
      '############',
      '#H~s~W.....#',
      '#.d..|M.-..#',
      '#.=..|-M...#',
      '#....|M....#',
      '#....oM....#',
      '#..........#',
      '############',
    ],
    mills: [
      { x: 6, y: 2, quota: 5, deadline: 14, name: 'North Stone' },
      { x: 7, y: 3, quota: 5, deadline: 8, name: 'East Stone' },
      { x: 6, y: 4, quota: 4, deadline: 15, name: 'Middle Stone' },
      { x: 6, y: 5, quota: 5, deadline: 18, name: 'Low Stone' },
    ],
    budget: 21, parActions: 16,
    parPath: [
      { tool: 'sluice', x: 3, y: 1 }, { tool: 'engage', x: 7, y: 3 },
      { tool: 'sluice', x: 2, y: 2 }, { tool: 'rotate', x: 5, y: 2 },
      { tool: 'rotate', x: 5, y: 4 }, { tool: 'take', x: 8, y: 2 }, { tool: 'engage', x: 6, y: 2 },
      { tool: 'place', x: 5, y: 5 }, { tool: 'rotate', x: 5, y: 5 },
      { tool: 'sluice', x: 2, y: 2 }, { tool: 'engage', x: 6, y: 4 },
      { tool: 'engage', x: 6, y: 5 }, { tool: 'rotate', x: 6, y: 3 }, { tool: 'wait' },
      { tool: 'sluice', x: 2, y: 2 }, { tool: 'wait' }
    ],
  }),
  parseMillwork({
    id: 12,
    name: 'The Full Mill',
    hint: 'Two gates on the headrace, four stones, four deadlines — the whole millworks at once. Route like the miller: due first, pressure always, waste nothing.',
    map: [
      '############',
      '#H~s~sW....#',
      '#.d...|M...#',
      '#.=...|-M..#',
      '#.....|M...#',
      '#.....oM...#',
      '#..........#',
      '############',
    ],
    mills: [
      { x: 7, y: 2, quota: 5, deadline: 13, name: 'North Stone' },
      { x: 8, y: 3, quota: 5, deadline: 15, name: 'East Stone' },
      { x: 7, y: 4, quota: 4, deadline: 16, name: 'Middle Stone' },
      { x: 7, y: 5, quota: 5, deadline: 19, name: 'Low Stone' },
    ],
    inventory: 1,
    budget: 22, parActions: 17,
    parPath: [
      { tool: 'sluice', x: 3, y: 1 }, { tool: 'sluice', x: 5, y: 1 },
      { tool: 'engage', x: 8, y: 3 }, { tool: 'sluice', x: 2, y: 2 },
      { tool: 'rotate', x: 6, y: 2 }, { tool: 'rotate', x: 6, y: 4 },
      { tool: 'place', x: 6, y: 5 }, { tool: 'engage', x: 7, y: 2 },
      { tool: 'rotate', x: 7, y: 3 }, { tool: 'rotate', x: 6, y: 5 },
      { tool: 'sluice', x: 2, y: 2 }, { tool: 'engage', x: 7, y: 4 },
      { tool: 'engage', x: 7, y: 5 }, { tool: 'wait' }, { tool: 'wait' },
      { tool: 'sluice', x: 2, y: 2 }, { tool: 'wait' }
    ],
  }),
];

export function millworkById(id) {
  return MILLWORKS.find((m) => m.id === id) || null;
}

// ---------------------------------------------------------------- grid helpers
export function inBounds(board, x, y) {
  return x >= 0 && y >= 0 && x < board.cols && y < board.rows;
}
export function idx(board, x, y) { return y * board.cols + x; }
export function cellXY(board, i) { return { x: i % board.cols, y: Math.floor(i / board.cols) }; }

export const DIRS = [
  { dx: 0, dy: -1, name: 'N' }, { dx: 1, dy: 0, name: 'E' },
  { dx: 0, dy: 1, name: 'S' }, { dx: -1, dy: 0, name: 'W' },
];

function gearAt(gears, x, y) {
  return gears.find((g) => g.x === x && g.y === y) || null;
}
function sluiceAt(sluices, open, x, y) {
  const i = sluices.findIndex((s) => s.x === x && s.y === y);
  return i < 0 ? null : { def: sluices[i], open: open[i] };
}
function millAt(board, x, y) {
  const i = board.mills.findIndex((m) => m.x === x && m.y === y);
  return i < 0 ? null : { def: board.mills[i], index: i };
}

// ---------------------------------------------------------------- runs
function freshGears(board) {
  return board.gears.map((g) => ({ ...g }));
}

export function createRun(board) {
  const run = {
    board,
    gears: freshGears(board),
    sluiceOpen: board.sluices.map((s) => s.open),
    engaged: board.mills.map(() => false),
    flour: board.mills.map(() => 0),
    inventory: board.inventory,
    pond: board.pondStart ?? 1,
    flood: 0,
    stall: 0,
    turn: 0,
    phase: 'playing', // 'playing' | 'won' | 'lost'
    failReason: null, // 'flood' | 'stall' | 'late' | 'budget'
    deniedReason: null,
    lastEvent: null,
    wheelPowered: false,
    supply: 0,
    demand: 0,
    score: 0,
    scoreParts: null,
  };
  refreshDerived(run);
  return run;
}

export function startRun(millworkId) {
  const board = millworkById(millworkId);
  if (!board) return null;
  return createRun(board);
}

// Water reachability: BFS from the headrace through channels and
// open sluice cells. Returns { wheel, spillway } — whether a
// reachable channel cell touches the wheel, and whether the
// spillway is reached.
export function flowState(board, sluiceOpen) {
  const { cols, rows, terrain } = board;
  const seen = new Uint8Array(cols * rows);
  const queue = [];
  const push = (x, y) => {
    if (!inBounds(board, x, y)) return;
    const i = idx(board, x, y);
    if (seen[i]) return;
    const t = terrain[i];
    if (t === 'channel') { seen[i] = 1; queue.push(i); return; }
    // The spillway is a sink: water that reaches it leaves the
    // works. It is marked seen (so it counts as reached) but never
    // expanded from — water must not flow back out of it into a
    // neighbouring channel.
    if (t === 'spillway') { seen[i] = 1; return; }
    if (t === 'sluice') {
      const s = sluiceAt(board.sluices, sluiceOpen, x, y);
      if (s && s.open) { seen[i] = 1; queue.push(i); }
    }
  };
  for (const d of DIRS) push(board.headrace.x + d.dx, board.headrace.y + d.dy);
  for (let q = 0; q < queue.length; q++) {
    const i = queue[q];
    const { x, y } = cellXY(board, i);
    for (const d of DIRS) push(x + d.dx, y + d.dy);
  }
  let wheel = false;
  let spillway = false;
  for (let i = 0; i < seen.length; i++) {
    if (!seen[i]) continue;
    if (terrain[i] === 'spillway') spillway = true;
    const { x, y } = cellXY(board, i);
    for (const d of DIRS) {
      if (x + d.dx === board.wheel.x && y + d.dy === board.wheel.y) wheel = true;
    }
  }
  return { wheel, spillway };
}

// Powered gears: flood fill from the wheel through 4-adjacent
// gears (axis does not gate gear-to-gear mesh — it gates the drive
// to a millstone). Returns a Set of "x,y" keys.
export function poweredGears(board, gears, wheelPowered) {
  const powered = new Set();
  if (!wheelPowered) return powered;
  const queue = [];
  for (const g of gears) {
    if (Math.abs(g.x - board.wheel.x) + Math.abs(g.y - board.wheel.y) === 1) {
      powered.add(`${g.x},${g.y}`);
      queue.push(g);
    }
  }
  for (let q = 0; q < queue.length; q++) {
    const g = queue[q];
    for (const d of DIRS) {
      const n = gearAt(gears, g.x + d.dx, g.y + d.dy);
      if (n && !powered.has(`${n.x},${n.y}`)) {
        powered.add(`${n.x},${n.y}`);
        queue.push(n);
      }
    }
  }
  return powered;
}

// Is mill i driven? An adjacent powered gear whose pin axis points
// at the mill (NS for mills above/below the gear, EW for mills to
// either side).
export function millDriven(board, gears, powered, millIndex) {
  const m = board.mills[millIndex];
  for (const d of DIRS) {
    const g = gearAt(gears, m.x + d.dx, m.y + d.dy);
    if (!g || !powered.has(`${g.x},${g.y}`)) continue;
    // Gear sits in direction d from the mill; it must point back.
    // d points from mill to gear: N means gear is above the mill.
    if ((d.name === 'N' || d.name === 'S') && g.axis === 'NS') return true;
    if ((d.name === 'E' || d.name === 'W') && g.axis === 'EW') return true;
  }
  return false;
}

// The gear at (x,y) drives an engaged mill with an unmet quota —
// rotating or taking it would strand that mill mid-order ('clash').
function gearClash(board, gears, powered, engaged, flour, x, y) {
  const g = gearAt(gears, x, y);
  if (!g) return false;
  for (let i = 0; i < board.mills.length; i++) {
    if (!engaged[i] || flour[i] >= board.mills[i].quota) continue;
    const m = board.mills[i];
    if (Math.abs(m.x - x) + Math.abs(m.y - y) !== 1) continue;
    const d = m.x === x ? (m.y < y ? 'N' : 'S') : (m.x < x ? 'W' : 'E');
    if ((d === 'N' || d === 'S') && g.axis === 'NS') return true;
    if ((d === 'E' || d === 'W') && g.axis === 'EW') return true;
  }
  return false;
}

function refreshDerived(run) {
  const flow = flowState(run.board, run.sluiceOpen);
  run.wheelPowered = flow.wheel;
  run.supply = flow.wheel ? (flow.spillway ? 1 : (run.board.maxSupply ?? MAX_SUPPLY)) : 0;
  const powered = poweredGears(run.board, run.gears, run.wheelPowered);
  let demand = 0;
  for (let i = 0; i < run.board.mills.length; i++) {
    if (run.engaged[i] && run.flour[i] < run.board.mills[i].quota
      && millDriven(run.board, run.gears, powered, i)) demand++;
  }
  run.demand = demand;
}

export function finishScore(run) {
  const millsDone = run.flour.filter((f, i) => f >= run.board.mills[i].quota).length;
  const flourTotal = run.flour.reduce((a, b) => a + b, 0);
  if (run.phase === 'won') {
    const spare = Math.max(0, run.board.budget - run.turn) * SCORE.spareTurn;
    run.scoreParts = {
      clear: SCORE.clear,
      mills: millsDone * SCORE.mill,
      flour: flourTotal * SCORE.flour,
      spare,
    };
    run.score = SCORE.clear + millsDone * SCORE.mill + flourTotal * SCORE.flour + spare;
  } else {
    run.scoreParts = { mills: millsDone * SCORE.mill, flour: flourTotal * SCORE.flour };
    run.score = millsDone * SCORE.mill + flourTotal * SCORE.flour;
  }
  return run.score;
}

// Clear ranks by turns vs solver par: S ≤ par+1, A ≤ par+4, B otherwise.
export function rankFor(run) {
  if (run.phase !== 'won') return null;
  if (run.turn <= run.board.parActions + 1) return 'S';
  if (run.turn <= run.board.parActions + 4) return 'A';
  return 'B';
}

// ---------------------------------------------------------------- tick
// One deterministic tick after the player's action. Mutates the run;
// returns the tick report (ground flour, stall/flood movement).
function tick(run) {
  const flow = flowState(run.board, run.sluiceOpen);
  run.wheelPowered = flow.wheel;
  // Pond: drain open drains it (and the flood); shut, it rises and
  // overflows into flood at the cap.
  if (flow.spillway) {
    run.pond = Math.max(0, run.pond - 1);
    run.flood = Math.max(0, run.flood - 1);
  } else {
    run.pond += 1;
    if (run.pond > POND_CAP) {
      run.pond = POND_CAP;
      run.flood += 1;
    }
  }
  run.supply = flow.wheel ? (flow.spillway ? 1 : (run.board.maxSupply ?? MAX_SUPPLY)) : 0;
  const powered = poweredGears(run.board, run.gears, run.wheelPowered);
  const grinding = [];
  let demand = 0;
  for (let i = 0; i < run.board.mills.length; i++) {
    if (run.engaged[i] && run.flour[i] < run.board.mills[i].quota
      && millDriven(run.board, run.gears, powered, i)) {
      demand++;
      grinding.push(i);
    }
  }
  run.demand = demand;
  let stalled = false;
  if (run.wheelPowered && demand > run.supply) {
    run.stall += 1;
    stalled = true;
  } else if (run.wheelPowered) {
    for (const i of grinding) run.flour[i] += 1;
  }
  return { wheel: flow.wheel, spillway: flow.spillway, stalled, ground: grinding.map((i) => ({ mill: i, flour: run.flour[i] })) };
}

// ---------------------------------------------------------------- actions
// Denial reasons (named, free, never silent):
//  'offboard' 'badcell' 'none' 'badtool'
//  rotate: 'nogear' 'clash'
//  place: 'empty' (no spare gear) 'occupied' (not an empty mount)
//  take: 'nogear' 'clash'
//  sluice: 'nosluice' 'flooded' (opening a wheel sluice at flood >= 2)
//  engage: 'nomill' 'done' (order already filled) 'nowater' (wheel
//    unpowered) 'nopower' (wheel powered, no adjacent powered gear)
//    'nofacing' (an adjacent powered gear exists but its pin axis
//    does not point at the millstone)
export function rotateDenial(board, gears, powered, engaged, flour, x, y) {
  if (!inBounds(board, x, y)) return 'offboard';
  if (!gearAt(gears, x, y)) return 'nogear';
  if (gearClash(board, gears, powered, engaged, flour, x, y)) return 'clash';
  return null;
}

export function placeDenial(board, gears, slots, inventory, x, y) {
  if (!inBounds(board, x, y)) return 'offboard';
  if (!slots.some((s) => s.x === x && s.y === y)) return 'occupied';
  if (gearAt(gears, x, y)) return 'occupied';
  if (inventory <= 0) return 'empty';
  return null;
}

export function takeDenial(board, gears, powered, engaged, flour, x, y) {
  if (!inBounds(board, x, y)) return 'offboard';
  if (!gearAt(gears, x, y)) return 'nogear';
  if (gearClash(board, gears, powered, engaged, flour, x, y)) return 'clash';
  return null;
}

export function sluiceDenial(board, sluices, sluiceOpen, flood, x, y) {
  if (!inBounds(board, x, y)) return 'offboard';
  const s = sluiceAt(sluices, sluiceOpen, x, y);
  if (!s) return 'nosluice';
  if (!s.open && s.def.role === 'wheel' && flood >= FLOOD_LOSS - 1) return 'flooded';
  return null;
}

export function engageDenial(board, gears, powered, engaged, flour, wheelPowered, x, y) {
  if (!inBounds(board, x, y)) return 'offboard';
  const m = millAt(board, x, y);
  if (!m) return 'nomill';
  if (engaged[m.index]) return null; // toggling off is always legal
  if (flour[m.index] >= m.def.quota) return 'done';
  if (!wheelPowered) return 'nowater';
  if (!millDriven(board, gears, powered, m.index)) {
    // A powered gear stands next to the stone but faces away,
    // or no powered gear reaches it at all — different faults,
    // different names (M1 carry-over: the split matters for the
    // player's next move).
    const adjacentPowered = DIRS.some((d) => {
      const g = gearAt(gears, m.def.x + d.dx, m.def.y + d.dy);
      return g && powered.has(`${g.x},${g.y}`);
    });
    return adjacentPowered ? 'nofacing' : 'nopower';
  }
  return null;
}

function poweredSetFor(run) {
  return poweredGears(run.board, run.gears, run.wheelPowered);
}

// Apply one action's direct effect (no tick). Assumes legality was
// checked. Returns the event kind.
function applyAction(run, tool, x, y) {
  if (tool === 'rotate') {
    const g = gearAt(run.gears, x, y);
    g.axis = g.axis === 'NS' ? 'EW' : 'NS';
    return 'rotate';
  }
  if (tool === 'place') {
    run.gears.push({ x, y, axis: 'NS' });
    run.inventory -= 1;
    return 'place';
  }
  if (tool === 'take') {
    const i = run.gears.findIndex((g) => g.x === x && g.y === y);
    run.gears.splice(i, 1);
    run.inventory += 1;
    return 'take';
  }
  if (tool === 'sluice') {
    const i = run.board.sluices.findIndex((s) => s.x === x && s.y === y);
    run.sluiceOpen[i] = !run.sluiceOpen[i];
    return run.sluiceOpen[i] ? 'sluiceOpen' : 'sluiceShut';
  }
  if (tool === 'engage') {
    const m = millAt(run.board, x, y);
    run.engaged[m.index] = !run.engaged[m.index];
    return run.engaged[m.index] ? 'engage' : 'disengage';
  }
  return 'wait';
}

// One player action, then the sim advances one tick.
//  - A successful action consumes the turn; denied actions cost 0,
//    change nothing, and NAME the reason (run.deniedReason).
//  - After the tick: flood 3 or stall 2 loses first (the works are
//    ruined even on a winning tick); then all quotas met wins;
//    then a missed deadline loses ('late'); then the spent budget
//    loses ('budget').
// Returns true when the action happened.
export function act(run, tool, x, y) {
  run.deniedReason = null;
  run.lastEvent = null;
  if (run.phase !== 'playing') { run.deniedReason = 'none'; return false; }
  if (!TOOLS.includes(tool)) { run.deniedReason = 'badtool'; return false; }
  if (tool !== 'wait') {
    if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) {
      run.deniedReason = 'badcell'; return false;
    }
  }
  const board = run.board;
  const powered = poweredSetFor(run);
  let denial = null;
  if (tool === 'rotate') denial = rotateDenial(board, run.gears, powered, run.engaged, run.flour, x, y);
  else if (tool === 'place') denial = placeDenial(board, run.gears, board.slots, run.inventory, x, y);
  else if (tool === 'take') denial = takeDenial(board, run.gears, powered, run.engaged, run.flour, x, y);
  else if (tool === 'sluice') denial = sluiceDenial(board, board.sluices, run.sluiceOpen, run.flood, x, y);
  else if (tool === 'engage') denial = engageDenial(board, run.gears, powered, run.engaged, run.flour, run.wheelPowered, x, y);
  if (denial) { run.deniedReason = denial; return false; }

  const kind = applyAction(run, tool, x, y);
  run.turn += 1;

  const res = tick(run);
  run.lastEvent = {
    kind, tool, x: tool === 'wait' ? null : x, y: tool === 'wait' ? null : y,
    wheel: res.wheel, spillway: res.spillway,
    supply: run.supply, demand: run.demand,
    stalled: res.stalled, pond: run.pond, flood: run.flood, stall: run.stall,
    ground: res.ground,
  };
  refreshDerived(run);

  if (run.flood >= FLOOD_LOSS) {
    run.phase = 'lost';
    run.failReason = 'flood';
    finishScore(run);
  } else if (run.stall >= STALL_LOSS) {
    run.phase = 'lost';
    run.failReason = 'stall';
    finishScore(run);
  } else if (run.board.mills.every((m, i) => run.flour[i] >= m.quota)) {
    run.phase = 'won';
    finishScore(run);
  } else if (run.board.mills.some((m, i) => run.turn >= m.deadline && run.flour[i] < m.quota)) {
    run.phase = 'lost';
    run.failReason = 'late';
    finishScore(run);
  } else if (run.turn >= board.budget) {
    run.phase = 'lost';
    run.failReason = 'budget';
    finishScore(run);
  } else {
    finishScore(run);
  }
  return true;
}

// Deep-copy a run (bots and the UI demo replay use it to try
// candidate actions without touching the live run).
export function cloneRun(run) {
  const c = createRun(run.board);
  c.gears = run.gears.map((g) => ({ ...g }));
  c.sluiceOpen = [...run.sluiceOpen];
  c.engaged = [...run.engaged];
  c.flour = [...run.flour];
  c.inventory = run.inventory;
  c.pond = run.pond;
  c.flood = run.flood;
  c.stall = run.stall;
  c.turn = run.turn;
  c.phase = run.phase;
  c.failReason = run.failReason;
  c.deniedReason = run.deniedReason;
  c.lastEvent = run.lastEvent ? { ...run.lastEvent, ground: [...(run.lastEvent.ground || [])] } : null;
  c.wheelPowered = run.wheelPowered;
  c.supply = run.supply;
  c.demand = run.demand;
  c.score = run.score;
  c.scoreParts = run.scoreParts ? { ...run.scoreParts } : null;
  return c;
}

// Every action the player could legally take right now (state, not
// advice — used by bots and the solver's action filter).
export function legalActions(board, run) {
  const out = [];
  const powered = poweredGears(board, run.gears, run.wheelPowered);
  for (let y = 0; y < board.rows; y++) {
    for (let x = 0; x < board.cols; x++) {
      if (!rotateDenial(board, run.gears, powered, run.engaged, run.flour, x, y)) out.push({ tool: 'rotate', x, y });
      if (!placeDenial(board, run.gears, board.slots, run.inventory, x, y)) out.push({ tool: 'place', x, y });
      if (!takeDenial(board, run.gears, powered, run.engaged, run.flour, x, y)) out.push({ tool: 'take', x, y });
      if (!sluiceDenial(board, board.sluices, run.sluiceOpen, run.flood, x, y)) out.push({ tool: 'sluice', x, y });
      if (!engageDenial(board, run.gears, powered, run.engaged, run.flour, run.wheelPowered, x, y)) out.push({ tool: 'engage', x, y });
    }
  }
  out.push({ tool: 'wait' });
  return out;
}

// ---------------------------------------------------------------- solver
// Exact minimum-turn solver: iterative-deepening DFS (IDA*) over
// (gears + axes, sluice states, engagement, flour, inventory,
// pond, flood, stall, turn) with every successful act() costing 1
// (denied acts are no-ops and never solver moves). Certifies each
// millwork's par under the FULL rules (pond/flood, pressure/stall,
// deadlines modeled exactly as act() applies them). IDA* with a
// transposition table (hash -> max remaining depth already
// explored) keeps memory bounded; the first solution found at the
// shallowest depth limit is optimal. Deepening starts at an
// admissible lower bound instead of 1 — exact, since the bound
// never overestimates.
//
// Lower bound (admissible): max(ceil(flour still owed / most flour
// any one tick can grind), mills still owed that are not yet
// engaged). One tick grinds at most min(MAX_SUPPLY, mill count)
// flour; every owed mill needs its own engage action on its own
// turn, and the winning turn cannot come before the last of those
// turns. Setup the solver cannot see (rotations, placements,
// sluice moves) can only raise the true cost.
//
// Move pruning keeps the search complete for the par claim:
//  - rotate: gears adjacent to a mill with an unmet quota, or in
//    the train feeding one (any placed gear — the train is small).
//  - place: mounts adjacent to a gear, the wheel, or a mill.
//  - take: gears not currently driving an engaged mill (the clash
//    rule already bars the rest); repositioning a train gear can
//    only help if a mount waits, so takes are offered only while
//    a mount stands empty and inventory is short.
//  - sluice: every sluice.
//  - engage: mills with unmet quota (engage a filled mill, or
//    disengage a filled mill, is pointless); disengage an engaged
//    owed mill only while the wheel is overdrawn (stall relief)
//    or while it blocks a needed rotation (clash relief).
//  - wait: always (grinding needs ticks).
//
// Options (bot gates):
//  { onlyGear: true }   — rotate/place/take/wait only (no sluice, no engage)
//  { onlySluice: true } — sluice/wait only
//  { ignorePressure: true } — solve as if supply were unbounded
//  { ignoreDeadlines: true } — solve as if deadlines were the budget
//  { maxStates: n }     — node cap (returns null past it)
//
// Returns { actions, path } where path is a list of {tool, x, y},
// or null if unsolvable within the budget.

function hashState(board, gears, sluiceOpen, engaged, flour, inventory, pond, flood, stall, turn) {
  const gearBits = gears.map((g) => `${g.x},${g.y}${g.axis === 'NS' ? '|' : '-'}`).sort().join(';');
  return [
    gearBits,
    sluiceOpen.map((o) => (o ? '1' : '0')).join(''),
    engaged.map((e) => (e ? '1' : '0')).join(''),
    flour.join(','),
    inventory, pond, flood, stall, turn,
  ].join('|');
}

function lowerBound(board, run) {
  let owed = 0;
  let unengaged = 0;
  for (let i = 0; i < board.mills.length; i++) {
    const left = board.mills[i].quota - run.flour[i];
    if (left > 0) {
      owed += left;
      if (!run.engaged[i]) unengaged++;
    }
  }
  if (owed === 0) return 0;
  const maxPerTick = Math.min(board.maxSupply ?? MAX_SUPPLY, board.mills.length);
  return Math.max(Math.ceil(owed / maxPerTick), unengaged);
}

function solverMoves(board, run, opts) {
  const moves = [];
  const seenMove = new Set();
  const push = (tool, x, y, prio) => {
    const k = tool + ':' + (x ?? '') + ',' + (y ?? '');
    if (!seenMove.has(k)) { seenMove.add(k); moves.push({ tool, x, y, prio }); }
  };
  const powered = poweredGears(board, run.gears, run.wheelPowered);
  const owedMills = board.mills.map((m, i) => run.flour[i] < m.quota);
  const anyOwed = owedMills.some(Boolean);
  if (!opts.onlySluice) {
    // Rotates: every placed gear can re-aim a drive.
    for (const g of run.gears) {
      if (!rotateDenial(board, run.gears, powered, run.engaged, run.flour, g.x, g.y)) {
        const nearOwedMill = board.mills.some((m, i) => owedMills[i]
          && Math.abs(m.x - g.x) + Math.abs(m.y - g.y) === 1);
        push('rotate', g.x, g.y, nearOwedMill ? 1 : 4);
      }
    }
    // Places: mounts next to the train or a mill.
    if (run.inventory > 0) {
      for (const s of board.slots) {
        if (gearAt(run.gears, s.x, s.y)) continue;
        const near = gearAt(run.gears, s.x + 1, s.y) || gearAt(run.gears, s.x - 1, s.y)
          || gearAt(run.gears, s.x, s.y + 1) || gearAt(run.gears, s.x, s.y - 1)
          || board.mills.some((m) => Math.abs(m.x - s.x) + Math.abs(m.y - s.y) === 1);
        if (near) push('place', s.x, s.y, 1);
      }
    }
    // Takes: only while a mount stands empty (a reposition could
    // matter) and the gear is not the sole driver of an owed mill.
    const emptyMount = board.slots.some((s) => !gearAt(run.gears, s.x, s.y));
    if (emptyMount) {
      for (const g of run.gears) {
        if (!takeDenial(board, run.gears, powered, run.engaged, run.flour, g.x, g.y)) {
          push('take', g.x, g.y, 6);
        }
      }
    }
    // Engages: owed mills only; disengage only for stall/clash relief.
    for (let i = 0; i < board.mills.length; i++) {
      if (!owedMills[i]) continue;
      const m = board.mills[i];
      if (!run.engaged[i]) {
        if (!engageDenial(board, run.gears, powered, run.engaged, run.flour, run.wheelPowered, m.x, m.y)) {
          push('engage', m.x, m.y, 0);
        }
      } else if (run.demand > run.supply || gearClash(board, run.gears, powered, run.engaged, run.flour, m.x, m.y)) {
        push('engage', m.x, m.y, 5); // disengage
      }
    }
  }
  if (!opts.onlyGear) {
    for (const s of board.sluices) {
      if (!sluiceDenial(board, board.sluices, run.sluiceOpen, run.flood, s.x, s.y)) {
        push('sluice', s.x, s.y, s.open ? 3 : 1);
      }
    }
  }
  if (anyOwed) push('wait', undefined, undefined, 2);
  moves.sort((a, b) => a.prio - b.prio);
  return moves.map(({ tool, x, y }) => ({ tool, x, y }));
}

function solveFromState(board, start, maxTurns, opts = {}) {
  const maxNodes = opts.maxStates ?? 4000000;
  const simBoard = opts.ignoreDeadlines
    ? { ...board, mills: board.mills.map((m) => ({ ...m, deadline: board.budget })) }
    : board;
  const simBoard2 = opts.ignorePressure ? { ...simBoard, maxSupply: 99 } : simBoard;
  const sim = simBoard2;

  if (sim.mills.every((m, i) => start.flour[i] >= m.quota)) {
    return { actions: 0, path: [] };
  }
  const tt = new Map();
  let nodes = 0;
  let capped = false;

  function cloneRun(s) {
    return {
      board: sim,
      gears: s.gears.map((g) => ({ ...g })),
      sluiceOpen: [...s.sluiceOpen],
      engaged: [...s.engaged],
      flour: [...s.flour],
      inventory: s.inventory,
      pond: s.pond,
      flood: s.flood,
      stall: s.stall,
      turn: s.turn,
      phase: 'playing',
      failReason: null,
      deniedReason: null,
      lastEvent: null,
      wheelPowered: s.wheelPowered,
      supply: s.supply,
      demand: s.demand,
      score: 0,
      scoreParts: null,
    };
  }

  // Child ordering: most flour ground first, then most mills
  // grinding, then wheel on, then pond low.
  function childScore(r) {
    const flour = r.flour.reduce((a, b) => a + b, 0);
    return -(flour * 10 + (r.wheelPowered ? 2 : 0) - r.flood * 3 - r.pond);
  }

  function dfs(s, g, limit, path) {
    if (g >= limit || capped) return false;
    // Admissible prune: even at full grind rate the owed flour
    // cannot land in the turns left.
    const lb = lowerBound(sim, s);
    if (g + lb > limit) return false;
    const moves = solverMoves(sim, s, opts);
    const children = [];
    for (const mv of moves) {
      const child = cloneRun(s);
      const ok = act(child, mv.tool, mv.x, mv.y);
      if (!ok) continue;
      nodes += 1;
      if (nodes > maxNodes) { capped = true; return false; }
      if (child.phase === 'lost') continue;
      children.push({ mv, child, score: childScore(child) });
    }
    children.sort((a, b) => a.score - b.score);
    for (const c of children) {
      const remaining = limit - (g + 1);
      const key = hashState(sim, c.child.gears, c.child.sluiceOpen, c.child.engaged,
        c.child.flour, c.child.inventory, c.child.pond, c.child.flood, c.child.stall, c.child.turn);
      const explored = tt.get(key);
      if (explored !== undefined && explored >= remaining) continue;
      path.push(c.mv);
      if (c.child.phase === 'won') return true;
      if (dfs(c.child, g + 1, limit, path)) return true;
      path.pop();
      tt.set(key, remaining);
    }
    return false;
  }

  // The tick inside act() reads board.maxSupply, which the relaxed
  // board widens to 99 for ignorePressure; the bound widens with
  // it — the search stays exact for the relaxed problem (a
  // one-strategy screen, not a par claim).
  const lb0 = lowerBound(sim, start);
  for (let limit = Math.max(1, lb0); limit <= maxTurns; limit++) {
    const path = [];
    if (dfs(start, 0, limit, path)) {
      return { actions: path.length, path: [...path] };
    }
    if (capped) return null;
  }
  return null;
}

export function solve(board, opts = {}) {
  const start = createRun(board);
  return solveFromState(board, start, board.budget, opts);
}

export function solveFrom(run, opts = {}) {
  if (run.phase !== 'playing') return null;
  const start = {
    gears: run.gears.map((g) => ({ ...g })),
    sluiceOpen: [...run.sluiceOpen],
    engaged: [...run.engaged],
    flour: [...run.flour],
    inventory: run.inventory,
    pond: run.pond,
    flood: run.flood,
    stall: run.stall,
    turn: run.turn,
    wheelPowered: run.wheelPowered,
    supply: run.supply,
    demand: run.demand,
  };
  return solveFromState(run.board, start, run.board.budget - run.turn, opts);
}

// ---------------------------------------------------------------- save
export function defaultSave() {
  return {
    version: 1,
    unlocked: 1,
    best: {},
    settings: {
      volume: 0.8,
      shake: 100,
      music: true,
      sfx: true,
      muted: false,
      flash: true,
      textSize: 'normal',
      contrast: false,
    },
  };
}

export function serializeSave(save) {
  return JSON.stringify(save);
}

export function parseSave(text) {
  const base = defaultSave();
  try {
    const data = JSON.parse(text);
    if (!data || typeof data !== 'object') return base;
    if (typeof data.unlocked === 'number') base.unlocked = clamp(Math.floor(data.unlocked), 1, MILLWORKS.length);
    if (data.best && typeof data.best === 'object') {
      for (const [k, v] of Object.entries(data.best)) {
        if (v && typeof v.score === 'number') {
          base.best[k] = {
            score: v.score,
            turns: typeof v.turns === 'number' ? v.turns : 0,
            rank: ['S', 'A', 'B'].includes(v.rank) ? v.rank : null,
          };
        }
      }
    }
    if (data.settings && typeof data.settings === 'object') {
      Object.assign(base.settings, data.settings);
    }
    return base;
  } catch {
    return base;
  }
}

export function recordBest(save, millworkId, result) {
  const prev = save.best[millworkId];
  if (!prev || result.score > prev.score) {
    save.best[millworkId] = { score: result.score, turns: result.turns || 0, rank: result.rank || null };
  }
  if (result.won) {
    save.unlocked = Math.max(save.unlocked, Math.min(MILLWORKS.length, millworkId + 1));
  }
  return save;
}

export function isMillworkUnlocked(save, millworkId) {
  return millworkId <= (save.unlocked || 1);
}

// ---------------------------------------------------------------- feedback tiers
export const FEEDBACK_TIERS = {
  small: { trauma: [0.10, 0.20], hitStop: 0 },
  medium: { trauma: [0.30, 0.50], hitStop: 0.05 },
  large: { trauma: [0.70, 1.00], hitStop: 0.12 },
};
export const FEEDBACK = {
  rotate: { tier: 'small', trauma: 0.12, hitStop: 0, sfx: 'rotate', particles: 8, flash: 0 },
  place: { tier: 'small', trauma: 0.14, hitStop: 0, sfx: 'place', particles: 10, flash: 0 },
  take: { tier: 'small', trauma: 0.12, hitStop: 0, sfx: 'take', particles: 8, flash: 0 },
  sluiceOpen: { tier: 'medium', trauma: 0.30, hitStop: 0.05, sfx: 'sluice', particles: 20, flash: 0.05 },
  sluiceShut: { tier: 'small', trauma: 0.16, hitStop: 0, sfx: 'sluice', particles: 8, flash: 0 },
  engage: { tier: 'small', trauma: 0.14, hitStop: 0, sfx: 'engage', particles: 10, flash: 0.05 },
  disengage: { tier: 'small', trauma: 0.10, hitStop: 0, sfx: 'disengage', particles: 6, flash: 0 },
  wait: { tier: 'small', trauma: 0.10, hitStop: 0, sfx: 'wait', particles: 4, flash: 0 },
  grind: { tier: 'small', trauma: 0.10, hitStop: 0, sfx: 'grind', particles: 12, flash: 0 },
  order: { tier: 'small', trauma: 0.12, hitStop: 0, sfx: 'order', particles: 14, flash: 0.05 },
  denied: { tier: 'small', trauma: 0.16, hitStop: 0, sfx: 'denied', particles: 6, flash: 0 },
  flood: { tier: 'medium', trauma: 0.40, hitStop: 0.05, sfx: 'flood', particles: 24, flash: 0.12 },
  stall: { tier: 'medium', trauma: 0.36, hitStop: 0.05, sfx: 'stall', particles: 18, flash: 0.10 },
  late: { tier: 'large', trauma: 0.8, hitStop: 0.12, sfx: 'late', particles: 40, flash: 0.2 },
  clear: { tier: 'large', trauma: 0.70, hitStop: 0.12, sfx: 'clear', particles: 50, flash: 0.2 },
  fail: { tier: 'large', trauma: 0.8, hitStop: 0.12, sfx: 'fail', particles: 40, flash: 0.25 },
  restart: { tier: 'small', trauma: 0.10, hitStop: 0, sfx: 'restart', particles: 6, flash: 0 },
};
