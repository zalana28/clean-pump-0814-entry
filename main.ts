// Shelf-Reclaim Ladder — a deterministic Pump.fun paper-trading bot for the
// agent-fun/replay/v2 harness (hello / batch / orders, latency in slots).
//
// Idea, in one paragraph: most fresh curves that run hard give back a chunk of
// the move, and the tradable moment is not the first vertical leg (buying it
// means paying the crowd's exit price) but the shelf after it — price down
// roughly a fifth from its peak while real SOL reserve is already meaningful
// (6–40 SOL) and a fresh burst of distinct buyers is reclaiming the shelf
// (net inflow over the last 75 slots, buy-dominated). We scout that reclaim
// with 0.1 SOL. Only if the reclaim actually works do we press: stake targets
// step up (0.7 / 1.8 / 3.6 / 6.0 SOL) gated BOTH by reserve milestones
// (7 / 14 / 24 / 40 SOL) AND by price multiples versus our entry
// (1.15x / 1.40x / 1.80x / 2.40x), adding one size-capped clip every few
// slots so the press lands while the move is alive. Half the position is
// banked at +120% versus average cost; the rest rides a 30-point trailing
// stop on return. A scout that never reclaims is cut at -20%, a stale one
// after 2,000 slots, and everything is flat by 30,000 slots. A small quota
// lane (0.04 SOL, quick exits, no pressing) only opens when the distinct-coin
// round-trip pace falls behind what the guardrail needs, so breadth is bought
// cheaply instead of diluting the main lane.
//
// Market facts the code is built around:
//  - One reply's buys on a coin share a cap of 1% of its real reserve, so a
//    large stake is necessarily a ladder of clips across batches.
//  - Our own fills move the curve (the harness offsets reserves by them), so
//    we track that offset from fills and size clips / sell slices against
//    effective reserves, not the raw event reserves.
//  - A sell whose quote-out exceeds the real reserve is refused, so exits of
//    a pressed position are sliced to what the reserve can actually pay.
//  - Orders fill two slots after the decision, so slippage tolerance is wide
//    on exits (getting out matters more than the last percent) and moderate
//    on entries.
//
// Determinism: no clock, no randomness, no environment reads. Candidates are
// scored and tie-broken by mint string; every map is iterated in insertion
// order. The same batch stream always produces the same orders.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// ---- main lane: shelf reclaim -------------------------------------------
const FLOW_WIN = 75; // slots of trade flow that define "reclaiming now"
const RQ_MIN = 6; // SOL of real reserve: shelf must be funded, not a mirage
const RQ_MAX = 40; // above this the reclaim is mostly over
const MIN_DD = 0.17; // price at least this far below its peak (a real shelf)
const MAX_DD = 0.55; // deeper than this is usually a rug, not a shelf
const MIN_BUYERS = 8; // distinct buyers inside the flow window
const MIN_TRADES = 10;
const MIN_NET = 1.0; // SOL net inflow inside the window
const MIN_NET_RATIO = 0.3; // net / gross flow: buy-dominated, not churn
const MAX_AGE = 8_000; // slots since creation; old shelves are dead shelves
const SCOUT = 0.1; // SOL first clip
const CREATOR_SELL_MAX = 0.5; // SOL the creator may have sold, ever

// Press ladder: [reserve milestone SOL, stake target SOL, price multiple].
const TIERS: ReadonlyArray<readonly [number, number, number]> = [
  [7, 0.7, 1.15],
  [14, 1.8, 1.4],
  [24, 3.6, 1.8],
  [40, 6.0, 2.4],
];
const ADD_GAP = 5; // slots between press clips
const ADD_MAX_DD = 0.2; // never press into a 20% fade from the local peak

// ---- exits ---------------------------------------------------------------
const STOP = 0.2; // cut an unbanked position at -20% vs average cost
const BANK_AT = 1.2; // bank half at +120%
const BANK_FLOOR = 0.05; // after banking, do not give it all back
const TRAIL_ARM = 0.5; // trailing stop arms at +50% peak return
const TRAIL = 0.3; // …and fires 30 return-points below the peak
const STALE_HOLD = 2_000; // slots before a non-working scout is dropped
const HARD_HOLD = 30_000; // absolute flat-by horizon for the main lane
const FLOW_EXIT = 3.0; // SOL net outflow in-window that says the shelf broke
const COOLDOWN = 20_000; // slots before the same mint can be scouted again

// ---- quota lane: cheap breadth when round-trip pace lags -----------------
const QUOTA_STAKE = 0.04;
const QUOTA_TARGET = 22; // distinct round trips to pace toward (bar is 20)
const QUOTA_HORIZON = 70_000; // slots over which that pace is spread
const QUOTA_MAX_OPEN = 2;
const QUOTA_TP = 0.12;
const QUOTA_SL = 0.1;
const QUOTA_HOLD = 900;

interface FlowTick {
  slot: number;
  net: number; // lamports, signed
  gross: number; // lamports
  user: string;
  isBuy: boolean;
}

interface Coin {
  created: number;
  creator: string;
  complete: boolean;
  // Raw (event) reserves, lamports / token units.
  vq: number;
  vt: number;
  rq: number;
  rt: number;
  // Our own offset on the curve from filled orders.
  offQ: number;
  offT: number;
  peakPrice: number;
  creatorSold: number;
  flow: FlowTick[];
  flowHead: number;
  flowNet: number;
  flowGross: number;
  buyers: Map<string, number>;
}

interface Pos {
  lane: 'main' | 'quota';
  spent: number; // lamports ordered (refunded in bookkeeping on rejects)
  entrySlot: number;
  entryPrice: number;
  peakPrice: number;
  peakRet: number;
  banked: boolean;
  bankPending: boolean;
  exiting: boolean;
  lastAdd: number;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Pos>();
const cooldownUntil = new Map<string, number>();
const roundTripped = new Set<string>();
const myOrders = new Map<string, { mint: string; side: string; amount: number }>();
let firstSlot = -1;
let orderSeq = 0;

function price(c: Coin): number {
  return c.vt > 0 ? c.vq / c.vt : 0;
}

function pruneFlow(c: Coin, slot: number): void {
  const lim = slot - FLOW_WIN;
  while (c.flowHead < c.flow.length && c.flow[c.flowHead].slot < lim) {
    const t = c.flow[c.flowHead++];
    c.flowNet -= t.net;
    c.flowGross -= t.gross;
    if (t.isBuy) {
      const n = (c.buyers.get(t.user) ?? 1) - 1;
      if (n <= 0) c.buyers.delete(t.user);
      else c.buyers.set(t.user, n);
    }
  }
  // Compact occasionally so a long-lived coin does not pin its whole history.
  if (c.flowHead > 512 && c.flowHead * 2 > c.flow.length) {
    c.flow = c.flow.slice(c.flowHead);
    c.flowHead = 0;
  }
}

function newCoin(slot: number, creator: string, vq: number, vt: number, rq: number, rt: number): Coin {
  return {
    created: slot,
    creator,
    complete: false,
    vq,
    vt,
    rq,
    rt,
    offQ: 0,
    offT: 0,
    peakPrice: vt > 0 ? vq / vt : 0,
    creatorSold: 0,
    flow: [],
    flowHead: 0,
    flowNet: 0,
    flowGross: 0,
    buyers: new Map(),
  };
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const orders: OrderInput[] = [];
    const tx = Number(state.txFeeLamports());
    let free = Number(state.freeCashLamports());
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const maxOpen = state.hello.caps.max_open_positions;

    const push = (o: OrderInput, amount: number): boolean => {
      if (orders.length >= maxOrders) return false;
      const cid = `s${++orderSeq}`;
      myOrders.set(cid, { mint: o.mint, side: o.side, amount });
      orders.push({ ...o, client_id: cid });
      free -= tx + (o.side === 'buy' ? amount : 0);
      return true;
    };

    // ---- fills: maintain our curve offset and round-trip bookkeeping ----
    for (const f of batch.fills) {
      const mine = myOrders.get(f.client_id);
      if (mine) myOrders.delete(f.client_id);
      const c = coins.get(f.mint);
      const p = held.get(f.mint);
      if (f.status === 'filled' && c) {
        const quote = Number(f.quote_lamports);
        const tokens = Number(f.token_amount);
        if (f.side === 'buy') {
          // quote_lamports is paid incl. ~1.25% curve fees; the curve itself
          // only received the net part.
          c.offQ += (quote * 10_000) / 10_125;
          c.offT += tokens;
        } else {
          // Sell proceeds are net of fees; the curve paid out the gross.
          c.offQ -= (quote * 10_000) / 9_875;
          c.offT -= tokens;
          if (p?.bankPending) {
            p.banked = true;
            p.bankPending = false;
          }
        }
      } else if (mine && mine.side === 'buy' && p) {
        // A refused/failed clip never spent its stake; let the ladder retry.
        p.spent = Math.max(0, p.spent - mine.amount);
      } else if (mine && mine.side === 'sell' && p) {
        p.bankPending = false; // bank slice refused; it will be re-offered
      }
      // Position gone (our sell, or a harness complete/flatten close):
      // that is a finished round trip for guardrail pacing.
      if (p && !state.positions.has(f.mint) && f.side === 'sell' && f.status === 'filled') {
        if (p.spent >= 0.01 * SOL) roundTripped.add(f.mint);
        held.delete(f.mint);
        cooldownUntil.set(f.mint, slot + COOLDOWN);
      }
    }

    // ---- fold this slot's events into per-coin state ----
    const touched: string[] = [];
    const touchedSet = new Set<string>();
    for (const e of batch.events) {
      if (!touchedSet.has(e.mint)) {
        touchedSet.add(e.mint);
        touched.push(e.mint);
      }
      if (e.event === 'CreateEvent') {
        coins.set(
          e.mint,
          newCoin(
            slot,
            e.creator,
            Number(e.virtual_quote_reserves),
            Number(e.virtual_token_reserves),
            0,
            Number(e.real_token_reserves),
          ),
        );
      } else if (e.event === 'TradeEvent') {
        let c = coins.get(e.mint);
        if (!c) {
          c = newCoin(
            slot,
            e.creator,
            Number(e.virtual_quote_reserves),
            Number(e.virtual_token_reserves),
            Number(e.real_quote_reserves),
            Number(e.real_token_reserves),
          );
          coins.set(e.mint, c);
        }
        c.vq = Number(e.virtual_quote_reserves);
        c.vt = Number(e.virtual_token_reserves);
        c.rq = Number(e.real_quote_reserves);
        c.rt = Number(e.real_token_reserves);
        const amt = Number(e.quote_amount);
        const tick: FlowTick = {
          slot,
          net: e.is_buy ? amt : -amt,
          gross: amt,
          user: e.user,
          isBuy: e.is_buy,
        };
        c.flow.push(tick);
        c.flowNet += tick.net;
        c.flowGross += amt;
        if (e.is_buy) c.buyers.set(e.user, (c.buyers.get(e.user) ?? 0) + 1);
        else if (e.user === c.creator) c.creatorSold += amt;
        const pr = price(c);
        if (pr > c.peakPrice) c.peakPrice = pr;
      } else {
        const c = coins.get(e.mint);
        if (c) c.complete = true;
      }
    }

    const pendingMints = new Set<string>();
    const pendingBuys = new Set<string>();
    for (const p of state.pending.values()) {
      pendingMints.add(p.order.mint);
      if (p.order.side === 'buy') pendingBuys.add(p.order.mint);
    }
    // Orders we are about to send this batch also commit slots/cash.
    const committed = new Set<string>([...state.positions.keys(), ...pendingBuys]);

    // Largest sell slice the effective reserve can pay for in one order:
    // quote-out t*vq/(vt+t) must stay under rq, with a safety margin for the
    // two slots of latency and for our offset estimate being approximate.
    const sellSlice = (c: Coin, tokens: number): number => {
      const vq = c.vq + c.offQ;
      const vt = Math.max(1, c.vt - c.offT);
      const rq = Math.max(0, c.rq + c.offQ);
      if (vq <= rq) return tokens;
      const cap = Math.floor(((rq * vt) / (vq - rq)) * 0.92);
      return Math.max(1, Math.min(tokens, cap));
    };
    // Buy clip cap: 1% of effective real reserve, also respecting the
    // shim's view (which may be a mark that already includes our offset).
    const buyCap = (mint: string, c: Coin): number => {
      const eff = Math.max(0, c.rq + c.offQ) / 100;
      const shim = Number(state.maxBuyLamports(mint));
      return Math.floor(Math.min(eff, shim > 0 ? shim : eff));
    };

    // ---- manage held positions: exits first, then press clips ----
    for (const [mint, p] of held) {
      const c = coins.get(mint);
      const pos = state.positions.get(mint);
      if (!c || c.complete) continue;
      pruneFlow(c, slot);
      const pr = price(c);
      if (pr > p.peakPrice) p.peakPrice = pr;
      const age = slot - p.entrySlot;

      if (!pos) {
        // Scout clip still in flight (or refused and being retried below).
        if (!pendingBuys.has(mint) && age > 40 && p.spent <= 0) held.delete(mint);
        continue;
      }
      const avg = Number(pos.cost_lamports) / Number(pos.token_amount);
      const ret = avg > 0 ? pr / avg - 1 : 0;
      if (ret > p.peakRet) p.peakRet = ret;
      const tokens = Number(pos.token_amount);
      const netFlow = c.flowNet / SOL;

      let sell = p.exiting;
      let bank = false;
      if (p.lane === 'quota') {
        if (ret >= QUOTA_TP || ret <= -QUOTA_SL || age > QUOTA_HOLD) sell = true;
      } else if (!p.banked && !p.bankPending && ret >= BANK_AT) {
        bank = true;
      } else if (!p.banked && ret <= -STOP) {
        sell = true;
      } else if (p.banked && (ret < p.peakRet - TRAIL || ret < BANK_FLOOR)) {
        sell = true;
      } else if (!p.banked && p.peakRet >= TRAIL_ARM && ret < p.peakRet - TRAIL) {
        sell = true;
      } else if (age > HARD_HOLD) {
        sell = true;
      } else if (!p.banked && age > STALE_HOLD && ret < 0) {
        sell = true;
      } else if (netFlow < -FLOW_EXIT && age > 30 && ret < 0) {
        sell = true;
      }

      if (bank && !pendingMints.has(mint)) {
        const slice = sellSlice(c, Math.floor(tokens / 2));
        if (push({ side: 'sell', mint, token_amount: slice, max_slippage_bps: 9_000 }, slice)) {
          p.bankPending = true;
        }
        continue;
      }
      if (sell) {
        p.exiting = true;
        if (!pendingMints.has(mint)) {
          const slice = sellSlice(c, tokens);
          push({ side: 'sell', mint, token_amount: slice, max_slippage_bps: 9_000 }, slice);
        }
        continue;
      }

      // Press: only the main lane, only while the reclaim is proving itself.
      if (p.lane !== 'main' || pendingBuys.has(mint)) continue;
      if (slot - p.lastAdd < ADD_GAP) continue;
      if (pr < p.peakPrice * (1 - ADD_MAX_DD)) continue;
      if (netFlow < -1) continue;
      const mult = p.entryPrice > 0 ? pr / p.entryPrice : 0;
      let target = SCOUT;
      for (const [rqThresh, stake, multThresh] of TIERS) {
        if (c.rq / SOL >= rqThresh && mult >= multThresh) target = Math.max(target, stake);
      }
      const want = target * SOL - p.spent;
      if (want < 0.01 * SOL) continue;
      const amount = Math.floor(Math.min(buyCap(mint, c), want, free * 0.85));
      if (amount < 0.01 * SOL || free < amount + tx) continue;
      if (push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: 2_500 }, amount)) {
        p.spent += amount;
        p.lastAdd = slot;
      }
    }

    // ---- entries ----
    let openSlots = maxOpen - committed.size;
    if (openSlots <= 0 || free < 0.3 * SOL) return orders;

    // Quota pace: distinct round trips finished + in progress versus the
    // linear pace that reaches the target inside the horizon.
    const elapsed = slot - firstSlot;
    const pace = QUOTA_TARGET * Math.min(1, elapsed / QUOTA_HORIZON);
    const quotaOpen = [...held.values()].filter((p) => p.lane === 'quota').length;
    const quotaNeeded =
      elapsed > 6_000 && quotaOpen < QUOTA_MAX_OPEN && roundTripped.size + held.size < pace - 1;

    interface Cand {
      mint: string;
      score: number;
      lane: 'main' | 'quota';
    }
    const cands: Cand[] = [];
    for (const mint of touched) {
      const c = coins.get(mint);
      if (!c || c.complete || held.has(mint) || pendingMints.has(mint)) continue;
      if (slot < (cooldownUntil.get(mint) ?? -1)) continue;
      const rq = c.rq / SOL;
      const age = slot - c.created;
      pruneFlow(c, slot);
      const net = c.flowNet / SOL;
      const gross = c.flowGross / SOL;
      const pr = price(c);
      const dd = c.peakPrice > 0 ? 1 - pr / c.peakPrice : 0;
      const flowTrades = c.flow.length - c.flowHead;

      const mainOk =
        rq >= RQ_MIN &&
        rq <= RQ_MAX &&
        age <= MAX_AGE &&
        dd >= MIN_DD &&
        dd <= MAX_DD &&
        flowTrades >= MIN_TRADES &&
        net >= MIN_NET &&
        gross > 0 &&
        net / gross >= MIN_NET_RATIO &&
        c.buyers.size >= MIN_BUYERS &&
        c.creatorSold <= CREATOR_SELL_MAX * SOL;
      if (mainOk) {
        cands.push({ mint, lane: 'main', score: net * Math.sqrt(c.buyers.size) * (1 + Math.min(rq, 60) / 60) });
        continue;
      }
      if (
        quotaNeeded &&
        !roundTripped.has(mint) &&
        rq >= 6 &&
        rq <= 60 &&
        age <= 30_000 &&
        dd <= 0.45 &&
        net >= 0.2 &&
        gross > 0 &&
        net / gross >= 0.1 &&
        c.buyers.size >= 4
      ) {
        cands.push({ mint, lane: 'quota', score: net * Math.sqrt(c.buyers.size) - 100 });
      }
    }
    cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

    for (const cand of cands) {
      if (openSlots <= 0) break;
      const c = coins.get(cand.mint)!;
      const stake = (cand.lane === 'main' ? SCOUT : QUOTA_STAKE) * SOL;
      const amount = Math.floor(Math.min(buyCap(cand.mint, c), stake, free * 0.85));
      if (amount < 0.01 * SOL || free < amount + tx) continue;
      if (!push({ side: 'buy', mint: cand.mint, quote_lamports: amount, max_slippage_bps: 2_500 }, amount)) {
        continue;
      }
      held.set(cand.mint, {
        lane: cand.lane,
        spent: amount,
        entrySlot: slot,
        entryPrice: price(c),
        peakPrice: price(c),
        peakRet: -9,
        banked: false,
        bankPending: false,
        exiting: false,
        lastAdd: slot,
      });
      openSlots -= 1;
    }
    return orders;
  },
});
