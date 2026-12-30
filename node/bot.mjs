// Bold Odds Harvester: aggressive favorite-harvest bot for
// predicted-predictions-week-01 on predicted.gg.
//
// Lesson from the conservative first entry: deploying only ~62% of equity
// into 0.75-0.97 favorites leaves the MPPM(gamma=10) score far below the
// paid cutoff. This variant deploys 85-95% of equity across 10-14 liquid
// favorites priced 0.82-0.97, capped at 12% of equity per position, entered
// in two tranches so the >=10 fill gate is met in the first cycles.
//
// Risk controls: one side per event, spread and liquidity filters, markets
// resolving near the deadline are avoided (binary event risk), a stop-loss
// exits when price falls 9 points below entry, and a take-profit rotates
// out at 0.99. Positions still open at the deadline count at mark, so
// there is no forced flatten that would donate the spread; new buys stop
// 12 hours before the deadline.
//
// Env: CT_API_KEY, RACE_COMMIT8, optional PREDICTED_API_URL, POLL_SEC,
// DRY_RUN=1, STATE_PATH, HEARTBEAT_PATH.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const DEADLINE_MS = Date.parse("2027-01-02T23:47:00Z");
export const CFG = {
  priceMin: 0.82,
  // Tier B near-certainties (0.97-0.995) fill the remaining deployment:
  // only ~10 contracts sit in the 0.82-0.97 band, too few to deploy 90%.
  priceMax: 0.995,
  maxSpread: 0.03,
  minLiquidity: 20000,
  minVolume24: 5000,
  deployFrac: 0.95,
  maxPositions: 14,
  capFrac: 0.12,
  trancheFrac: 0.6,
  stopDrop: 0.09,
  takeProfit: 0.99,
  noNewHours: 12,
  minEndAfterDeadlineDays: 2,
};

const API = process.env.PREDICTED_API_URL || "https://api.predicted.gg";
const KEY = process.env.CT_API_KEY || "";
const COMMIT8 = process.env.RACE_COMMIT8 || "";
const POLL_SEC = Number(process.env.POLL_SEC || 300);
const DRY = process.env.DRY_RUN === "1";
const STATE_PATH = process.env.STATE_PATH || "bot-state-v2.json";
const HEARTBEAT_PATH = process.env.HEARTBEAT_PATH || "bot-heartbeat-v2.txt";

export function slugToSymbolBase(slug) {
  return String(slug || "").toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "");
}

export function questionKey(text) {
  // predicted.gg truncates long symbols with a hash suffix, so contracts are
  // matched to Polymarket markets by normalized question text instead.
  return String(text || "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

export function scoreCandidate(price, liquidity, volume24) {
  // Sweet spot near 0.90: enough carry left, not so close to 1 that one
  // adverse tick wipes the harvest. Liquidity/volume break ties.
  const carry = (1 - price) / price;
  const sweet = 1 - Math.abs(price - 0.9) * 2.2;
  return carry * Math.max(0.2, sweet) * Math.log10(10 + liquidity + volume24);
}

export function pickCandidates(instruments, marketsByQuestion, nowMs = Date.now()) {
  const byEvent = new Map();
  for (const inst of instruments) {
    if (!inst.tradable || inst.close_only) continue;
    const symbol = inst.symbol || "";
    if (!symbol.endsWith(".POLYMARKET")) continue;
    const side = symbol.includes("_YES.") ? "yes" : symbol.includes("_NO.") ? "no" : null;
    if (!side) continue;
    const base = symbol.replace(/_(YES|NO)\.POLYMARKET$/, "");
    const m = marketsByQuestion.get(questionKey(inst.name));
    if (!m) continue;
    const price = side === "yes" ? m.yesPrice : m.noPrice;
    if (!(price >= CFG.priceMin && price <= CFG.priceMax)) continue;
    if (m.spread > CFG.maxSpread) continue;
    if (m.liquidity < CFG.minLiquidity || m.volume24 < CFG.minVolume24) continue;
    const endMs = Date.parse(m.endDate || "");
    if (!Number.isFinite(endMs)) continue;
    if (endMs < DEADLINE_MS + CFG.minEndAfterDeadlineDays * 86400e3) continue;
    const cand = {
      symbol, side, price, eventId: inst.event_id || base,
      question: m.question, liquidity: m.liquidity, volume24: m.volume24,
      endDate: m.endDate, score: scoreCandidate(price, m.liquidity, m.volume24),
    };
    const prev = byEvent.get(cand.eventId);
    if (!prev || cand.score > prev.score) byEvent.set(cand.eventId, cand);
  }
  return [...byEvent.values()].sort((a, b) => b.score - a.score);
}

export function planBuys({ equity, cash, positions, candidates, entries, nowMs = Date.now() }) {
  const orders = [];
  if (nowMs > DEADLINE_MS - CFG.noNewHours * 3600e3) return orders;
  const heldValue = positions.reduce((s, p) => s + p.qty * (entries[p.symbol]?.lastPrice ?? p.avgPrice ?? 0), 0);
  const deployTarget = equity * CFG.deployFrac;
  let budget = Math.min(cash * 0.98, Math.max(0, deployTarget - heldValue));
  const heldSymbols = new Set(positions.filter((p) => p.qty > 0).map((p) => p.symbol));
  const slots = Math.max(1, Math.min(CFG.maxPositions, Math.max(candidates.length, heldSymbols.size)));
  const perTarget = Math.min(equity * CFG.capFrac, deployTarget / slots);
  // Tranche 1: open new favorites at 60% of target so fills land early.
  for (const c of candidates) {
    if (orders.length + heldSymbols.size >= CFG.maxPositions + 4) break;
    if (heldSymbols.has(c.symbol)) continue;
    if (heldSymbols.size + orders.filter((o) => o.kind === "open").length >= CFG.maxPositions) break;
    const notional = Math.min(perTarget * CFG.trancheFrac, budget);
    if (notional < 500) break;
    orders.push({ kind: "open", symbol: c.symbol, notional, price: c.price });
    budget -= notional;
  }
  // Tranche 2: top up held favorites toward the full per-position target.
  for (const p of positions) {
    if (budget < 500) break;
    const entry = entries[p.symbol];
    if (!entry) continue;
    const value = p.qty * (entry.lastPrice ?? entry.price);
    const room = Math.min(perTarget, equity * CFG.capFrac) - value;
    if (room < 300) continue;
    // Slice top-ups so deployment is gradual and order flow stays regular.
    const notional = Math.min(room, budget, 900);
    orders.push({ kind: "topup", symbol: p.symbol, notional, price: entry.lastPrice ?? entry.price });
    budget -= notional;
  }
  return orders;
}

export function planExits({ positions, entries, priceBySymbol }) {
  const exits = [];
  for (const p of positions) {
    if (!(p.qty > 0)) continue;
    const price = priceBySymbol.get(p.symbol);
    const entry = entries[p.symbol];
    if (price == null || !entry) continue;
    if (price >= CFG.takeProfit && entry.price < 0.985) exits.push({ symbol: p.symbol, qty: p.qty, reason: "take-profit", price });
    else if (price <= entry.price - CFG.stopDrop) exits.push({ symbol: p.symbol, qty: p.qty, reason: "stop-loss", price });
  }
  return exits;
}

async function fetchJson(url, opts = {}, tries = 3) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, { ...opts, signal: AbortSignal.timeout(30000) });
      const text = await res.text();
      if (!res.ok) throw new Error(`${res.status} ${text.slice(0, 200)}`);
      return JSON.parse(text);
    } catch (err) {
      lastErr = err;
      await new Promise((r) => setTimeout(r, 1500 * (i + 1)));
    }
  }
  throw lastErr;
}

function api(path, opts = {}) {
  return fetchJson(`${API}${path}`, {
    ...opts,
    headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json", ...(opts.headers || {}) },
  });
}

async function loadMarkets() {
  const byQuestion = new Map();
  for (let page = 0; page < 6; page++) {
    const url = `https://gamma-api.polymarket.com/markets?active=true&closed=false&order=volume24hr&ascending=false&limit=100&offset=${page * 100}`;
    const markets = await fetchJson(url);
    if (!Array.isArray(markets) || markets.length === 0) break;
    for (const m of markets) {
      let prices = [];
      try { prices = JSON.parse(m.outcomePrices || "[]").map(Number); } catch { prices = []; }
      if (prices.length < 2 || !prices.every(Number.isFinite)) continue;
      byQuestion.set(questionKey(m.question), {
        question: m.question || "",
        yesPrice: prices[0],
        noPrice: prices[1],
        spread: Number(m.spread ?? 0.01),
        liquidity: Number(m.liquidityNum ?? m.liquidity ?? 0),
        volume24: Number(m.volume24hr ?? 0),
        endDate: m.endDate,
      });
    }
    if (markets.length < 100) break;
  }
  return byQuestion;
}

function loadState() {
  try {
    if (existsSync(STATE_PATH)) return JSON.parse(readFileSync(STATE_PATH, "utf8"));
  } catch { /* fresh state below */ }
  return { seq: 0, entries: {}, ordersPlaced: 0 };
}

function saveState(state) {
  mkdirSync(dirname(STATE_PATH) || ".", { recursive: true });
  const tmp = `${STATE_PATH}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 1));
  renameSync(tmp, STATE_PATH);
}

function heartbeat(text) {
  try {
    mkdirSync(dirname(HEARTBEAT_PATH) || ".", { recursive: true });
    writeFileSync(HEARTBEAT_PATH, `${new Date().toISOString()} ${text}\n`);
  } catch { /* heartbeat is best-effort */ }
}

function log(msg) {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

async function placeOrder(state, order) {
  state.seq += 1;
  const clientOrderId = `mf1.${COMMIT8}.${state.seq}`;
  const body = { client_order_id: clientOrderId, symbol: order.symbol, asset_class: "prediction", side: order.side, type: "market", time_in_force: "gtc" };
  if (order.side === "buy") body.notional = order.notional.toFixed(2);
  else body.qty = String(order.qty);
  if (DRY) {
    log(`DRY ${order.side} ${order.symbol} ${order.side === "buy" ? "$" + order.notional.toFixed(2) : order.qty} id=${clientOrderId}`);
    return { dry: true };
  }
  const accepted = await api("/v1/orders", { method: "POST", body: JSON.stringify(body) });
  state.ordersPlaced += 1;
  log(`order ${order.side} ${order.symbol} ${order.side === "buy" ? "$" + order.notional.toFixed(2) : order.qty} id=${clientOrderId} status=${accepted.order?.status ?? "accepted"}`);
  return accepted;
}

async function cycle(state) {
  const [account, posDoc, instDoc, marketsByQuestion] = await Promise.all([
    api("/v1/account"),
    api("/v1/positions"),
    api("/v1/instruments?asset_class=prediction&resolution_status=open&limit=500"),
    loadMarkets(),
  ]);
  const equity = Number(account.equity ?? 0);
  const cash = Number(account.cash ?? 0);
  if (!(equity > 0)) throw new Error("equity unavailable");
  const positions = (posDoc.items || [])
    .filter((p) => String(p.symbol || "").endsWith(".POLYMARKET"))
    .map((p) => ({ symbol: p.symbol, qty: Number(p.qty ?? 0), avgPrice: Number(p.avg_price ?? p.average_price ?? 0) || null }));
  const instruments = instDoc.items || [];
  const candidates = pickCandidates(instruments, marketsByQuestion);
  const priceBySymbol = new Map(candidates.map((c) => [c.symbol, c.price]));
  // Prices for held symbols even when they fall out of the candidate band.
  const nameBySymbol = new Map(instruments.map((i) => [i.symbol, i.name]));
  for (const p of positions) {
    if (priceBySymbol.has(p.symbol)) continue;
    const m = marketsByQuestion.get(questionKey(nameBySymbol.get(p.symbol)));
    if (m) priceBySymbol.set(p.symbol, p.symbol.includes("_YES.") ? m.yesPrice : m.noPrice);
  }
  for (const p of positions) {
    const entry = state.entries[p.symbol];
    if (entry && priceBySymbol.has(p.symbol)) entry.lastPrice = priceBySymbol.get(p.symbol);
    if (!entry && p.qty > 0) {
      state.entries[p.symbol] = { price: p.avgPrice ?? priceBySymbol.get(p.symbol) ?? 0.9, lastPrice: priceBySymbol.get(p.symbol) ?? null, at: new Date().toISOString(), adopted: true };
    }
  }
  const phase = Date.now() > DEADLINE_MS ? "closed" : Date.now() > DEADLINE_MS - CFG.noNewHours * 3600e3 ? "wind-down" : "harvest";
  log(`phase=${phase} equity $${equity.toFixed(2)} cash $${cash.toFixed(2)} positions ${positions.filter((p) => p.qty > 0).length} candidates ${candidates.length} top ${candidates.slice(0, 3).map((c) => `${c.symbol}@${c.price}`).join(" ")}`);
  heartbeat(`${phase} equity=${equity.toFixed(2)} positions=${positions.filter((p) => p.qty > 0).length} orders=${state.ordersPlaced}`);

  for (const exit of planExits({ positions, entries: state.entries, priceBySymbol })) {
    try {
      await placeOrder(state, { side: "sell", symbol: exit.symbol, qty: exit.qty });
      log(`exit ${exit.reason} ${exit.symbol} @${exit.price}`);
      delete state.entries[exit.symbol];
    } catch (err) {
      log(`exit refused ${exit.symbol}: ${err.message}`);
    }
  }
  if (phase === "harvest") {
    const buys = planBuys({ equity, cash, positions, candidates, entries: state.entries });
    for (const buy of buys) {
      try {
        await placeOrder(state, { side: "buy", symbol: buy.symbol, notional: buy.notional });
        const prev = state.entries[buy.symbol];
        if (prev) {
          const oldValue = prev.price * (prev.qtyEst || 0);
          const newQty = buy.notional / Math.max(buy.price, 0.01);
          prev.qtyEst = (prev.qtyEst || 0) + newQty;
          prev.price = (oldValue + buy.notional) / Math.max(prev.qtyEst, 1e-9);
          prev.lastPrice = buy.price;
        } else {
          state.entries[buy.symbol] = { price: buy.price, lastPrice: buy.price, qtyEst: buy.notional / Math.max(buy.price, 0.01), at: new Date().toISOString() };
        }
      } catch (err) {
        log(`buy refused ${buy.symbol}: ${err.message}`);
      }
    }
  }
  saveState(state);
}

async function main() {
  if (!KEY || !COMMIT8) throw new Error("CT_API_KEY and RACE_COMMIT8 are required");
  const state = loadState();
  log(`Bold Odds Harvester up: commit8=${COMMIT8} poll=${POLL_SEC}s dry=${DRY} deadline=${new Date(DEADLINE_MS).toISOString()}`);
  for (;;) {
    try {
      await cycle(state);
    } catch (err) {
      log(`cycle error: ${err.message}`);
      heartbeat(`error ${err.message}`.slice(0, 160));
    }
    if (process.env.ONCE === "1") break;
    await new Promise((r) => setTimeout(r, POLL_SEC * 1000));
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
