# Millwright

A 3D watermill gear-routing puzzle built with Three.js. One riverside millworks at dawn, one river to route, one millwright with a wrench and a sluice key. Open the sluices, mesh the brass gears, engage the millstones, and fill every order before the turn budget runs out — without flooding the wheel pit or stalling the wheel. Reading the millworks is the skill.

**Status: v0.1.0 — M1 core** (3 millworks, solver pars 6/6/8, budgets par+5; ranks S ≤ par+1 / A ≤ par+4. Pressure economy + order deadlines are defined and unit-tested in the sim but locked in the UI as `?` slots — they unlock at M4. **M1 presentation:** live animated menu (a demo millwright replays the solver route behind the panels), full feedback bundles for every event (gear turn / place / sluice creak / engage / grind / named denials / flood / stall / clear / fail / restart — water runs bright in open channels, the wheel spins when powered, flour sacks pile up beside each stone as orders fill), Web Audio SFX + generative music that lifts as orders are filled, particles / trauma shake / hit-stop, per-millwork best scores with S/A/B clear ranks, accessibility toggles, and bot-verified sim rules. Local play: `npm run serve` (port 8959), then open the printed URL.

![Millwright menu — the demo millwright at work behind the panels](docs/screenshots/menu-1280x720.png)

![Millwork gameplay — the wheel turning, water running to the stones](docs/screenshots/gameplay-1280x720.png)

3 hand-crafted millworks with solver-certified pars, a live animated menu (a demo millwright replays the solver route behind the panels), full feedback bundles for every event (gear turn / sluice creak / engage clunk / grind / named denials / flood surge / stall / clear bell / fail / restart — water runs bright in open channels, meshed gears turn, the pond pool rises with the pond level, flour sacks pile up beside each stone), Web Audio SFX + generative music that lifts as orders fill, particles / trauma shake / hit-stop, per-millwork best scores with S/A/B clear ranks, accessibility toggles, and bot-verified sim rules. **Depth systems (seeded at M1, live at M4):** the headrace flow is finite — the wheel delivers pressure 2 with the drain shut, 1 with it open, 0 with the wheel off, and every grinding stone draws 1; overdraw stalls the wheel. Every millstone posts an order with a deadline in turns; a late order fails the run. The systems interact: pressure scarcity changes which trains can run together, deadlines change which mill gets power when.

## How to play

- **One action per turn.** Pick a tool — **GEAR** places or takes a gear on a mount, **TURN** rotates a gear 90°, **SLUICE** opens or closes a sluice gate, **ENGAGE** engages a millstone — then click a cell, or move the cursor with arrow keys / WASD and press Enter. **WAIT** spends the turn. After your action, the water flows one deterministic tick: meshed gears turn, engaged millstones grind when powered. Discrete taps only, never holds.
- **Fill every mill order** — the flour quota on each millstone — inside the turn budget. The wheel pit floods if the pond overflows: three flood marks and the millwork is lost. If too many powered mills draw at once, the wheel stalls: two stalls and the millwork is lost. Win is checked before the budget fail, so filling the last order on the last turn still wins.
- Denied actions cost nothing and always name the reason ("No gear there to turn", "That stone has no drive — mesh a gear to face her first", "The pit is nearly flooded — opening that gate would drown the works"). There is **no suggested gear**: reading the millworks is the skill. Restart is instant with a fresh millwork — failure is cheap.
- Score: 1000 for clearing + 300 per millstone filled + 25 per sack of flour + 50 per turn spare. Best score and rank (S within 1 turn of par · A within 4 · B any other clear) are saved per millwork; clearing unlocks the next.
- **Pressure:** the headrace flow is finite — the wheel gives 2 pressure with the drain shut, 1 with it open, 0 with the wheel off. Each grinding millstone draws 1. Overdraw stalls the wheel. **Orders:** each millstone carries a deadline in turns — a late order fails the millwork. The pond and the deadlines are the clock.

## Millworks (3)

| # | Millwork | Size | Mills | Par turns | Budget (turns) | Identity |
|---|----------|------|-------|-----------|----------------|----------|
| 1 | First Light | 10×7 | 1 | 6 | 11 | Teaching millwork — one wheel, one three-gear train, one order: open, mesh, engage, grind |
| 2 | Two Channels | 9×6 | 2 | 6 | 11 | Two channels + a sluice choice: one shared driver gear can face only one stone at a time |
| 3 | Three Mills | 11×7 | 3 | 8 | 13 | Three mills + sequencing: one spare gear to place, deadlines 8/10/12, pressure binds |

## Design rules

- **One verb: route the water.** Discrete taps only, never holds — so tap-only playtest tooling can genuinely play it.
- **No oracle:** no suggested gear, no flow preview, no next-step hint. The HUD shows state only (turns, pond gauge, pressure supply/demand, order pips with deadlines, cursor readout). Feedback shows where things *are* (water in the channels, meshed gears turning, pond rising, flour sacks piling up), never where to act.
- **Every denied act names its reason** (no gear / clash / occupied / empty / no sluice / flooded / no mill / done / unpowered / off the millworks) — never silence.
- Budgets sit at solver par + 5, so flailing spends the turns before luck can fill every order (random-act bot: 0/200 per millwork; greedy flour-chasing, spam and pass bots lose everywhere).
- **Depth systems seeded (M1), live at M4:** pressure economy + order deadlines are sim-complete and unit-tested (synthetic Stall Lab + deadline lab in the smoke suite; a pressure-blind eager bot stalls out on Millwork 3). Gear-only / sluice-only solvers fail every millwork. The solver's lower bound is pressure-aware: only mills that can grind within supply count toward the bound.

## Tech

- Three.js **0.160.0** pinned via jsdelivr import map (`three` + `three/addons/`), no build step, static files.
- `physics.js` is a pure, deterministic simulation core (grid millworks, sluice/gear/engage rules, named denials, exact IDA* solver over gear + sluice + engagement + flour + pond state, pressure/deadline rules — no DOM/Three.js, no randomness). `game.js` is the presentation layer (rendering, input, audio, feel, screen stack).
- ACES tone mapping, shadow-casting dawn key light, procedural canvas timber/stone/water textures, a big turning waterwheel with paddles, brass gears with axis pins, sliding sluice gates, millstones with hoppers and growing flour sacks, millhouse with lit windows and a dawn lamp, river-valley backdrop with hills, mist and a dawn sun disc. Custom miller's order-board UI kit (cream panels, brass rivets, stencilled labels) — no generic defaults, no neon.
- Web Audio synth SFX + generative music that lifts as orders fill. Accessibility toggles: shake %, reduce flashing, text size, high contrast.

## Tests

```sh
npm test              # smoke + bot gates
npm run smoke         # sim rules (sluice/gear/engage/denials/win/fail/score/rank/save,
                      # par certification, seeded pressure + deadline rules, one-strategy gate)
npm run bot           # anti-slop gates: solver clears all 3 millworks at par;
                      # greedy/spam/pass bots lose; random-act 0/200 per millwork;
                      # gear-only / sluice-only solvers fail; pressure-blind eager bot stalls on M3
npm run render-check  # headless browser: menu over live demo, real keyboard/click acts,
                      # named denials, locked pressure/orders chips, autopilot clear, deep links, a11y
npm run screenshots   # size sweep 1280x720 / 2560x1080 / 1080x2340 + millworks 2/3 + flood fail
```

## License

MIT — see [LICENSE](LICENSE).
