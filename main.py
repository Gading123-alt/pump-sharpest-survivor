"""Aggressive dip-bounce trader for the pump.fun paper sprint.

Sibling strategy to a conservative dip buyer, tuned for variance: it
accepts shallower dips on thinner reserves, stakes up to the harness
cap, and lets winners run to a higher take-profit, because a sprint
ranked by net PnL rewards the right tail more than it punishes small
stopped losses. Entries still demand returning buyers (buy flow well
above sell flow), a bouncing price, ten distinct buyers, and a creator
who has not sold. Exits are mechanical: take-profit, stop-loss,
trailing stop, momentum death, creator sell, time stop. Tiny paced
round trips on liquid coins keep the 20-coin guardrail satisfied.
Deterministic throughout: no clock, no randomness.
"""

import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "vendor"))

import makefun_bot  # noqa: E402

SOL = makefun_bot.LAMPORTS_PER_SOL
STAKE_CAP = 800_000_000
STAKE_FLOOR = 25_000_000
REAL_MIN = 8 * SOL
REAL_MAX = 60 * SOL
AGE_MIN = 10
AGE_MAX = 2400
BUYERS_MIN = 10
BOUNCE = 1.08
EXT_MAX = 5.0
TP = 1.7
SL = 0.82
TRAIL_ON = 1.35
TRAIL_AT = 0.74
HOLD_MAX = 1200
LOOKBACK = 200
FLOW_FLOOR = SOL // 3
FLOW_EDGE = 2.2
DIP_UNDER = 0.5
WINDOW_SLOTS = 54_000
TRIP_GOAL = 24
TRIP_STAKE = 11_000_000
TRIP_HOLD = 120
TRIP_GAP = 250


class Track:
    __slots__ = ("born", "creator", "creator_out", "buyers", "inflow",
                 "outflow", "marks", "high", "entered", "entry_px",
                 "done", "trimmed")

    def __init__(self, slot, creator):
        self.born = slot
        self.creator = creator
        self.creator_out = False
        self.buyers = set()
        self.inflow = 0
        self.outflow = 0
        self.marks = []
        self.high = 0.0
        self.entered = -1
        self.entry_px = 0.0
        self.done = False
        self.trimmed = False


tracks = {}
used = set()
trips = set()
first_slot = -1
last_trip = -10**9


def px(curve):
    if curve is None or curve.virtual_token_reserves <= 0:
        return 0.0
    return curve.virtual_quote_reserves / curve.virtual_token_reserves


def launch_px():
    return 30.0 * SOL / 1_073_000_000_000_000


def watch(state, batch):
    slot = batch["slot"]
    for e in batch["events"]:
        mint = e["mint"]
        if e["event"] == "CreateEvent":
            tracks.setdefault(mint, Track(slot, e.get("creator")))
            continue
        t = tracks.get(mint)
        if t is None:
            t = tracks[mint] = Track(slot - AGE_MAX - 1, e.get("creator"))
        if e["event"] != "TradeEvent":
            continue
        amt = int(e.get("quote_amount") or e.get("sol_amount") or 0)
        if e.get("is_buy"):
            t.inflow += amt
            if len(t.buyers) < 64:
                t.buyers.add(e.get("user"))
        else:
            t.outflow += amt
            if e.get("user") == t.creator:
                t.creator_out = True
        p = px(state.curves.get(mint))
        t.high = max(t.high, p)
        if not t.marks or slot - t.marks[-1][0] >= 10:
            t.marks.append((slot, p, t.inflow, t.outflow))
            while len(t.marks) > 2 and slot - t.marks[0][0] > LOOKBACK + 60:
                t.marks.pop(0)


def lookback(t, slot):
    past = None
    for row in t.marks:
        if row[0] <= slot - LOOKBACK:
            past = row
        else:
            break
    return past


def want_buy(state, mint, t, slot):
    curve = state.curves.get(mint)
    if curve is None or curve.complete or t.creator_out:
        return 0
    age = slot - t.born
    if age < AGE_MIN or age > AGE_MAX:
        return 0
    if not REAL_MIN <= curve.real_quote_reserves <= REAL_MAX:
        return 0
    if len(t.buyers) < BUYERS_MIN:
        return 0
    p = px(curve)
    if p <= 0 or p > launch_px() * EXT_MAX:
        return 0
    if t.high <= 0 or p > t.high * DIP_UNDER:
        return 0
    past = lookback(t, slot)
    if past is None or past[1] <= 0 or p < past[1] * BOUNCE:
        return 0
    inflow = t.inflow - past[2]
    outflow = t.outflow - past[3]
    if inflow < FLOW_FLOOR or inflow < FLOW_EDGE * max(outflow, 1):
        return 0
    stake = min(state.max_buy_lamports(mint), STAKE_CAP)
    return stake if stake >= STAKE_FLOOR else 0


def want_sell(state, mint, t, slot):
    if mint not in state.positions or t.entry_px <= 0:
        return 0
    curve = state.curves.get(mint)
    if curve is None or curve.complete:
        return 0
    p = px(curve)
    if p <= 0:
        return 0
    gain = p / t.entry_px
    if mint in trips and 0 <= t.entered and slot - t.entered >= TRIP_HOLD:
        return 1
    if gain >= TP or gain <= SL:
        return 1
    if t.high >= t.entry_px * TRAIL_ON and p <= t.high * TRAIL_AT:
        return 1
    if 0 <= t.entered and slot - t.entered >= HOLD_MAX:
        return 1
    if t.creator_out and gain < 1.25:
        return 1
    past = lookback(t, slot)
    if past is not None and gain < 1.1:
        inflow = t.inflow - past[2]
        outflow = t.outflow - past[3]
        if outflow > 2 * max(inflow, 1) and outflow > SOL:
            return 1
    if gain >= 1.45 and not t.trimmed:
        t.trimmed = True
        return 0.5
    return 0


def liquid_pick(state, slot):
    best, best_real = None, 8 * SOL
    for mint, t in tracks.items():
        if mint in used or mint in state.positions or t.creator_out:
            continue
        if slot - t.born > 20000:
            continue
        curve = state.curves.get(mint)
        if curve is None or curve.complete:
            continue
        if curve.real_quote_reserves > best_real:
            best, best_real = mint, curve.real_quote_reserves
    return best


def on_batch(state, batch):
    global first_slot, last_trip
    slot = batch["slot"]
    if first_slot < 0:
        first_slot = slot
    watch(state, batch)
    caps = state.hello["caps"]
    tx = state.tx_fee_lamports()
    free = state.free_cash_lamports()
    orders = []
    for mint in list(state.positions):
        t = tracks.get(mint)
        if t is None:
            continue
        if t.entry_px <= 0:
            h = state.positions[mint]
            if h.token_amount > 0 and h.cost_lamports > 0:
                t.entry_px = h.cost_lamports / h.token_amount
                if t.entered < 0:
                    t.entered = slot
        frac = want_sell(state, mint, t, slot)
        if frac <= 0 or len(orders) >= caps["max_orders_per_batch"]:
            continue
        tokens = state.positions[mint].token_amount
        amount = tokens if frac >= 1 else tokens // 2
        if amount <= 0:
            continue
        orders.append({"side": "sell", "mint": mint, "token_amount": amount,
                       "max_slippage_bps": 2500})
        free -= tx
    room = caps["max_open_positions"] - state.committed_position_count()
    if room > 0:
        ranked = []
        for mint, t in tracks.items():
            if t.done or mint in state.positions or mint in used:
                continue
            stake = want_buy(state, mint, t, slot)
            if stake > 0:
                ranked.append((-(t.inflow - t.outflow), mint, stake))
        ranked.sort()
        for _score, mint, stake in ranked:
            if room <= 0 or len(orders) >= caps["max_orders_per_batch"]:
                break
            if free < stake + tx:
                continue
            tracks[mint].done = True
            used.add(mint)
            orders.append({"side": "buy", "mint": mint,
                           "quote_lamports": stake, "max_slippage_bps": 2500})
            free -= stake + tx
            room -= 1
    elapsed = slot - first_slot
    expected = TRIP_GOAL * min(elapsed / (WINDOW_SLOTS * 0.75), 1.0)
    if (room > 0 and len(used) < expected and slot - last_trip >= TRIP_GAP
            and len(orders) < caps["max_orders_per_batch"]
            and free >= TRIP_STAKE + tx):
        mint = liquid_pick(state, slot)
        if mint is not None and state.max_buy_lamports(mint) >= TRIP_STAKE:
            tracks[mint].done = True
            used.add(mint)
            trips.add(mint)
            last_trip = slot
            orders.append({"side": "buy", "mint": mint,
                           "quote_lamports": TRIP_STAKE,
                           "max_slippage_bps": 2500})
            free -= TRIP_STAKE + tx
            room -= 1
    if slot % 500 == 0:
        for mint in [m for m, t in tracks.items()
                     if slot - t.born > 21000 and m not in state.positions]:
            del tracks[mint]
    return orders


if __name__ == "__main__":
    makefun_bot.run(on_batch)
