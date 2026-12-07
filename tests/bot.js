// Millwright v0.1.0 — bot harness (anti-slop gates).
// Run: node tests/bot.js
//
// Gates:
//  - Decision bot (exact IDA* solver over gears + sluices +
//    engagement + flour + pond/flood/stall + turn, replayed
//    through the public act() hook) clears every millwork within
//    budget, in exactly parActions.
//  - No-input bot loses every millwork: waiting forever floods
//    the pit by turn 5 (the pond rises with the drain shut).
//  - Greedy myopic bot loses every millwork: it takes the action
//    that grinds the most flour THIS tick, so it opens the
//    headrace before the drain, grinds while the pond floods, and
//    never opens the drain (M1: flood; M2/M3: it flip-flops the
//    drain and never rotates the gear — budget).
//  - Spam bots lose every millwork: always rotate / always sluice
//    / always engage the first legal cell in scan order, forever.
//  - Random-act bot (uniform random legal act each turn, 200 seeds
//    per millwork) wins 0/200 on every millwork: budgets sit at
//    par+5 so flailing spends the turns before luck can route
//    every sluice, mesh every gear and grind every order.
//  - M1 depth gates: gear-only / sluice-only solvers find no clear
//    on any millwork; the pressure-blind eager bot (engage
//    everything as soon as it is driven) stalls out on Millwork 3.
import {
  MILLWORKS, createRun, act, solve, legalActions, cloneRun, mulberry32,
} from '../physics.js';

let failed = 0;
function check(name, cond, extra) {
  if (cond) console.log('  PASS ' + name);
  else { failed++; console.error('  FAIL ' + name + (extra !== undefined ? ' — ' + extra : '')); }
}

const GUARD = 10000;

function playBot(board, choose) {
  const run = createRun(board);
  let guard = 0;
  while (run.phase === 'playing' && guard++ < GUARD) {
    const move = choose(run);
    if (!move) break;
    if (!act(run, move.tool, move.x, move.y)) break; // bot bug: illegal move
  }
  return run;
}

// Greedy myopic: maximise flour ground THIS tick; ties broken by
// mills grinding, wheel powered, mills engaged, then by a fixed
// tool priority — WAIT first. A flour-now player never spends a
// turn on water management while grinding works, so it opens the
// headrace before the drain, grinds while the pond floods, and
// never opens the drain (M1: flood; M2/M3: it waits while the
// pond floods — budget). It cannot see setup moves or the pond —
// a one-strategy player.
const GREEDY_PRIORITY = { wait: 0, engage: 1, rotate: 2, place: 3, take: 4, sluice: 5 };
function greedyBot(run) {
  const legal = legalActions(run.board, run);
  const before = run.flour.reduce((a, b) => a + b, 0);
  let best = null;
  let bestKey = null;
  for (const a of legal) {
    const c = cloneRun(run);
    if (!act(c, a.tool, a.x, a.y)) continue;
    const flour = c.flour.reduce((x, y) => x + y, 0) - before;
    const key = [flour, c.lastEvent ? c.lastEvent.ground.length : 0, c.wheelPowered ? 1 : 0,
      c.engaged.filter(Boolean).length, -GREEDY_PRIORITY[a.tool]];
    let better = !bestKey;
    if (bestKey) {
      for (let i = 0; i < key.length; i++) {
        if (key[i] !== bestKey[i]) { better = key[i] > bestKey[i]; break; }
      }
    }
    if (better) { best = a; bestKey = key; }
  }
  return best;
}

// Spam: first legal action of one tool in scan order, forever
// (falls back to wait so the run always advances).
function spamBot(tool) {
  return (run) => legalActions(run.board, run).find((a) => a.tool === tool) || { tool: 'wait' };
}

// No-input: wait every turn.
function waitBot() {
  return { tool: 'wait' };
}

// Pressure-blind eager bot (factory — it remembers which gears it
// has already turned): get everything ready, then run everything
// at once — open the drain, open the wheel sluice, rotate each
// gear at most once (toward an unengaged owed mill it does not yet
// drive), place the spare gear, then engage every driven mill as
// soon as it can. It never counts pressure: on Millwork 3 it
// engages the North and West stones together at supply 1, stalls
// twice, and loses. (Engage is a toggle — it only ever engages
// mills that are not yet engaged.)
function eagerBotFactory() {
  const rotated = new Set();
  return (run) => {
    const legal = legalActions(run.board, run);
    const board = run.board;
    const drain = board.sluices.find((s) => s.role === 'drain');
    if (drain && !run.sluiceOpen[board.sluices.indexOf(drain)]) {
      return { tool: 'sluice', x: drain.x, y: drain.y };
    }
    const wheel = board.sluices.find((s) => s.role === 'wheel');
    if (wheel && !run.sluiceOpen[board.sluices.indexOf(wheel)]) {
      return { tool: 'sluice', x: wheel.x, y: wheel.y };
    }
    const drives = (g, m) => Math.abs(m.x - g.x) + Math.abs(m.y - g.y) === 1
      && ((m.y !== g.y && g.axis === 'NS') || (m.x !== g.x && g.axis === 'EW'));
    const rot = legal.find((a) => {
      if (a.tool !== 'rotate' || rotated.has(`${a.x},${a.y}`)) return false;
      const g = run.gears.find((gg) => gg.x === a.x && gg.y === a.y);
      if (!g) return false;
      return board.mills.some((m, i) => run.flour[i] < m.quota && !run.engaged[i] && !drives(g, m)
        && Math.abs(m.x - g.x) + Math.abs(m.y - g.y) === 1);
    });
    if (rot) { rotated.add(`${rot.x},${rot.y}`); return rot; }
    const place = legal.find((a) => a.tool === 'place');
    if (place) return place;
    const engage = legal.find((a) => a.tool === 'engage'
      && board.mills.some((m, i) => m.x === a.x && m.y === a.y && !run.engaged[i]));
    if (engage) return engage;
    return { tool: 'wait' };
  };
}

// Random: uniform random legal act (seeded).
function randomBot(seed) {
  const rng = mulberry32(seed);
  return (run) => {
    const legal = legalActions(run.board, run);
    if (!legal.length) return null;
    return legal[Math.floor(rng() * legal.length)];
  };
}

for (const board of MILLWORKS) {
  // Decision bot: solver path through public act().
  const t0 = Date.now();
  const sol = solve(board);
  const run = createRun(board);
  let ok = !!sol;
  if (sol) for (const m of sol.path) { if (!act(run, m.tool, m.x, m.y)) ok = false; }
  check(`M${board.id} decision bot clears at exactly par ${board.parActions}`,
    ok && sol.actions === board.parActions && run.phase === 'won' && run.turn === board.parActions,
    `phase=${run.phase} turn=${run.turn} (${Date.now() - t0}ms)`);

  const g = playBot(board, greedyBot);
  check(`M${board.id} greedy myopic bot loses`, g.phase === 'lost', `${g.phase}/${g.failReason}`);

  const sr = playBot(board, spamBot('rotate'));
  check(`M${board.id} spam-rotate bot loses`, sr.phase === 'lost', `${sr.phase}/${sr.failReason}`);

  const ss = playBot(board, spamBot('sluice'));
  check(`M${board.id} spam-sluice bot loses`, ss.phase === 'lost', `${ss.phase}/${ss.failReason}`);

  const se = playBot(board, spamBot('engage'));
  check(`M${board.id} spam-engage bot loses`, se.phase === 'lost', `${se.phase}/${se.failReason}`);

  const w = playBot(board, waitBot);
  check(`M${board.id} no-input (wait) bot loses`, w.phase === 'lost', `${w.phase}/${w.failReason}`);

  let wins = 0;
  for (let seed = 1; seed <= 200; seed++) {
    const r = playBot(board, randomBot(seed * 7919 + board.id));
    if (r.phase === 'won') wins++;
  }
  check(`M${board.id} random-act bot wins 0/200`, wins === 0, `${wins}/200 won`);
}

// --- M1 depth gates: one-strategy play must fail -------------------------------
for (const board of MILLWORKS) {
  const gearOnly = solve(board, { onlyGear: true, maxStates: 1500000 });
  check(`M${board.id} gear-only solver cannot clear it`, gearOnly === null,
    gearOnly ? `clears at ${gearOnly.actions}` : '');
  const sluiceOnly = solve(board, { onlySluice: true, maxStates: 1500000 });
  check(`M${board.id} sluice-only solver cannot clear it`, sluiceOnly === null,
    sluiceOnly ? `clears at ${sluiceOnly.actions}` : '');
}
{
  const m3 = MILLWORKS.find((b) => b.id === 3);
  const e = playBot(m3, eagerBotFactory());
  check('M3 pressure-blind eager bot loses (stall)',
    e.phase === 'lost' && e.failReason === 'stall', `${e.phase}/${e.failReason} turn=${e.turn}`);
  const m11 = MILLWORKS.find((b) => b.id === 11);
  const e11 = playBot(m11, eagerBotFactory());
  check('M11 pressure-blind eager bot loses (stall)',
    e11.phase === 'lost' && e11.failReason === 'stall', `${e11.phase}/${e11.failReason} turn=${e11.turn}`);
  // The pressure system itself is proven in smoke.js (synthetic
  // Stall Lab + the pressure-wasteful M3 line); the relaxed
  // ignorePressure solver is not a screen — its optimum coincides
  // with the real par path, because the flood clock, not pressure,
  // binds the relaxed problem.
}

console.log(failed ? `\nbot: ${failed} FAILED` : '\nbot: all gates passed');
process.exit(failed ? 1 : 0);
