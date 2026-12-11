// Sharpest Survivor: a momentum scalper for the pump.fun 6h paper replay.
//
// Idea in one line: only buy young curves that already show broad, repeated
// buy pressure with real SOL behind them, size small, and leave fast on
// take-profit, trailing giveback, stop-loss, or a hard time stop.
//
// Guardrails it is built around: at least 20 round trips of >= 0.01 SOL on
// distinct coins, max drawdown far under 50%, net PnL above holding cash.
// Every decision is a pure function of the batch stream, so two executions
// produce byte-identical order logs.

import { runBot, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;

// --- entry filters -------------------------------------------------------
const MIN_REAL_SOL = 10n * SOL; // curve must already hold real SOL
const MAX_REAL_SOL = 60n * SOL; // ...but not be nearly graduated
const MIN_TRADES = 50; // observed trade events before we trust it
const MIN_BUYERS = 24; // distinct buyer wallets seen
const MIN_BUY_SHARE = 0.78; // buys / (buys + sells) over recent flow
const MIN_NET_INFLOW = 3n * SOL; // net buy SOL minus sell SOL, recent window
const MAX_AGE_SLOTS = 9_000; // only young curves (~1 hour of slots)
const MIN_MOMENTUM = 1.5; // price vs first observed price
const MAX_MOMENTUM = 3.2; // already vertical: too late, skip

// --- sizing and exits ----------------------------------------------------
const BASE_SIZE = 100_000_000n; // 0.06 SOL per entry
const STRONG_SIZE = 160_000_000n; // 0.11 SOL when flow is exceptional
const MAX_POSITIONS = 4;
const TAKE_PROFIT = 1.65; // sell everything at +42%
const TRAIL_ARM = 1.2; // trailing stop arms at +20%
const TRAIL_GIVEBACK = 0.88; // exit if price falls to 88% of the peak
const STOP_LOSS = 0.85; // hard exit at -20%
const MAX_HOLD_SLOTS = 1_800; // ~24 minutes, then leave regardless
const STALE_SLOTS = 900; // no trade on the curve for ~6 minutes: leave
const COOLDOWN_SLOTS = 1_800; // after exiting a mint, never re-enter soon
const BUY_SLIPPAGE_BPS = 900;
const SELL_SLIPPAGE_BPS = 1_500;

interface MintStats {
  firstSlot: number;
  firstPrice: number;
  lastPrice: number;
  lastTradeSlot: number;
  trades: number;
  buyers: Set<string>;
  recentBuys: number;
  recentSells: number;
  recentNet: bigint;
  window: Array<{ slot: number; buy: boolean; sol: bigint }>;
}

interface OpenTrade {
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
  spent: bigint;
}

const stats = new Map<string, MintStats>();
const open = new Map<string, OpenTrade>();
const exitedAt = new Map<string, number>();
const pendingBuy = new Set<string>();
const pendingSell = new Set<string>();
let roundTrips = 0;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function observe(state: BotState, batch: { slot: number; events: readonly unknown[] }): void {
  for (const raw of batch.events) {
    const ev = raw as Record<string, unknown>;
    if (ev.event === 'CreateEvent') {
      const mint = String(ev.mint);
      if (!stats.has(mint)) {
        stats.set(mint, {
          firstSlot: batch.slot,
          firstPrice: priceOf(BigInt(String(ev.virtual_quote_reserves)), BigInt(String(ev.virtual_token_reserves))),
          lastPrice: 0,
          lastTradeSlot: batch.slot,
          trades: 0,
          buyers: new Set(),
          recentBuys: 0,
          recentSells: 0,
          recentNet: 0n,
          window: [],
        });
      }
      continue;
    }
    if (ev.event !== 'TradeEvent') continue;
    const mint = String(ev.mint);
    let s = stats.get(mint);
    const price = priceOf(BigInt(String(ev.virtual_quote_reserves)), BigInt(String(ev.virtual_token_reserves)));
    if (!s) {
      s = {
        firstSlot: batch.slot,
        firstPrice: price,
        lastPrice: price,
        lastTradeSlot: batch.slot,
        trades: 0,
        buyers: new Set(),
        recentBuys: 0,
        recentSells: 0,
        recentNet: 0n,
        window: [],
      };
      stats.set(mint, s);
    }
    s.trades += 1;
    s.lastPrice = price;
    s.lastTradeSlot = batch.slot;
    const isBuy = ev.is_buy === true;
    const sol = BigInt(String(ev.quote_amount ?? ev.sol_amount ?? '0'));
    if (isBuy) s.buyers.add(String(ev.user));
    s.window.push({ slot: batch.slot, buy: isBuy, sol });
    // keep roughly the last 1500 slots of flow
    while (s.window.length > 0 && batch.slot - s.window[0].slot > 1_500) s.window.shift();
    s.recentBuys = 0;
    s.recentSells = 0;
    s.recentNet = 0n;
    for (const w of s.window) {
      if (w.buy) {
        s.recentBuys += 1;
        s.recentNet += w.sol;
      } else {
        s.recentSells += 1;
        s.recentNet -= w.sol;
      }
    }
    void state;
  }
}

function syncFills(batch: { slot: number; fills: readonly unknown[] }): void {
  for (const raw of batch.fills) {
    const f = raw as Record<string, unknown>;
    const mint = String(f.mint);
    if (f.side === 'buy') {
      pendingBuy.delete(mint);
      if (f.status === 'filled' && !open.has(mint)) {
        const s = stats.get(mint);
        open.set(mint, {
          entrySlot: batch.slot,
          entryPrice: s && s.lastPrice > 0 ? s.lastPrice : 1,
          peakPrice: s && s.lastPrice > 0 ? s.lastPrice : 1,
          spent: BigInt(String(f.quote_lamports ?? '0')),
        });
      }
    } else if (f.side === 'sell') {
      pendingSell.delete(mint);
      if (f.status === 'filled' && open.has(mint)) {
        open.delete(mint);
        exitedAt.set(mint, batch.slot);
        roundTrips += 1;
      }
    }
  }
}

function exitOrders(state: BotState, slot: number): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, trade] of open) {
    if (pendingSell.has(mint)) continue;
    const holding = state.positions.get(mint);
    if (!holding || holding.token_amount === 0n) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (price <= 0) continue;
    if (price > trade.peakPrice) trade.peakPrice = price;
    const ratio = price / trade.entryPrice;
    const s = stats.get(mint);
    const heldSlots = slot - trade.entrySlot;
    const stale = s ? slot - s.lastTradeSlot > STALE_SLOTS : false;
    const shouldExit =
      ratio >= TAKE_PROFIT ||
      ratio <= STOP_LOSS ||
      (trade.peakPrice / trade.entryPrice >= TRAIL_ARM && price <= trade.peakPrice * TRAIL_GIVEBACK) ||
      heldSlots >= MAX_HOLD_SLOTS ||
      (stale && heldSlots > 300);
    if (shouldExit) {
      pendingSell.add(mint);
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS,
      });
    }
  }
  return orders;
}

function entryOrders(state: BotState, slot: number): OrderInput[] {
  const orders: OrderInput[] = [];
  const slotsFree = MAX_POSITIONS - open.size - pendingBuy.size;
  if (slotsFree <= 0) return orders;
  const cash = state.freeCashLamports();
  if (cash < BASE_SIZE * 2n) return orders;

  interface Candidate { mint: string; score: number; strong: boolean }
  const candidates: Candidate[] = [];
  for (const [mint, s] of stats) {
    if (open.has(mint) || pendingBuy.has(mint)) continue;
    const exited = exitedAt.get(mint);
    if (exited !== undefined && slot - exited < COOLDOWN_SLOTS) continue;
    if (slot - s.firstSlot > MAX_AGE_SLOTS) continue;
    if (s.trades < MIN_TRADES) continue;
    if (s.buyers.size < MIN_BUYERS) continue;
    const flow = s.recentBuys + s.recentSells;
    if (flow < 10) continue;
    const buyShare = s.recentBuys / flow;
    if (buyShare < MIN_BUY_SHARE) continue;
    if (s.recentNet < MIN_NET_INFLOW) continue;
    if (s.firstPrice <= 0 || s.lastPrice <= 0) continue;
    const momentum = s.lastPrice / s.firstPrice;
    if (momentum < MIN_MOMENTUM || momentum > MAX_MOMENTUM) continue;
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    if (curve.real_quote_reserves < MIN_REAL_SOL) continue;
    if (curve.real_quote_reserves > MAX_REAL_SOL) continue;
    const score =
      buyShare * 3 +
      Math.min(s.buyers.size, 40) / 40 +
      Math.min(Number(s.recentNet) / Number(SOL), 4) / 2 +
      Math.min(momentum, 3) / 3;
    candidates.push({ mint, score, strong: buyShare >= 0.78 && s.buyers.size >= 16 });
  }
  candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
  for (const c of candidates.slice(0, slotsFree)) {
    const curve = state.curves.get(c.mint);
    if (!curve) continue;
    // harness cap: order <= 1% of real reserves; stay safely under it
    const cap = curve.real_quote_reserves / 120n;
    let size = c.strong ? STRONG_SIZE : BASE_SIZE;
    if (size > cap) size = cap;
    if (size < 20_000_000n) continue; // under 0.02 SOL is not worth the fees
    pendingBuy.add(c.mint);
    orders.push({
      side: 'buy',
      mint: c.mint,
      quote_lamports: size,
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
  }
  return orders;
}

await runBot({
  onBatch(state, batch) {
    observe(state, batch);
    syncFills(batch);
    const exits = exitOrders(state, batch.slot);
    const entries = entryOrders(state, batch.slot);
    void roundTrips;
    return [...exits, ...entries].slice(0, 16);
  },
});
