import assert from "node:assert/strict";
import { CFG, DEADLINE_MS, pickCandidates, planBuys, planExits, questionKey, scoreCandidate, slugToSymbolBase } from "../node/bot.mjs";

assert.equal(slugToSymbolBase("will-x-win-2028"), "WILL_X_WIN_2028");
assert.ok(scoreCandidate(0.9, 100000, 50000) > scoreCandidate(0.97, 100000, 50000));

const farEnd = new Date(DEADLINE_MS + 400 * 86400e3).toISOString();
const nearEnd = new Date(DEADLINE_MS + 3600e3).toISOString();
const markets = new Map([
  [questionKey("Alpha wins?"), { question: "Alpha wins?", yesPrice: 0.1, noPrice: 0.9, spread: 0.01, liquidity: 90000, volume24: 40000, endDate: farEnd }],
  [questionKey("Beta wins?"), { question: "Beta wins?", yesPrice: 0.93, noPrice: 0.07, spread: 0.01, liquidity: 80000, volume24: 30000, endDate: farEnd }],
  [questionKey("Gamma soon?"), { question: "Gamma soon?", yesPrice: 0.9, noPrice: 0.1, spread: 0.01, liquidity: 90000, volume24: 40000, endDate: nearEnd }],
  [questionKey("Delta thin?"), { question: "Delta thin?", yesPrice: 0.9, noPrice: 0.1, spread: 0.01, liquidity: 100, volume24: 10, endDate: farEnd }],
]);
const names = { ALPHA_WINS: "Alpha wins?", BETA_WINS: "Beta wins?", GAMMA_SOON: "Gamma soon?", DELTA_THIN: "Delta thin?" };
const inst = (base, side, event) => ({ symbol: `${base}_${side}.POLYMARKET`, name: names[base], tradable: true, close_only: false, event_id: event });
const instruments = [
  inst("ALPHA_WINS", "YES", "evt-alpha"), inst("ALPHA_WINS", "NO", "evt-alpha"),
  inst("BETA_WINS", "YES", "evt-beta"), inst("BETA_WINS", "NO", "evt-beta"),
  inst("GAMMA_SOON", "YES", "evt-gamma"), inst("DELTA_THIN", "YES", "evt-delta"),
];
const cands = pickCandidates(instruments, markets);
assert.equal(cands.length, 2, "near-resolution and thin markets are filtered, one side per event");
assert.ok(cands.every((c) => c.price >= CFG.priceMin && c.price <= CFG.priceMax));

const buys = planBuys({ equity: 100000, cash: 100000, positions: [], candidates: cands, entries: {}, nowMs: DEADLINE_MS - 72 * 3600e3 });
assert.equal(buys.length, 2);
assert.ok(buys.every((b) => b.notional <= 100000 * CFG.capFrac));

const late = planBuys({ equity: 100000, cash: 100000, positions: [], candidates: cands, entries: {}, nowMs: DEADLINE_MS - 3600e3 });
assert.equal(late.length, 0, "no new buys inside the wind-down window");

const exits = planExits({
  positions: [
    { symbol: "ALPHA_WINS_NO.POLYMARKET", qty: 100 },
    { symbol: "BETA_WINS_YES.POLYMARKET", qty: 50 },
    { symbol: "HOLD_ME_YES.POLYMARKET", qty: 10 },
  ],
  entries: {
    "ALPHA_WINS_NO.POLYMARKET": { price: 0.9 },
    "BETA_WINS_YES.POLYMARKET": { price: 0.93 },
    "HOLD_ME_YES.POLYMARKET": { price: 0.9 },
  },
  priceBySymbol: new Map([
    ["ALPHA_WINS_NO.POLYMARKET", 0.8],
    ["BETA_WINS_YES.POLYMARKET", 0.995],
    ["HOLD_ME_YES.POLYMARKET", 0.91],
  ]),
});
assert.equal(exits.length, 2);
assert.equal(exits[0].reason, "stop-loss");
assert.equal(exits[1].reason, "take-profit");

console.log("strategy tests pass");
