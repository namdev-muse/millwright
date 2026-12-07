// Millwright v0.1.0 — smoke tests for the pure sim (physics.js).
// Run: node tests/smoke.js
import {
  VERSION, SAVE_KEY, TOOLS, POND_CAP, FLOOD_LOSS, STALL_LOSS, MAX_SUPPLY, SCORE,
  parseMillwork, MILLWORKS, millworkById, idx, flowState, poweredGears, millDriven,
  createRun, startRun, act, solve, rankFor, cloneRun,
  rotateDenial, placeDenial, takeDenial, sluiceDenial, engageDenial, legalActions,
  defaultSave, serializeSave, parseSave, recordBest, isMillworkUnlocked,
  FEEDBACK, FEEDBACK_TIERS,
} from '../physics.js';

let passed = 0;
let failed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log('  PASS ' + name); }
  else { failed++; console.error('  FAIL ' + name + (extra !== undefined ? ' — ' + extra : '')); }
}

console.log('smoke: Millwright ' + VERSION);
check('version is 0.2.0 (M2 millwork craft)', VERSION === '0.2.0', VERSION);
check('save key is millwright-save-v1', SAVE_KEY === 'millwright-save-v1', SAVE_KEY);
check('tools are rotate+place+take+sluice+engage+wait', TOOLS.join(',') === 'rotate,place,take,sluice,engage,wait', TOOLS.join(','));
check('pond cap 3, flood loss 3, stall loss 2, max supply 2',
  POND_CAP === 3 && FLOOD_LOSS === 3 && STALL_LOSS === 2 && MAX_SUPPLY === 2);

// --- millwork data sanity -----------------------------------------------------
check('12 millworks defined (M2)', MILLWORKS.length === 12);
check('solver pars strictly increasing 6,6,8,9,10,11,12,13,14,15,16,17 (M1/M2 share par 6; M2+ strictly increasing)',
  MILLWORKS.map((b) => b.parActions).join(',') === '6,6,8,9,10,11,12,13,14,15,16,17',
  MILLWORKS.map((b) => b.parActions).join(','));
check('budgets are par+5 (11,11,13,14,15,16,17,18,19,20,21,22)',
  MILLWORKS.map((b) => b.budget).join(',') === '11,11,13,14,15,16,17,18,19,20,21,22',
  MILLWORKS.map((b) => b.budget).join(','));
check('millwork sizes 10x7 / 9x6 / 11x7 / 10x7 / 11x7 / 11x7 / 11x8 / 11x8 / 12x8 / 12x9 / 12x8 / 12x8',
  MILLWORKS.map((b) => `${b.cols}x${b.rows}`).join(',') === '10x7,9x6,11x7,10x7,11x7,11x7,11x8,11x8,12x8,12x9,12x8,12x8',
  MILLWORKS.map((b) => `${b.cols}x${b.rows}`).join(','));
check('mill counts 1/2/3/2/3/3/3/4/4/4/4/4',
  MILLWORKS.map((b) => b.mills.length).join(',') === '1,2,3,2,3,3,3,4,4,4,4,4',
  MILLWORKS.map((b) => b.mills.length).join(','));
check('quotas 4 / 2+2 / 2+2+2 / 4+3 / 3+3+4 / 5+2+5 / 4+4+5 / 3+3+4+4 / 4+4+5+4 / 5+4+4+5 / 5+5+4+5 / 5+5+4+5',
  MILLWORKS.map((b) => b.mills.map((m) => m.quota).join('+')).join(' | ') === '4 | 2+2 | 2+2+2 | 4+3 | 3+3+4 | 5+2+5 | 4+4+5 | 3+3+4+4 | 4+4+5+4 | 5+4+4+5 | 5+5+4+5 | 5+5+4+5');
check('deadlines: M1/M2/M4/M5 one past budget (no bite); M3 8/10/12; M6+ staggered so grinding order is a decision',
  MILLWORKS[0].mills[0].deadline === 12
  && MILLWORKS[1].mills.every((m) => m.deadline === 12)
  && MILLWORKS[2].mills.map((m) => m.deadline).join(',') === '8,10,12'
  && MILLWORKS[3].mills.every((m) => m.deadline === 15)
  && MILLWORKS[4].mills.every((m) => m.deadline === 16)
  && MILLWORKS[5].mills.map((m) => m.deadline).join(',') === '10,9,13'
  && MILLWORKS[6].mills.map((m) => m.deadline).join(',') === '14,10,11'
  && MILLWORKS[7].mills.map((m) => m.deadline).join(',') === '10,6,14,15'
  && MILLWORKS[8].mills.map((m) => m.deadline).join(',') === '12,7,13,16'
  && MILLWORKS[9].mills.map((m) => m.deadline).join(',') === '13,7,14,17'
  && MILLWORKS[10].mills.map((m) => m.deadline).join(',') === '14,8,15,18'
  && MILLWORKS[11].mills.map((m) => m.deadline).join(',') === '13,15,16,19',
  MILLWORKS.map((b) => b.mills.map((m) => m.deadline).join(',')).join(' | '));
check('spare-gear inventory 0/0/1/0/0/1/1/1/1/1/0/1 (M11 carries none — its gear roves the works)',
  MILLWORKS.map((b) => b.inventory).join(',') === '0,0,1,0,0,1,1,1,1,1,0,1',
  MILLWORKS.map((b) => b.inventory).join(','));
check('every millwork starts unwon (no free win)',
  MILLWORKS.every((b) => { const r = createRun(b); return r.phase === 'playing' && r.flour.every((f) => f === 0); }));
check('parPath length matches parActions on every millwork',
  MILLWORKS.every((b) => b.parPath.length === b.parActions));

// --- par certification (exact solver) + parPath replay ------------------------
for (const board of MILLWORKS) {
  const t0 = Date.now();
  const sol = solve(board);
  check(`M${board.id} solver certifies par ${board.parActions}`,
    !!sol && sol.actions === board.parActions,
    sol ? `got ${sol.actions}` : 'NULL');
  console.log(`    (M${board.id} solve took ${Date.now() - t0}ms)`);
  const run = createRun(board);
  let ok = true;
  for (const m of board.parPath) { if (!act(run, m.tool, m.x, m.y)) ok = false; }
  check(`M${board.id} parPath replays to a win at par`, ok && run.phase === 'won' && run.turn === board.parActions,
    `phase=${run.phase} turn=${run.turn}`);
  check(`M${board.id} par replay ranks S`, rankFor(run) === 'S', rankFor(run));
}
check('scores at par are 1650/1950/2300/2025/2400/2450/2475/2800/2875/2900/2925/2925', (() => {
  const want = [1650, 1950, 2300, 2025, 2400, 2450, 2475, 2800, 2875, 2900, 2925, 2925];
  return MILLWORKS.every((b, i) => {
    const run = createRun(b);
    for (const m of b.parPath) act(run, m.tool, m.x, m.y);
    return run.score === want[i];
  });
})(), MILLWORKS.map((b) => {
  const run = createRun(b);
  for (const m of b.parPath) act(run, m.tool, m.x, m.y);
  return run.score;
}).join(','));
check('score parts sum to total at par (M3)', (() => {
  const run = createRun(MILLWORKS[2]);
  for (const m of MILLWORKS[2].parPath) act(run, m.tool, m.x, m.y);
  const p = run.scoreParts;
  return p && p.clear + p.mills + p.flour + p.spare === run.score
    && p.clear === SCORE.clear && p.mills === 3 * SCORE.mill;
})());

// --- core sim rules -------------------------------------------------------------
const M1 = MILLWORKS[0];
{
  const run = createRun(M1);
  check('wheel sluice shut at start: wheel unpowered, supply 0',
    run.wheelPowered === false && run.supply === 0);
  check('pond starts half-full (1/3)', run.pond === 1);
  act(run, 'sluice', 3, 1); // open the wheel sluice
  check('opening the wheel sluice powers the wheel (supply 2, drain shut)',
    run.wheelPowered === true && run.supply === 2, `supply=${run.supply}`);
  check('pond rises while the drain stands shut', run.pond === 2, `pond=${run.pond}`);
}
{
  const run = createRun(M1);
  act(run, 'sluice', 2, 3); // open the drain
  check('opening the drain reaches the spillway (supply 0, wheel off)',
    run.wheelPowered === false && run.supply === 0);
  check('drain open drains the pond', run.pond === 0, `pond=${run.pond}`);
  act(run, 'sluice', 3, 1); // open the wheel sluice too
  check('wheel + drain open: supply splits to 1',
    run.wheelPowered === true && run.supply === 1, `supply=${run.supply}`);
}
{
  // Gear drive: the M1 driver gear starts EW, facing away from the stone below.
  const run = createRun(M1);
  act(run, 'sluice', 3, 1);
  check('mill not driven while its gear faces sideways',
    millDriven(M1, run.gears, poweredGears(M1, run.gears, run.wheelPowered), 0) === false);
  check('engaging an undriven stone is denied (nofacing — the gear stands powered but faces away)',
    act(run, 'engage', 5, 4) === false && run.deniedReason === 'nofacing', run.deniedReason);
  act(run, 'rotate', 5, 3);
  check('rotating the last gear to NS drives the stone below',
    millDriven(M1, run.gears, poweredGears(M1, run.gears, run.wheelPowered), 0) === true);
  act(run, 'engage', 5, 4);
  check('engaged + driven + powered mill grinds 1 flour per tick',
    run.flour[0] === 1, `flour=${run.flour[0]}`);
}
{
  // Flood: both sluices shut, the pond overflows and the pit floods.
  const run = createRun(M1);
  for (let i = 0; i < 5; i++) act(run, 'wait');
  check('no-input run floods out by turn 5 (flood)',
    run.phase === 'lost' && run.failReason === 'flood' && run.turn === 5,
    `${run.phase}/${run.failReason} turn=${run.turn}`);
}
{
  // Flood recovery: opening the drain bleeds pond + flood.
  const run = createRun(M1);
  act(run, 'sluice', 3, 1); // pond 2
  act(run, 'rotate', 5, 3); // pond 3
  act(run, 'engage', 5, 4); // flood 1, grind 1
  check('setup: flood 1 after 3 shut-drain ticks', run.flood === 1 && run.flour[0] === 1);
  act(run, 'sluice', 2, 3); // open the drain
  check('opening the drain bleeds flood + pond',
    run.flood === 0 && run.pond === 2, `flood=${run.flood} pond=${run.pond}`);
}
{
  // Stall: two mills engaged at supply 1 grind nothing, stall 1.
  const board = MILLWORKS[1];
  const run = createRun(board);
  act(run, 'sluice', 3, 1); // wheel on, drain shut, supply 2
  act(run, 'sluice', 2, 3); // drain open, supply 1
  act(run, 'engage', 6, 3); // East stone grinds 1 (demand 1)
  check('one mill at supply 1 grinds fine', run.flour[0] === 1 && run.stall === 0);
  check('rotating its driver mid-order is denied (clash)',
    act(run, 'rotate', 5, 3) === false && run.deniedReason === 'clash', run.deniedReason);
  act(run, 'engage', 6, 3); // disengage the East stone
  act(run, 'rotate', 5, 3); // gear to NS — drives South, not East
  check('rotating away stops the East stone (no drive)',
    millDriven(board, run.gears, poweredGears(board, run.gears, run.wheelPowered), 0) === false);
}
{
  // True stall: both mills engaged + driven at supply 1.
  const board = parseMillwork({
    id: 90, name: 'Stall Lab', hint: '', budget: 20, parActions: 0,
    map: [
      '#########',
      '#H~s~W..#',
      '#.~..||.#',
      '#.d=.|M.#',
      '#....M..#',
      '#########',
    ],
    mills: [
      { x: 6, y: 3, quota: 2, deadline: 20, name: 'A' },
      { x: 5, y: 4, quota: 2, deadline: 20, name: 'B' },
    ],
  });
  const run = createRun(board);
  act(run, 'sluice', 3, 1); // wheel on, supply 2
  act(run, 'sluice', 2, 3); // drain open, supply 1
  act(run, 'engage', 6, 3); // A grinds 1
  act(run, 'engage', 5, 4); // B engages: demand 2 > supply 1
  check('overdraw stalls the wheel (nothing grinds, stall 1)',
    run.stall === 1 && run.flour[0] === 1 && run.flour[1] === 0
    && run.lastEvent.stalled === true,
    `stall=${run.stall} flour=${run.flour}`);
  act(run, 'wait'); // still overdrawn
  check('second stall loses the run (stall)',
    run.phase === 'lost' && run.failReason === 'stall', `${run.phase}/${run.failReason}`);
}
{
  // Deadline: an order unfilled at its deadline turn fails ('late').
  const board = parseMillwork({
    id: 91, name: 'Late Lab', hint: '', budget: 20, parActions: 0,
    map: [
      '########',
      '#H~sW..#',
      '#.~.-..#',
      '#.d=M..#',
      '#......#',
      '########',
    ],
    mills: [{ x: 4, y: 3, quota: 3, deadline: 2, name: 'Millstone' }],
  });
  const run = createRun(board);
  act(run, 'wait');
  act(run, 'wait');
  check('missed deadline loses the run (late)',
    run.phase === 'lost' && run.failReason === 'late', `${run.phase}/${run.failReason} turn=${run.turn}`);
}
{
  // Place/take: M3's spare gear mounts and unmounts.
  const board = MILLWORKS[2];
  const run = createRun(board);
  check('M3 starts with 1 spare gear', run.inventory === 1);
  check('placing on the empty mount works (axis NS)',
    act(run, 'place', 7, 2) === true && run.inventory === 0
    && run.gears.some((g) => g.x === 7 && g.y === 2 && g.axis === 'NS'));
  check('placing on the occupied mount is denied (occupied)',
    act(run, 'place', 7, 2) === false && run.deniedReason === 'occupied', run.deniedReason);
  check('placing on a floor cell is denied (occupied)',
    act(run, 'place', 1, 1) === false && run.deniedReason === 'occupied', run.deniedReason);
  check('taking the placed gear back works',
    act(run, 'take', 7, 2) === true && run.inventory === 1);
  check('taking a floor cell is denied (nogear)',
    act(run, 'take', 1, 1) === false && run.deniedReason === 'nogear', run.deniedReason);
}
{
  // 'empty': an empty mount with no spare gear in inventory.
  const board = parseMillwork({
    id: 95, name: 'Empty Lab', hint: '', budget: 20, parActions: 0,
    map: [
      '########',
      '#H~sW..#',
      '#.~..o.#',
      '#.d=M..#',
      '#......#',
      '########',
    ],
    mills: [{ x: 4, y: 3, quota: 3, deadline: 20, name: 'Millstone' }],
  });
  const run = createRun(board);
  check('placing on an empty mount with no spare gear is denied (empty)',
    act(run, 'place', 5, 2) === false && run.deniedReason === 'empty', run.deniedReason);
}
{
  // Clash: a gear driving an engaged, owed mill cannot rotate or be taken.
  const board = MILLWORKS[2];
  const run = createRun(board);
  act(run, 'sluice', 3, 1); // wheel on
  act(run, 'engage', 5, 4); // Middle stone (driven by (5,3) NS)
  check('setup: Middle stone engaged + grinding', run.flour[1] === 1);
  check('rotating its driver mid-order is denied (clash)',
    act(run, 'rotate', 5, 3) === false && run.deniedReason === 'clash', run.deniedReason);
  check('taking its driver mid-order is denied (clash)',
    act(run, 'take', 5, 3) === false && run.deniedReason === 'clash', run.deniedReason);
  act(run, 'wait'); // Middle stone done (2/2)
  check('once the order is filled the gear turns freely',
    act(run, 'rotate', 5, 3) === true);
}

// --- denials (named, free, state untouched) -------------------------------------
{
  const run = createRun(M1);
  const before = JSON.stringify([run.gears, run.sluiceOpen, run.engaged, run.flour, run.pond, run.flood]);
  const cases = [
    ['rotate', -1, 0, 'offboard'], ['rotate', 99, 0, 'offboard'],
    ['rotate', NaN, 0, 'badcell'], ['rotate', 'x', 0, 'badcell'],
    ['spin', 4, 2, 'badtool'],
    ['rotate', 1, 1, 'nogear'], ['take', 1, 1, 'nogear'],
    ['place', 1, 1, 'occupied'], // M1 has no spare gears and no mounts
    ['sluice', 1, 1, 'nosluice'], ['engage', 1, 1, 'nomill'],
    ['engage', 5, 4, 'nowater'], // wheel off, gear sideways
  ];
  for (const [tool, x, y, want] of cases) {
    check(`denial ${tool}(${x},${y}) -> ${want}`,
      act(run, tool, x, y) === false && run.deniedReason === want,
      run.deniedReason);
  }
  check('denials cost nothing (turn + state unchanged)',
    run.turn === 0 && JSON.stringify([run.gears, run.sluiceOpen, run.engaged, run.flour, run.pond, run.flood]) === before);
}
{
  const run = createRun(M1);
  act(run, 'sluice', 3, 1); // pond 2
  act(run, 'sluice', 3, 1); // shut her again: pond 3
  act(run, 'wait'); // flood 1
  act(run, 'wait'); // flood 2
  check('setup: flood 2 with the wheel sluice shut', run.flood === 2);
  check('opening a wheel sluice at flood 2 is denied (flooded)',
    act(run, 'sluice', 3, 1) === false && run.deniedReason === 'flooded', run.deniedReason);
  check('...but the drain sluice still opens (drain first)',
    act(run, 'sluice', 2, 3) === true && run.flood === 1);
}
{
  const run = createRun(M1);
  for (const m of M1.parPath) act(run, m.tool, m.x, m.y);
  check('denial after game over -> none', run.phase === 'won' && act(run, 'rotate', 5, 3) === false && run.deniedReason === 'none');
}
check('denial helpers agree with act (legalActions non-empty at start)',
  legalActions(M1, createRun(M1)).length > 0
  && rotateDenial(M1, createRun(M1).gears, new Set(), [false], [0], 5, 3) === null
  && engageDenial(M1, createRun(M1).gears, new Set(), [false], [0], false, 5, 4) === 'nowater');
{
  // ENGAGE denial split (M2): nowater / nopower / nofacing.
  const board = MILLWORKS[2]; // M3: West stone has no adjacent gear at all
  const run = createRun(board);
  check('engaging a stone with the wheel off is denied (nowater)',
    act(run, 'engage', 7, 3) === false && run.deniedReason === 'nowater', run.deniedReason);
  act(run, 'sluice', 3, 1); // wheel on
  check('engaging a stone with no adjacent powered gear is denied (nopower)',
    act(run, 'engage', 7, 3) === false && run.deniedReason === 'nopower', run.deniedReason);
  check('engaging a stone whose powered gear faces away is denied (nofacing)',
    act(run, 'engage', 6, 3) === false && run.deniedReason === 'nofacing', run.deniedReason);
}

// --- win / lose ------------------------------------------------------------------
{
  // Winning on the LAST budget turn still wins (win checked before budget).
  const board = parseMillwork({
    id: 92, name: 'Last Turn', hint: '', budget: 5, parActions: 5,
    map: [
      '########',
      '#H~sW..#',
      '#.~.-..#',
      '#.d=M..#',
      '#......#',
      '########',
    ],
    mills: [{ x: 4, y: 3, quota: 3, deadline: 5, name: 'Millstone' }],
  });
  const run = createRun(board);
  // The old 8x6 teaching line (5 turns) on this board.
  for (const m of [
    { tool: 'sluice', x: 3, y: 1 }, { tool: 'rotate', x: 4, y: 2 },
    { tool: 'engage', x: 4, y: 3 }, { tool: 'sluice', x: 2, y: 3 },
    { tool: 'wait' },
  ]) act(run, m.tool, m.x, m.y);
  check('filling the last order on the last budget turn wins', run.phase === 'won' && run.turn === 5, run.phase);
}
{
  const board = parseMillwork({
    id: 93, name: 'Budget Lab', hint: '', budget: 3, parActions: 5,
    map: [
      '########',
      '#H~sW..#',
      '#.~.-..#',
      '#.d=M..#',
      '#......#',
      '########',
    ],
    mills: [{ x: 4, y: 3, quota: 3, deadline: 20, name: 'Millstone' }],
  });
  const run = createRun(board);
  act(run, 'sluice', 3, 1);
  act(run, 'rotate', 4, 2);
  act(run, 'engage', 4, 3);
  check('budget spent with the order unfilled loses (budget)',
    run.phase === 'lost' && run.failReason === 'budget', `${run.phase}/${run.failReason}`);
}
{
  // Flood beats a win on the same tick (the works are ruined).
  const board = parseMillwork({
    id: 94, name: 'Flood Wins Lab', hint: '', budget: 20, parActions: 0,
    map: [
      '########',
      '#H~sW..#',
      '#.~.-..#',
      '#.d=M..#',
      '#......#',
      '########',
    ],
    mills: [{ x: 4, y: 3, quota: 3, deadline: 20, name: 'Millstone' }],
  });
  const run = createRun(board);
  act(run, 'sluice', 3, 1);
  act(run, 'rotate', 4, 2);
  act(run, 'engage', 4, 3); // flood 1, grind 1
  act(run, 'wait'); // flood 2, grind 2
  act(run, 'wait'); // flood 3, grind 3 — flood wins
  check('flood 3 on the winning tick still loses (flood)',
    run.phase === 'lost' && run.failReason === 'flood', `${run.phase}/${run.failReason} flour=${run.flour[0]}`);
}

// --- ranks ------------------------------------------------------------------------
check('rank thresholds S<=par+1, A<=par+4, B beyond', (() => {
  const mk = (turn) => ({ phase: 'won', turn, board: { parActions: 5 } });
  return rankFor(mk(5)) === 'S' && rankFor(mk(6)) === 'S' && rankFor(mk(7)) === 'A'
    && rankFor(mk(9)) === 'A' && rankFor(mk(10)) === 'B'
    && rankFor({ phase: 'lost', turn: 5, board: { parActions: 5 } }) === null;
})());

// --- save ---------------------------------------------------------------------------
{
  const save = defaultSave();
  check('default save: unlocked 1, no bests', save.unlocked === 1 && Object.keys(save.best).length === 0);
  const round = parseSave(serializeSave(save));
  check('save roundtrip preserves shape', round.unlocked === 1 && round.settings.volume === 0.8);
  check('garbage save text -> defaults', parseSave('not json{').unlocked === 1);
  check('null save text -> defaults', parseSave(null).unlocked === 1);
  recordBest(save, 1, { score: 1650, turns: 6, rank: 'S', won: true });
  check('recordBest stores best + unlocks next millwork',
    save.best[1].score === 1650 && save.unlocked === 2);
  recordBest(save, 1, { score: 100, turns: 9, rank: 'B', won: true });
  check('recordBest keeps the better score', save.best[1].score === 1650);
  check('isMillworkUnlocked gates by progress',
    isMillworkUnlocked(save, 1) && isMillworkUnlocked(save, 2) && !isMillworkUnlocked(save, 3));
}

// --- determinism ----------------------------------------------------------------------
{
  const a = createRun(MILLWORKS[2]);
  const b = createRun(MILLWORKS[2]);
  for (const m of MILLWORKS[2].parPath) { act(a, m.tool, m.x, m.y); act(b, m.tool, m.x, m.y); }
  check('sim is deterministic (same actions -> same state)',
    JSON.stringify(a.gears) === JSON.stringify(b.gears)
    && a.flour.join(',') === b.flour.join(',') && a.score === b.score
    && a.pond === b.pond && a.flood === b.flood);
}
check('cloneRun copies state without aliasing', (() => {
  const a = createRun(MILLWORKS[2]);
  act(a, 'sluice', 3, 1);
  const c = cloneRun(a);
  act(c, 'sluice', 2, 2);
  return a.sluiceOpen.join(',') !== c.sluiceOpen.join(',') && a.turn === c.turn - 1;
})());

// --- seeded systems: pressure + order schedule (locked in M1 UI, live in sim) ---------
{
  // Pressure: supply 2 with the drain shut, 1 with it open, 0 unpowered.
  const run = createRun(MILLWORKS[2]);
  check('pressure: supply 0 before the wheel turns', run.supply === 0);
  act(run, 'sluice', 3, 1);
  check('pressure: supply 2, wheel on, drain shut', run.supply === 2, `supply=${run.supply}`);
  act(run, 'sluice', 2, 2);
  check('pressure: supply 1, wheel on, drain open (flow splits)', run.supply === 1, `supply=${run.supply}`);
}
{
  // Deadlines: M3's North stone is due turn 8 — grinding it last fails.
  const run = createRun(MILLWORKS[2]);
  const blind = solve(MILLWORKS[2], { ignoreDeadlines: true });
  check('deadline-blind solver finds a plan', !!blind, blind ? `at ${blind.actions}` : '');
  if (blind) {
    const r2 = createRun(MILLWORKS[2]);
    for (const m of blind.path) act(r2, m.tool, m.x, m.y);
    check('deadline-blind plan still wins under real deadlines (par path respects them)',
      r2.phase === 'won', `${r2.phase}/${r2.failReason}`);
  }
  // A deadline-blind line that grinds North last: force it by hand.
  const r3 = createRun(MILLWORKS[2]);
  const lateLine = [
    { tool: 'sluice', x: 3, y: 1 }, { tool: 'engage', x: 5, y: 4 },
    { tool: 'sluice', x: 2, y: 2 }, { tool: 'rotate', x: 6, y: 2 },
    { tool: 'wait' }, { tool: 'wait' }, { tool: 'engage', x: 7, y: 3 },
    { tool: 'wait' }, { tool: 'engage', x: 6, y: 3 },
  ];
  for (const m of lateLine) { if (r3.phase !== 'playing') break; act(r3, m.tool, m.x, m.y); }
  check('grinding the North stone last misses its deadline (late)',
    r3.phase === 'lost' && r3.failReason === 'late', `${r3.phase}/${r3.failReason} turn=${r3.turn}`);
  void run;
}
{
  // Pressure-wasteful: engaging all three M3 stones at supply 1 stalls out.
  const run = createRun(MILLWORKS[2]);
  act(run, 'sluice', 3, 1); // wheel on, supply 2
  act(run, 'sluice', 2, 2); // drain open, supply 1
  act(run, 'rotate', 6, 2); // North's gear faces her now
  act(run, 'engage', 5, 4); // Middle grinds 1
  act(run, 'engage', 6, 3); // North engages: demand 2 > supply 1
  check('pressure-wasteful play stalls (demand 2 > supply 1)',
    run.stall === 1 && run.lastEvent.stalled === true, `stall=${run.stall}`);
}

// --- M1 feel data: lastEvent completeness + feedback tiers -------------------
{
  const run = createRun(M1);
  act(run, 'sluice', 3, 1);
  const ev = run.lastEvent;
  check('M1: lastEvent carries kind/tool/x/y + wheel/supply/demand/stalled/pond/flood/ground',
    ev && ev.kind === 'sluiceOpen' && ev.tool === 'sluice' && ev.x === 3 && ev.y === 1
    && ev.wheel === true && ev.supply === 2 && ev.demand === 0 && ev.stalled === false
    && typeof ev.pond === 'number' && typeof ev.flood === 'number'
    && Array.isArray(ev.ground),
    JSON.stringify(ev));
  act(run, 'rotate', 5, 3);
  act(run, 'engage', 5, 4);
  check('M1: grinding is reported in lastEvent.ground',
    run.lastEvent.ground.length === 1 && run.lastEvent.ground[0].mill === 0 && run.lastEvent.ground[0].flour === 1,
    JSON.stringify(run.lastEvent.ground));
}
check('M1: every event has a feedback bundle (rotate/place/take/sluiceOpen/sluiceShut/engage/disengage/wait/grind/denied/flood/stall/late/clear/fail/restart)',
  ['rotate', 'place', 'take', 'sluiceOpen', 'sluiceShut', 'engage', 'disengage', 'wait', 'grind', 'denied', 'flood', 'stall', 'late', 'clear', 'fail', 'restart']
    .every((k) => FEEDBACK[k] && FEEDBACK[k].tier && typeof FEEDBACK[k].trauma === 'number' && FEEDBACK[k].sfx && typeof FEEDBACK[k].particles === 'number'));
check('M1: feedback trauma stays inside its tier band', Object.entries(FEEDBACK).every(([k, f]) => {
  const band = FEEDBACK_TIERS[f.tier];
  return band && f.trauma >= band.trauma[0] && f.trauma <= band.trauma[1] && f.hitStop === band.hitStop;
}));

// --- flowState / poweredGears unit checks ---------------------------------------
{
  const run = createRun(MILLWORKS[1]);
  check('flowState: wheel off + spillway shut at start',
    JSON.stringify(flowState(MILLWORKS[1], run.sluiceOpen)) === JSON.stringify({ wheel: false, spillway: false }));
  act(run, 'sluice', 2, 3); // drain open only
  check('flowState: spillway reached, wheel still off',
    JSON.stringify(flowState(MILLWORKS[1], run.sluiceOpen)) === JSON.stringify({ wheel: false, spillway: true }));
  check('poweredGears: empty set while the wheel is off',
    poweredGears(MILLWORKS[1], run.gears, false).size === 0);
  act(run, 'sluice', 3, 1); // wheel on
  check('poweredGears: the whole train powers from the wheel',
    poweredGears(MILLWORKS[1], run.gears, true).size === 2);
}

console.log(`\nsmoke: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
