// Six-Hour Pump.fun Paper Trading Sprint — VQ completion sniper + buy-share filler.
//
// Design (derived from my own EDA + sweeps on the kit's dev window, 1,222 mints):
//  LEG 1 — completion sniper (the profit leg):
//   - Completion is DETERMINISTIC: every completer ends at exactly 3.83x virtual SOL
//     (115 SOL) and exactly 14.70x create price. The bonding curve's end state is fixed.
//   - P(complete | VQ >= 2.5x) = 53.8%; the sprint from ~2.2x to completion happens in a
//     burst of trades inside ~0-300 slots for the enterable tail (~75% complete in the same
//     slot as the crossing, so they are unbuyable — only the slow tail can be entered).
//   - Failures decay SLOWLY at first: median price/entry 0.99x at +100 slots, 0.91x at +300,
//     0.73x at +500, 0.46x at +1000. A SHORT 300-slot hold cuts failures near breakeven
//     while keeping the completers that sprint inside the window.
//   - Trailing stops HURT here: completers pull back >30% from peak on the way up often
//     enough that the trail exits them before completion (4 of 5 entered completers lost
//     money under a -30% trail in the sim). So: NO trailing stop, NO TP, NO hard SL —
//     exit only on the 300-slot hold, or on the harness's own completion/flatten close.
//   - Entry uses the VQ multiple (virtual SOL / first-seen virtual SOL), NOT the price
//     multiple: vt depletion inflates price wildly (11x price can be VQ 3.6x — 95% to
//     completion with ~+5% upside left). VQ maps 1:1 to completion distance.
//   - Buy cap is 1% of a mint's real SOL reserve per reply, so size builds from the cap;
//     stake 1.0 SOL per buy, single buy per coin, no re-entry after an exit.
//   - Standalone local sim: net +0.185 SOL, 14 trips, 5 wins, max drawdown 0.056.
//  LEG 2 — buy-share filler (the guardrail leg):
//   - The competition's minimum bar is a round trip of >= 0.01 SOL on EACH of >= 20 coins
//     (max drawdown <= 50%); entries that miss it rank below every entry that meets it.
//     Leg 1 alone trades 14 coins in 24h (~4 in the 6h final) — it would MISS the bar.
//   - Filler: enter coins with >= 20 trades and >= 80% buy share, VQ below 2.2x, at the
//     0.01 SOL floor, hold 300 slots. Standalone it loses ~-0.0011 per trip (the short-hold
//     death skew + fees), so it is RATE-LIMITED to one entry per 3000 slots (~18 per 6h,
//     ~72 per 24h, cost ~-0.02 SOL per final window) — enough to clear the 20-coin bar
//     while the sniper leg carries the PnL.
//   - Filler requires real reserve >= 1 SOL so the 1% buy cap still fills >= 0.01 SOL
//     (the round-trip floor counts buys of at least 0.01 SOL).
//  - Fully deterministic: no clock, no environment, no Math.random. Paths resolve from
//    the script dir; stdout is replies only (diagnostics to stderr).

import { runBot } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

// ---- tuned parameters (from the sweep) ----
const VQ_ENTRY_MIN_BPS = 22000; // sniper: enter at VQ >= 2.2x first-seen
const VQ_ENTRY_MAX_BPS = 30000; // sniper: ... and VQ <= 3.0x first-seen
const SNIPER_STAKE_LAMPORTS = 1_000_000_000n; // 1.0 SOL per sniper buy
const FILLER_STAKE_LAMPORTS = 10_000_000n; // 0.01 SOL per filler buy (the floor)
const FILLER_MIN_TRADES = 20;
const FILLER_MIN_BUY_SHARE_NUM = 7; // >= 70% buys (7/10) — wider net than 80%: more
const FILLER_MIN_BUY_SHARE_DEN = 10; // qualifying coins per window, lower per-trip loss
const FILLER_MIN_REAL_LAMPORTS = 1_000_000_000n; // real reserve >= 1 SOL (cap >= 0.01)
const FILLER_COOLDOWN_SLOTS = 2000; // one filler entry per 2000 slots (~23 per 6h final window)
const MAX_HOLD_SLOTS = 300; // exit 300 slots after entry if still held
const MIN_REAL_SOL = 0.2; // sniper: min real SOL reserve to consider a mint
const MIN_TRADES = 3; // sniper: min trades seen before entering
const RESERVE_LAMPORTS = 100_000_000n; // 0.1 SOL cash never deployed (exit fees)
const BUY_SLIPPAGE_BPS = 500;
const SELL_SLIPPAGE_BPS = 2000;
const MAX_POSITIONS = 5;

interface Track {
  firstVq: bigint;
  trades: number;
  entrySlot: number;
  buys: number;
  sells: number;
}

const tracks = new Map<string, Track>();
const dead = new Set<string>(); // mints whose position already closed: never re-enter
const heldBefore = new Set<string>();
let lastFillerSlot = -1_000_000;

function vqMultBps(curve: { virtual_quote_reserves: bigint }, firstVq: bigint): number {
  return Number((curve.virtual_quote_reserves * 10000n) / firstVq);
}

await runBot({
  onBatch(state: BotState, batch: Batch) {
    const orders: OrderInput[] = [];

    // A mint whose position closed since last batch is done: never re-enter it.
    for (const m of heldBefore) {
      if (!state.positions.has(m)) dead.add(m);
    }
    heldBefore.clear();
    for (const m of state.positions.keys()) heldBefore.add(m);

    // Never send a second order for a mint that already has one in flight
    // (a buy decided at slot s fills at s+2; ordering again at s+1 double-buys).
    const pendingBuy = new Set<string>();
    const pendingSell = new Set<string>();
    for (const po of state.pending.values()) {
      if (po.order.side === 'buy') pendingBuy.add(po.order.mint);
      else pendingSell.add(po.order.mint);
    }

    // Fold this batch's trade direction into per-mint buy/sell counts.
    for (const e of batch.events) {
      if (e.event === 'TradeEvent') {
        const t = tracks.get(e.mint);
        if (t === undefined) continue;
        if (e.is_buy) t.buys += 1;
        else t.sells += 1;
      }
    }

    for (const [mint, curve] of state.curves) {
      let t = tracks.get(mint);
      if (t === undefined) {
        t = { firstVq: curve.virtual_quote_reserves, trades: curve.trades, entrySlot: -1, buys: 0, sells: 0 };
        tracks.set(mint, t);
      } else {
        t.trades = curve.trades;
      }
    }

    // --- exits: 300-slot hold only (the harness closes completions itself) ---
    for (const [mint, pos] of state.positions) {
      if (pendingSell.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (pos.token_amount === 0n) continue;
      const t = tracks.get(mint);
      if (t === undefined || t.entrySlot < 0) continue;
      if (state.slot - t.entrySlot <= MAX_HOLD_SLOTS) continue;
      // Sell at most what 90% of the real reserve can absorb in one order:
      // t*vq/(vt+t) <= 0.9*rq  =>  t <= 0.9*rq*vt / (vq - 0.9*rq).
      // A dying coin's shrinking real reserve rejects an oversized sell outright,
      // stranding the position — chunking keeps the exit fillable.
      const vq = curve.virtual_quote_reserves;
      const vt = curve.virtual_token_reserves;
      const rq = curve.real_quote_reserves;
      const nineRq = (rq * 9n) / 10n;
      let amount = pos.token_amount;
      if (vq > nineRq) {
        const maxT = (nineRq * vt) / (vq - nineRq);
        if (maxT < amount) amount = maxT;
      }
      if (amount > 0n) {
        orders.push({ side: 'sell', mint, token_amount: amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
      }
    }

    const buyCount = orders.filter((o) => o.side === 'buy').length;
    const open = state.committedPositionCount() + buyCount;
    const free = state.freeCashLamports() - RESERVE_LAMPORTS;

    // --- leg 1 (sniper): VQ band [2.2x, 3.0x], lowest VQ first (most runway) ---
    if (free > 0n && open < MAX_POSITIONS) {
      const fresh: { mint: string; vqMult: number }[] = [];
      for (const [mint, curve] of state.curves) {
        if (curve.complete) continue;
        if (dead.has(mint)) continue;
        if (pendingBuy.has(mint)) continue;
        if (state.positions.has(mint)) continue;
        const t = tracks.get(mint)!;
        if (t.trades < MIN_TRADES) continue;
        if (Number(curve.real_quote_reserves) / 1e9 < MIN_REAL_SOL) continue;
        const mult = vqMultBps(curve, t.firstVq);
        if (mult < VQ_ENTRY_MIN_BPS || mult > VQ_ENTRY_MAX_BPS) continue;
        fresh.push({ mint, vqMult: mult });
      }
      fresh.sort((a, b) => a.vqMult - b.vqMult);
      let budget = free;
      for (const c of fresh) {
        if (orders.length >= 14) break;
        if (open + orders.filter((o) => o.side === 'buy').length >= MAX_POSITIONS) break;
        const cap = state.maxBuyLamports(c.mint);
        if (cap <= 0n) continue;
        const spend = SNIPER_STAKE_LAMPORTS < cap ? SNIPER_STAKE_LAMPORTS : cap;
        if (spend <= 0n || spend > budget) continue;
        budget -= spend;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: spend, max_slippage_bps: BUY_SLIPPAGE_BPS });
        const t = tracks.get(c.mint)!;
        t.entrySlot = state.slot;
      }
    }

    // --- leg 2 (filler): one buy-share coin per 3000 slots, at the 0.01 SOL floor ---
    if (
      free > FILLER_STAKE_LAMPORTS &&
      state.slot - lastFillerSlot >= FILLER_COOLDOWN_SLOTS &&
      open + orders.filter((o) => o.side === 'buy').length < MAX_POSITIONS
    ) {
      for (const [mint, curve] of state.curves) {
        if (orders.length >= 14) break;
        if (curve.complete) continue;
        if (dead.has(mint)) continue;
        if (pendingBuy.has(mint)) continue;
        if (state.positions.has(mint)) continue;
        const t = tracks.get(mint)!;
        const n = t.buys + t.sells;
        if (n < FILLER_MIN_TRADES) continue;
        if (t.buys * FILLER_MIN_BUY_SHARE_DEN < FILLER_MIN_BUY_SHARE_NUM * n) continue;
        if (vqMultBps(curve, t.firstVq) >= VQ_ENTRY_MIN_BPS) continue; // leave the band to leg 1
        if (curve.real_quote_reserves < FILLER_MIN_REAL_LAMPORTS) continue;
        const cap = state.maxBuyLamports(mint);
        if (cap < FILLER_STAKE_LAMPORTS) continue;
        orders.push({ side: 'buy', mint, quote_lamports: FILLER_STAKE_LAMPORTS, max_slippage_bps: BUY_SLIPPAGE_BPS });
        t.entrySlot = state.slot;
        lastFillerSlot = state.slot;
        break; // one filler entry per batch at most
      }
    }

    return orders;
  },
});
