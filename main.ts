// "Breakout, Not Chop" — hourly Solana bars, 72-bar forward window.
//
// Buy-and-hold is the bar, so cash is a position too: this bot only
// owns a coin while it is demonstrably breaking out, and otherwise
// lets the baseline carry the market risk alone. Every three bars
// each symbol is scored by its 12-hour return divided by the
// volatility that return cost (a poor man's Sharpe over half a
// day), and must also be trading in the top slice of its own
// 48-hour range — momentum that has already given the move back
// does not count. The best three qualifiers are held at 25/20/15%
// by rank, so conviction, not equality, sets the sizing.
//
// Exits are mechanical and checked on the same cadence: a holding
// leaves when it drops out of the qualifying set, falls 7% under
// cost, or retraces 8% from the highest close seen since entry.
// Exits go out alone so proceeds settle before buys lean on them,
// and a 3%-of-equity drift band keeps fees for real decisions.
// Deterministic throughout: no clock, no dice, ties by symbol.
import { runBars, type OrderInput } from "./vendor/makefun-bars.ts";

const MEMORY = 160;
const CADENCE = 3;
const MAX_HELD = 3;
const WEIGHTS = [2500, 2000, 1500];
const SLIPPAGE = 200;

const history = new Map<string, number[]>();
const peak = new Map<string, number>();
let lastCheck = -CADENCE;

function score(xs: number[]): number | null {
  if (xs.length < 49) return null;
  const now = xs[xs.length - 1];
  const day = xs.slice(-48);
  const hi = Math.max(...day);
  const lo = Math.min(...day);
  // Must sit near the top of its two-day range, not merely above
  // the middle: a breakout that has slipped back into the pack is
  // chop wearing a costume.
  if (hi <= lo || now < lo + 0.85 * (hi - lo)) return null;
  const ret12 = Math.log(now / xs[xs.length - 13]);
  if (ret12 <= 0) return null;
  let sq = 0;
  for (let i = xs.length - 12; i < xs.length; i++) {
    const step = Math.log(xs[i] / xs[i - 1]);
    sq += step * step;
  }
  const vol = Math.sqrt(sq) + 1e-9;
  const sharpe = ret12 / vol;
  return sharpe > 0.75 ? sharpe : null;
}

await runBars({
  onBatch(state) {
    for (const info of state.hello.symbols) {
      const close = state.close(info.symbol);
      if (close === null) continue;
      const price = Number(close) / 10 ** info.price_scale;
      const series = history.get(info.symbol) ?? [];
      series.push(price);
      if (series.length > MEMORY) series.shift();
      history.set(info.symbol, series);
      if (state.positions.has(info.symbol)) {
        peak.set(info.symbol, Math.max(peak.get(info.symbol) ?? price, price));
      }
    }
    if (state.warmingUp || state.seq - lastCheck < CADENCE) return [];
    lastCheck = state.seq;

    const board = state.hello.symbols
      .map((s) => s.symbol)
      .map((symbol) => ({ symbol, score: score(history.get(symbol) ?? []) }))
      .filter((r): r is { symbol: string; score: number } => r.score !== null)
      .sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1))
      .slice(0, MAX_HELD);
    const wanted = new Set(board.map((r) => r.symbol));

    const exits: OrderInput[] = [];
    for (const [symbol, pos] of state.positions) {
      if (pos.qty <= 0n) continue;
      const worth = state.value(symbol, pos.qty);
      const xs = history.get(symbol) ?? [];
      const price = xs[xs.length - 1] ?? 0;
      const underwater = pos.cost > 0n && Number(worth) < 0.93 * Number(pos.cost);
      const retraced = price > 0 && price < 0.92 * (peak.get(symbol) ?? price);
      if (!wanted.has(symbol) || underwater || retraced) {
        exits.push({ side: "sell", symbol, qty: pos.qty, max_slippage_bps: SLIPPAGE });
        peak.delete(symbol);
      }
    }
    if (exits.length > 0) return exits;

    const band = (300n * state.equity) / 10_000n;
    const floor = BigInt(state.hello.fees.min_notional_quote_units);
    const orders: OrderInput[] = [];
    let cash = state.cash;
    board.forEach((row, rank) => {
      const target = (BigInt(WEIGHTS[rank]) * state.equity) / 10_000n;
      const held = state.positions.get(row.symbol);
      const worth = held ? state.value(row.symbol, held.qty) : 0n;
      if (held && worth > target + band) {
        const qty = (held.qty * (worth - target)) / worth;
        if (qty > 0n) orders.push({ side: "sell", symbol: row.symbol, qty, max_slippage_bps: SLIPPAGE });
      } else if (worth + band < target) {
        let notional = target - worth;
        const room = state.weightRoom(row.symbol);
        if (notional > room) notional = room;
        if (notional > cash) notional = cash;
        if (notional >= floor) {
          orders.push({ side: "buy", symbol: row.symbol, notional_quote_units: notional, max_slippage_bps: SLIPPAGE });
          cash -= notional;
          const xs = history.get(row.symbol) ?? [];
          if (xs.length) peak.set(row.symbol, xs[xs.length - 1]);
        }
      }
    });
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
