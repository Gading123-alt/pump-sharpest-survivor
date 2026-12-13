// Momentum sniper for the pump.fun 6h paper sprint.
// Buys young coins whose early flow is dominated by many distinct buyers
// pushing price up, then exits on take-profit, stop-loss, a trailing stop
// from the peak, or a hard time stop. One round trip per mint, ever.
const P = {
  maxAgeSlots: 900, // only coins younger than ~6 minutes
  minTrades: 30,
  minBuySol: 10,
  minBuyShare: 0.86,
  maxBuyShare: 1.0,
  minBuyers: 24,
  minRise: 1.2, // price vs first seen
  maxRise: 3.0, // already vertical: skip
  minRealSol: 8,
  maxRealSol: 70,
  maxPullback: 1.0, // price / peak price ceiling at entry
  buySol: 0.1,
  takeProfit: 1.5,
  stopLoss: 0.8,
  trailArm: 1.25,
  trailDrop: 0.85,
  timeStopSlots: 600,
  maxPositions: 5,
};

type Coin = {
  born: number;
  trades: number;
  buySol: number;
  sellSol: number;
  buyers: Set<string>;
  firstPrice: number;
  price: number;
  peak: number;
  creator: string;
  creatorSold: boolean;
  realSol: number;
  done: boolean;
  traded: boolean;
};
type Pos = { entryPrice: number; peak: number; born: number; amount: string };

const coins = new Map<string, Coin>();
const positions = new Map<string, Pos>();
const pendingBuy = new Set<string>();
const pendingSell = new Set<string>();
let orderSeq = 0;
let cash = 10_000_000_000;
let firstSlot = -1;
let roundTrips = 0;

function priceOf(vSol: string, vTok: string): number {
  const t = Number(vTok);
  return t > 0 ? Number(vSol) / t : 0;
}

function handleBatch(msg: any): any[] {
  const slot: number = msg.slot;
  if (firstSlot < 0) firstSlot = slot;
  const orders: any[] = [];
  if (msg.account) {
    cash = Number(msg.account.cash_lamports);
    for (const p of msg.account.positions || []) {
      const pos = positions.get(p.mint);
      if (pos) pos.amount = p.token_amount;
    }
  }
  for (const f of msg.fills || []) {
    if (f.side === "buy") {
      pendingBuy.delete(f.mint);
      if (f.status === "filled") {
        const c = coins.get(f.mint);
        positions.set(f.mint, {
          entryPrice: c ? c.price : 0,
          peak: c ? c.price : 0,
          born: slot,
          amount: f.token_amount,
        });
      }
    } else {
      pendingSell.delete(f.mint);
      if (f.status === "filled") {
        positions.delete(f.mint);
        roundTrips++;
      }
    }
  }
  for (const ev of msg.events || []) {
    if (ev.event === "CreateEvent") {
      if (!coins.has(ev.mint)) {
        coins.set(ev.mint, {
          born: slot,
          trades: 0,
          buySol: 0,
          sellSol: 0,
          buyers: new Set(),
          firstPrice: priceOf(ev.virtual_sol_reserves, ev.virtual_token_reserves),
          price: priceOf(ev.virtual_sol_reserves, ev.virtual_token_reserves),
          peak: priceOf(ev.virtual_sol_reserves, ev.virtual_token_reserves),
          creator: ev.creator || ev.user || "",
          creatorSold: false,
          realSol: 0,
          done: false,
          traded: false,
        });
      }
    } else if (ev.event === "CompleteEvent") {
      const c = coins.get(ev.mint);
      if (c) c.done = true;
    } else if (ev.event === "TradeEvent") {
      let c = coins.get(ev.mint);
      if (!c) {
        c = {
          born: slot,
          trades: 0,
          buySol: 0,
          sellSol: 0,
          buyers: new Set(),
          firstPrice: priceOf(ev.virtual_sol_reserves, ev.virtual_token_reserves),
          price: 0,
          peak: 0,
          creator: ev.creator || "",
          creatorSold: false,
          realSol: 0,
          done: false,
          traded: false,
        };
        coins.set(ev.mint, c);
      }
      const sol = Number(ev.sol_amount) / 1e9;
      c.trades++;
      if (ev.is_buy) {
        c.buySol += sol;
        c.buyers.add(ev.user);
      } else {
        c.sellSol += sol;
      }
      c.price = priceOf(ev.virtual_sol_reserves, ev.virtual_token_reserves);
      if (c.price > c.peak) c.peak = c.price;
      if (!ev.is_buy && c.creator && ev.user === c.creator) c.creatorSold = true;
      c.realSol = Number(ev.real_sol_reserves) / 1e9;
      if (c.firstPrice === 0) c.firstPrice = c.price;
    }
  }
  for (const mk of msg.marks || []) {
    const c = coins.get(mk.mint);
    if (c) {
      c.price = priceOf(mk.virtual_quote_reserves, mk.virtual_token_reserves);
      c.realSol = Number(mk.real_quote_reserves) / 1e9;
    }
  }
  // exits first
  for (const [mint, pos] of positions) {
    const c = coins.get(mint);
    if (!c || pos.entryPrice <= 0 || pendingSell.has(mint)) continue;
    if (c.price > pos.peak) pos.peak = c.price;
    const ratio = c.price / pos.entryPrice;
    const peakRatio = pos.peak / pos.entryPrice;
    const aged = slot - pos.born > P.timeStopSlots;
    if (
      ratio >= P.takeProfit ||
      ratio <= P.stopLoss ||
      (peakRatio >= P.trailArm && c.price <= pos.peak * P.trailDrop) ||
      aged ||
      c.done
    ) {
      orders.push({
        side: "sell",
        client_id: "s" + ++orderSeq,
        mint,
        token_amount: pos.amount,
        max_slippage_bps: 2500,
      });
      pendingSell.add(mint);
    }
  }
  // entries
  const openCount = positions.size + pendingBuy.size;
  if (openCount < P.maxPositions) {
    const cands: Coin[] = [];
    const candMint: string[] = [];
    for (const [mint, c] of coins) {
      if (c.done || c.traded || positions.has(mint) || pendingBuy.has(mint)) continue;
      if (slot - c.born > P.maxAgeSlots) continue;
      if (c.trades < P.minTrades || c.buySol < P.minBuySol) continue;
      if (c.buyers.size < P.minBuyers) continue;
      const share = c.buySol / Math.max(0.0001, c.buySol + c.sellSol);
      if (share < P.minBuyShare || share > P.maxBuyShare) continue;
      if (c.creatorSold) continue;
      if (c.peak > 0 && c.price / c.peak > P.maxPullback) continue;
      if (c.realSol < P.minRealSol || c.realSol > P.maxRealSol) continue;
      const rise = c.firstPrice > 0 ? c.price / c.firstPrice : 0;
      if (rise < P.minRise || rise > P.maxRise) continue;
      cands.push(c);
      candMint.push(mint);
    }
    const ranked = candMint
      .map((mint, i) => ({ mint, score: cands[i].buySol * cands[i].buyers.size }))
      .sort((a, b) => b.score - a.score);
    for (const { mint } of ranked) {
      if (positions.size + pendingBuy.size >= P.maxPositions) break;
      if (orders.length >= 12) break;
      const c = coins.get(mint)!;
      const capSol = c.realSol * 0.009;
      const sizeSol = Math.min(P.buySol, capSol, cash / 1e9 - 0.05);
      if (sizeSol < 0.05) continue;
      orders.push({
        side: "buy",
        client_id: "b" + ++orderSeq,
        mint,
        quote_lamports: String(Math.floor(sizeSol * 1e9)),
        max_slippage_bps: 1800,
      });
      pendingBuy.add(mint);
      c.traded = true;
      cash -= sizeSol * 1e9;
    }
  }
  // Guardrail pacing: the paid places need 20 round trips. If the strict
  // gates are pacing below that halfway through a 6h window (~54k slots),
  // fill the gap with small, relaxed entries instead of missing the bar.
  const elapsed = slot - firstSlot;
  const projected = roundTrips + positions.size + pendingBuy.size;
  if (elapsed > 27000 && projected < 24 && positions.size + pendingBuy.size < P.maxPositions) {
    for (const [mint, c] of coins) {
      if (positions.size + pendingBuy.size >= P.maxPositions) break;
      if (orders.length >= 12) break;
      if (c.done || c.traded || c.creatorSold || positions.has(mint) || pendingBuy.has(mint)) continue;
      if (slot - c.born > 1200 || c.trades < 10 || c.buyers.size < 7) continue;
      if (c.buySol < 3 || c.realSol < 3.5 || c.realSol > 70) continue;
      const share = c.buySol / Math.max(0.0001, c.buySol + c.sellSol);
      if (share < 0.72) continue;
      const sizeSol = Math.min(0.04, c.realSol * 0.009, cash / 1e9 - 0.05);
      if (sizeSol < 0.02) continue;
      orders.push({
        side: "buy",
        client_id: "g" + ++orderSeq,
        mint,
        quote_lamports: String(Math.floor(sizeSol * 1e9)),
        max_slippage_bps: 1800,
      });
      pendingBuy.add(mint);
      c.traded = true;
      cash -= sizeSol * 1e9;
    }
  }
  // prune old coins to bound memory
  if (coins.size > 20000) {
    for (const [mint, c] of coins) {
      if (slot - c.born > P.maxAgeSlots && !positions.has(mint)) coins.delete(mint);
    }
  }
  return orders;
}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buf += chunk;
  let idx: number;
  while ((idx = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, idx);
    buf = buf.slice(idx + 1);
    if (!line.trim()) continue;
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    if (msg.type === "batch") {
      const orders = handleBatch(msg);
      process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
    }
  }
});
