// Top-3 Vol-Adjusted Momentum, 4-Hour Clock, 12% Guard.
// Revision of our proven Top-3 momentum book for the Dec 22 hourly
// field: raw momentum over-rewards the wildest memecoin, so each
// symbol's blended 24h/6h momentum is divided by its own hourly
// return volatility before ranking. Only the top three with a
// positive score are held, everything else sits in cash, the book
// rebalances every four hours instead of six, and a tighter
// twelve-percent trailing guard flattens it outright.
import { BPS, runBars, type OrderInput } from './vendor/makefun-bars.ts';

const history = new Map<string, number[]>();
let peak = 0n;
let halted = false;

// Guard rails, named so the book's risk posture is auditable:
// the trailing stop flattens at eighty-eight percent of peak,
// a candidate needs a vol-adjusted score above the entry bar,
// and no more than three names are ever held at once.
const TRAILING_STOP_PCT = 88n;
const ENTRY_SCORE_BAR = 0.35;
const MAX_POSITIONS = 3;

await runBars({
  onBatch(state) {
    for (const s of state.hello.symbols) {
      const c = state.close(s.symbol);
      if (c === null) continue;
      const h = history.get(s.symbol) ?? [];
      h.push(Number(c));
      if (h.length > 72) h.shift();
      history.set(s.symbol, h);
    }
    if (state.warmingUp) return [];
    if (state.equity > peak) peak = state.equity;
    const orders: OrderInput[] = [];
    const sellAll = () => {
      for (const [symbol, p] of state.positions) {
        if (p.qty > 0n) orders.push({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: 300 });
      }
    };
    if (!halted && peak > 0n && state.equity * 100n < peak * TRAILING_STOP_PCT) {
      halted = true;
      sellAll();
      return orders;
    }
    if (halted) return [];
    const seq = state.seq - state.warmupBars;
    if (seq % 4 !== 0) return [];
    const scored = state.hello.symbols
      .map((s) => s.symbol)
      .map((symbol) => {
        const h = history.get(symbol) ?? [];
        if (h.length < 25) return { symbol, score: -Infinity };
        const now = h[h.length - 1];
        const mom24 = now / h[h.length - 25] - 1;
        const mom6 = now / h[h.length - 7] - 1;
        const rets: number[] = [];
        for (let i = h.length - 24; i < h.length; i++) rets.push(h[i] / h[i - 1] - 1);
        const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
        const vol = Math.sqrt(rets.reduce((a, r) => a + (r - mean) ** 2, 0) / rets.length);
        const raw = 0.65 * mom24 + 0.35 * mom6;
        // Hysteresis: a name already held keeps a small incumbency
        // bonus so the four-hour clock does not churn the book for
        // a ranking gap smaller than the round-trip fee.
        const incumbency = state.positions.has(symbol) ? 0.08 : 0;
        return { symbol, score: raw / Math.max(vol, 0.004) + incumbency };
      })
      .filter((x) => x.score > ENTRY_SCORE_BAR)
      .sort((a, b) => b.score - a.score)
      .slice(0, MAX_POSITIONS);
    const wanted = new Set(scored.map((x) => x.symbol));
    for (const [symbol, p] of state.positions) {
      if (!wanted.has(symbol) && p.qty > 0n) {
        orders.push({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: 300 });
      }
    }
    const fresh = scored.filter((x) => !state.positions.has(x.symbol));
    if (fresh.length > 0 && state.cash > 0n) {
      const { caps, fees } = state.hello;
      const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
      const even = (state.cash * 92n) / 100n / BigInt(Math.max(scored.length, 1));
      const slice = even < byWeight ? even : byWeight;
      if (slice >= BigInt(fees.min_notional_quote_units)) {
        for (const x of fresh) {
          orders.push({ side: 'buy', symbol: x.symbol, notional_quote_units: slice, max_slippage_bps: 300 });
        }
      }
    }
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
