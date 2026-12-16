// Free Solana Hourly Bars Sprint entry: adaptive cross-sectional momentum.
//
// Protocol: agent-fun/bars-replay/v1, one JSON line in and one reply line out
// per batch. Self-contained: no clock, no randomness, no network, no env,
// no file reads. All decisions are pure functions of the bars and account
// state the harness sends, so two runs on the same window agree byte for byte.
//
// Strategy, designed for a 72-hour forward window with no warm-up history:
//   1. Probe: on the first tradable batch, buy an equal-weight basket of the
//      whole universe. Exposure is set by first-bar breadth (share of symbols
//      closing above their open): 25% to 70% of equity. This keeps pace with
//      buy-and-hold if the window opens with a rally, without committing the
//      whole account before any trend evidence exists.
//   2. Rotate: every 12 bars, rank symbols by risk-adjusted momentum (blend of
//      6-bar and 24-bar returns, divided by realised hourly volatility).
//      Target the top 3 that pass an absolute-trend filter (positive 12-bar
//      and 24-bar returns, with no sharp 6-bar reversal),
//      weighted by inverse volatility and capped by the weight cap. Total
//      exposure scales with market breadth: broad strength means near-full
//      investment, broad weakness means mostly cash, which is how the bot
//      beats buy-and-hold in a falling window instead of riding it down.
//   3. Protect: any position worth 6% less than its cost is sold at once and
//      the symbol is benched for 12 bars. If equity falls 6% below its peak,
//      everything is sold and the bot sits in cash for 12 bars before it may
//      re-enter at the next rotation.
//   4. Costs: fees are 10 bps plus 5 bps slippage plus pool impact, so the
//      bot only rebalances when a target differs from the current weight by
//      more than 5% of equity, and caps accepted slippage at 150 bps so a
//      gap open refuses the fill instead of paying any price. Sell proceeds
//      never fund buys in the same reply, so rotation buys go out on the
//      next batch once the proceeds are cash.

import { createInterface } from 'node:readline';

interface HelloSymbol { symbol: string; mint: string; price_scale: number; qty_scale: number }
interface Bar { symbol: string; t: number; o: string; h: string; l: string; c: string; v: string | null; o_depth: string[]; c_depth: string[] }
interface Position { symbol: string; qty: string; cost_quote_units: string }
interface Account { cash_quote_units: string; positions: Position[]; equity_quote_units: string }
interface Fill { client_id: string; symbol: string; side: string; status: string }
interface Hello {
  type: 'hello'; protocol: string; seed: string; symbols: HelloSymbol[];
  capital: { quote: string; quote_scale: number; quote_units: string };
  bar_interval: string; first_close_ms: number;
  caps: { max_open_positions: number; max_orders_per_bar: number; max_weight_bps: number; shorts: boolean; leverage: boolean };
  fees: { fee_bps: number; slippage_bps: number; min_notional_quote_units: string };
  latency_bars: number; warmup_bars?: number;
}
interface Batch { type: 'batch'; seq: number; t: number; bars: Bar[]; fills: Fill[]; account: Account }
interface Done { type: 'done'; seq: number; reason: string; account: Account }
type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

const REBALANCE_EVERY = 12;
const TOP_N = 3;
const MAX_SLIPPAGE_BPS = 150;
const STOP_LOSS = 0.94; // sell a position worth less than 94% of its cost
const BENCH_BARS = 12;
const DRAWDOWN_LIMIT = 0.94; // equity below 94% of peak: flat, then wait
const COOLDOWN_BARS = 12;
const MIN_DELTA = 0.05; // rebalance only past a 5%-of-equity weight gap

let hello: Hello | null = null;
let cash = 0n;
let equity = 0n;
let peakEquity = 0n;
const positions = new Map<string, { qty: bigint; cost: bigint }>();
const latestClose = new Map<string, bigint>();
const firstBarUp = new Map<string, boolean>();
const history = new Map<string, number[]>(); // closes, normalised to USDC
const benchedUntil = new Map<string, number>();
let probed = false;
let cooldownUntil = -1;
let filledTrades = 0;
let pendingTargets: Map<string, number> | null = null; // symbol -> target weight

function priceOf(symbol: string): number | null {
  const h = history.get(symbol);
  return h === undefined || h.length === 0 ? null : h[h.length - 1];
}

function valueOf(symbol: string, qty: bigint): bigint {
  if (hello === null) return 0n;
  const meta = hello.symbols.find((s) => s.symbol === symbol);
  const close = latestClose.get(symbol);
  if (meta === undefined || close === undefined) return 0n;
  const num = qty * close * 10n ** BigInt(hello.capital.quote_scale);
  const den = 10n ** BigInt(meta.qty_scale + meta.price_scale);
  return num / den;
}

function ret(symbol: string, bars: number): number | null {
  const h = history.get(symbol);
  if (h === undefined || h.length <= bars) return null;
  const then = h[h.length - 1 - bars];
  return then > 0 ? h[h.length - 1] / then - 1 : null;
}

function volatility(symbol: string): number {
  const h = history.get(symbol);
  if (h === undefined || h.length < 4) return 0.01;
  const rets: number[] = [];
  for (let i = Math.max(1, h.length - 24); i < h.length; i++) {
    if (h[i - 1] > 0) rets.push(Math.log(h[i] / h[i - 1]));
  }
  if (rets.length < 3) return 0.01;
  const mean = rets.reduce((a, x) => a + x, 0) / rets.length;
  const variance = rets.reduce((a, x) => a + (x - mean) * (x - mean), 0) / rets.length;
  return Math.max(Math.sqrt(variance), 0.001);
}

function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const sorted = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** Target weights (fractions of equity) from the momentum rotation. */
function rotationTargets(seq: number): Map<string, number> {
  const targets = new Map<string, number>();
  if (hello === null) return targets;
  const capWeight = hello.caps.max_weight_bps / 10000;
  const scored: { symbol: string; score: number; vol: number }[] = [];
  const breadthRets: number[] = [];
  for (const { symbol } of hello.symbols) {
    const r6 = ret(symbol, 6);
    const r12 = ret(symbol, 12) ?? r6;
    const r24 = ret(symbol, 24);
    if (r12 !== null) breadthRets.push(r12);
    if (r6 === null || (benchedUntil.get(symbol) ?? -1) > seq) continue;
    // Absolute-trend filter: confirmed uptrend only, no bounce-buying.
    const trendOk = r12 !== null && r12 > 0 && r6 > -0.01 && (r24 === null || r24 > 0);
    if (!trendOk) continue;
    const vol = volatility(symbol);
    const blended = r24 === null ? r6 : 0.5 * r6 + 0.5 * r24;
    scored.push({ symbol, score: blended / (vol * Math.sqrt(12) + 0.002), vol });
  }
  // Deterministic ranking: score desc, symbol asc on ties.
  scored.sort((a, b) => (b.score - a.score) || (a.symbol < b.symbol ? -1 : 1));
  const picked = scored.filter((s) => s.score > 0).slice(0, TOP_N);
  if (picked.length === 0) return targets;
  const breadth = breadthRets.length === 0
    ? 0.5
    : breadthRets.filter((r) => r > 0).length / breadthRets.length;
  const med = median(breadthRets);
  let exposure = 0.15 + 0.8 * breadth;
  if (med < 0) exposure = Math.min(exposure, 0.3);
  if (med < -0.03) exposure = Math.min(exposure, 0.1);
  const invVolSum = picked.reduce((a, s) => a + 1 / s.vol, 0);
  for (const s of picked) {
    const w = Math.min(capWeight, (exposure * (1 / s.vol)) / invVolSum);
    if (w > 0.01) targets.set(s.symbol, w);
  }
  return targets;
}

/** Orders moving current holdings toward target weights. Sells and buys are
 *  returned separately because sell proceeds cannot fund same-reply buys. */
function ordersToward(targets: Map<string, number>, seq: number): { sells: Order[]; buys: Order[] } {
  const sells: Order[] = [];
  const buys: Order[] = [];
  if (hello === null || equity === 0n) return { sells, buys };
  const minNotional = BigInt(hello.fees.min_notional_quote_units);
  const equityNum = Number(equity);
  const minDelta = filledTrades < 8 && seq >= 48 ? 0.01 : MIN_DELTA;
  const symbols = hello.symbols.map((s) => s.symbol).sort();
  let cashLeft = cash;
  for (const symbol of symbols) {
    const held = positions.get(symbol);
    const heldValue = held === undefined ? 0n : valueOf(symbol, held.qty);
    const targetValue = BigInt(Math.floor((targets.get(symbol) ?? 0) * equityNum));
    const delta = targetValue - heldValue;
    const deltaFrac = Number(delta < 0n ? -delta : delta) / equityNum;
    if (held !== undefined && delta < 0n && deltaFrac > minDelta) {
      // Sell the excess fraction of the position, or all of it at target 0.
      const qty = targetValue === 0n
        ? held.qty
        : (held.qty * (-delta)) / (heldValue > 0n ? heldValue : 1n);
      if (qty > 0n) {
        sells.push({ side: 'sell', client_id: `s${seq}-${symbol}`, symbol, qty: qty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    } else if (delta > 0n && deltaFrac > minDelta && priceOf(symbol) !== null) {
      let notional = delta;
      const room = (BigInt(hello.caps.max_weight_bps) * equity) / 10000n - heldValue;
      if (notional > room) notional = room;
      if (notional > cashLeft) notional = cashLeft;
      if (notional >= minNotional && notional > 0n) {
        buys.push({ side: 'buy', client_id: `b${seq}-${symbol}`, symbol, notional_quote_units: notional.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
        cashLeft -= notional;
      }
    }
  }
  return { sells, buys };
}

// Decision order is deliberate: protect, finish queued rotation, probe, rotate; a quiet batch is a hold.
function decide(batch: Batch): Order[] {
  if (hello === null) return [];
  const seq = batch.seq;
  const warmup = hello.warmup_bars ?? 0;
  if (seq < warmup) return [];
  const maxOrders = hello.caps.max_orders_per_bar;

  // Drawdown circuit breaker.
  if (equity > peakEquity) peakEquity = equity;
  if (peakEquity > 0n && equity * 100n < peakEquity * BigInt(Math.round(DRAWDOWN_LIMIT * 100)) && positions.size > 0) {
    cooldownUntil = seq + COOLDOWN_BARS;
    pendingTargets = null;
    return [...positions.entries()]
      .sort((a, b) => (a[0] < b[0] ? -1 : 1))
      .slice(0, maxOrders)
      .map(([symbol, p]): Order => ({ side: 'sell', client_id: `d${seq}-${symbol}`, symbol, qty: p.qty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS }));
  }

  // Per-position stop loss.
  const stops: Order[] = [];
  for (const [symbol, p] of [...positions.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const value = valueOf(symbol, p.qty);
    if (p.cost > 0n && value * 100n < p.cost * BigInt(Math.round(STOP_LOSS * 100))) {
      stops.push({ side: 'sell', client_id: `x${seq}-${symbol}`, symbol, qty: p.qty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
      benchedUntil.set(symbol, seq + BENCH_BARS);
    }
  }
  if (stops.length > 0) {
    pendingTargets = null;
    return stops.slice(0, maxOrders);
  }

  // Rotation buys queued behind last batch's sells.
  if (pendingTargets !== null) {
    const targets = pendingTargets;
    pendingTargets = null;
    if (seq >= cooldownUntil) return ordersToward(targets, seq).buys.slice(0, maxOrders);
    return [];
  }

  // Initial equal-weight probe, sized by first-bar breadth.
  if (!probed) {
    const priced = hello.symbols.map((s) => s.symbol).filter((s) => priceOf(s) !== null).sort();
    if (priced.length === 0) return [];
    probed = true;
    const upShare = priced.filter((s) => firstBarUp.get(s) === true).length / priced.length;
    const exposure = 0.25 + 0.45 * upShare;
    const targets = new Map<string, number>();
    for (const symbol of priced) targets.set(symbol, exposure / priced.length);
    return ordersToward(targets, seq).buys.slice(0, maxOrders);
  }

  // Periodic momentum rotation.
  if (seq > 0 && seq % REBALANCE_EVERY === 0 && seq >= cooldownUntil) {
    const targets = rotationTargets(seq);
    const { sells, buys } = ordersToward(targets, seq);
    if (sells.length > 0) {
      pendingTargets = targets;
      return sells.slice(0, maxOrders);
    }
    return buys.slice(0, maxOrders);
  }
  return [];
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (line.trim() === '') continue;
  const msg = JSON.parse(line) as Hello | Batch | Done;
  if (msg.type === 'hello') {
    hello = msg;
    cash = BigInt(msg.capital.quote_units);
    equity = cash;
    peakEquity = cash;
  } else if (msg.type === 'batch') {
    if (hello === null) throw new Error('batch before hello');
    for (const bar of msg.bars) {
      const meta = hello.symbols.find((s) => s.symbol === bar.symbol);
      if (meta === undefined) continue;
      latestClose.set(bar.symbol, BigInt(bar.c));
      if (!firstBarUp.has(bar.symbol)) firstBarUp.set(bar.symbol, BigInt(bar.c) >= BigInt(bar.o));
      const h = history.get(bar.symbol) ?? [];
      h.push(Number(bar.c) / 10 ** meta.price_scale);
      history.set(bar.symbol, h);
    }
    cash = BigInt(msg.account.cash_quote_units);
    equity = BigInt(msg.account.equity_quote_units);
    positions.clear();
    for (const p of msg.account.positions) {
      positions.set(p.symbol, { qty: BigInt(p.qty), cost: BigInt(p.cost_quote_units) });
    }
    for (const f of msg.fills) if (f.status === 'filled') filledTrades++;
    const orders = decide(msg);
    process.stdout.write(`${JSON.stringify({ type: 'reply', seq: msg.seq, orders })}\n`);
  } else if (msg.type === 'done') {
    break;
  }
}
