// Hot-launch momentum bot for the pump.fun 6h paper sprint (agent-fun/replay/v2).
//
// Idea: most pump.fun launches die within seconds; the ones that survive their
// first minute usually do so because real, dispersed buyers piled in early and
// the creator has not dumped. This bot watches every launch from its CreateEvent
// and buys only when the opening tape already proves that story:
//
//   * age <= p.entryMaxAge slots since create (still young, momentum alive),
//   * real SOL reserve >= p.minRealSol (the 1%-of-real-reserve buy cap must
//     still admit a guardrail-sized round trip),
//   * at least p.minBuyers distinct non-creator buyers already in,
//   * net SOL inflow (buys minus sells) >= p.minNetInflow,
//   * creator has not sold a single token,
//   * creator's own opening buy <= p.maxDevBuy (a big dev buy is a dump setup),
//   * price already up vs create (>= 1.15x) but not absurdly so (<= 2.5x),
//   * and net inflow over the last 10 slots is still >= 0.2 SOL (buyers are
//     still arriving, not just arrived).
//
// One equal stake per coin, at most one entry per coin, at most p.maxOpen
// positions. A position exits whole on the first of: take-profit, stop-loss,
// a trailing stop once armed, a max hold, a stale tape while flat, or the
// creator selling while held. A curve that completes is closed by the replay.
//
// Determinism: integer lamport arithmetic only. No randomness, no clock, no
// network, no I/O. Candidate and held mints are always processed in sorted
// mint order, never in hash/set order, so two runs produce identical replies.

import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const BPS = 10_000n;
const FEE_BPS = 125n; // protocol 95 + creator 30 bps charged on curve trades

export interface Params {
  entryMaxAge: number; // slots since create
  minRealSol: bigint;
  maxRealSol: bigint;
  stake: bigint; // lamports per coin
  minBuyLamports: bigint;
  minBuyers: number; // distinct non-creator buyers before entry
  maxDevBuy: bigint; // creator's own buy at most
  minNetInflow: bigint; // net SOL bought (buys minus sells)
  minRunupNum: bigint; // price now at least minRunupNum/minRunupDen x create price
  minRunupDen: bigint;
  maxRunupNum: bigint; // price now at most maxRunupNum/maxRunupDen x create price
  maxRunupDen: bigint;
  maxOpen: number;
  takeProfitBps: bigint;
  stopLossBps: bigint;
  trailArmBps: bigint;
  trailDropBps: bigint;
  maxHoldSlots: number;
  staleSlots: number; // no trade for this long while held -> exit
  staleMinBps: bigint; // ... unless already up this much
  tp1Bps: bigint; // first take-profit: sell tp1PartBps of the position here (0 = off)
  tp1PartBps: bigint;
  fadeWindow: number; // exit when net SOL over this window < -fadeNetLamports (0 = off)
  fadeNetLamports: bigint;
  entryFlowWindow: number; // entry needs net SOL over this window >= minEntryFlow (0 = off)
  minEntryFlow: bigint;
}

export const DEFAULT_PARAMS: Params = {
  entryMaxAge: 90,
  minRealSol: 2_000_000_000n,
  maxRealSol: 80_000_000_000n,
  stake: 15_000_000n,
  minBuyLamports: 10_000_000n,
  minBuyers: 6,
  maxDevBuy: 1_000_000_000n,
  minNetInflow: 200_000_000n,
  minRunupNum: 115n,
  minRunupDen: 100n,
  maxRunupNum: 5n,
  maxRunupDen: 2n,
  maxOpen: 5,
  takeProfitBps: 1_500n,
  stopLossBps: 800n,
  trailArmBps: 1_000n,
  trailDropBps: 500n,
  maxHoldSlots: 900,
  staleSlots: 600,
  staleMinBps: 500n,
  tp1Bps: 0n,
  tp1PartBps: 5_000n,
  fadeWindow: 45,
  fadeNetLamports: 200_000_000n,
  entryFlowWindow: 10,
  minEntryFlow: 200_000_000n,
};

function ceilDiv(a: bigint, b: bigint): bigint {
  return (a + b - 1n) / b;
}

/** Lamports a sell of `tokens` against (vq, vt) would pay, curve fees off. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n || vq <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - ceilDiv(q * FEE_BPS, BPS);
}

interface Coin {
  createdSlot: number;
  creator: Pubkey;
  vq0: bigint;
  vt0: bigint;
  devBuy: bigint;
  devSold: boolean;
  buyers: Set<Pubkey>;
  bought: bigint;
  sold: bigint;
  lastTradeSlot: number;
  entered: boolean;
  /** Recent trades as signed lamports (buy +, sell -), kept for the fade window. */
  recent: Array<{ slot: number; sol: bigint }>;
}

interface Held {
  openedSlot: number;
  /** Tx fees paid on this position's fills (buy side). */
  txPaid: bigint;
  peakValue: bigint;
  devSoldAtOpen: boolean;
  tookTp1: boolean;
}

function sortedMints<T>(m: Map<Pubkey, T>): Pubkey[] {
  return [...m.keys()].sort();
}

export function createBot(p: Params = DEFAULT_PARAMS): {
  onBatch(state: BotState, batch: Batch): OrderInput[];
} {
  const coins = new Map<Pubkey, Coin>();
  const held = new Map<Pubkey, Held>();
  const selling = new Set<Pubkey>();

  function readEvents(batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        coins.set(e.mint, {
          createdSlot: e.slot,
          creator: e.creator,
          vq0: BigInt(e.virtual_quote_reserves),
          vt0: BigInt(e.virtual_token_reserves),
          devBuy: 0n,
          devSold: false,
          buyers: new Set(),
          bought: 0n,
          sold: 0n,
          lastTradeSlot: e.slot,
          entered: false,
          recent: [],
        });
      } else if (e.event === 'TradeEvent') {
        const c = coins.get(e.mint);
        if (c === undefined) continue;
        const sol = BigInt(e.sol_amount);
        c.lastTradeSlot = e.slot;
        c.recent.push({ slot: e.slot, sol: e.is_buy ? sol : -sol });
        if (c.recent.length > 400) c.recent.splice(0, c.recent.length - 400);
        const isDev = e.user === c.creator;
        if (e.is_buy) {
          c.bought += sol;
          if (isDev && e.slot === c.createdSlot) c.devBuy += sol;
          else if (!isDev) c.buyers.add(e.user);
        } else if (isDev) {
          c.devSold = true;
        } else {
          c.sold += sol;
        }
      } else {
        // CompleteEvent: the curve is done; never enter it again.
        const c = coins.get(e.mint);
        if (c !== undefined) c.entered = true;
      }
    }
  }

  function hasPending(state: BotState, mint: Pubkey, side: 'buy' | 'sell'): boolean {
    for (const p of state.pending.values()) {
      if (p.order.mint === mint && p.order.side === side) return true;
    }
    return false;
  }

  /** Net recorded SOL (buys minus sells) on a coin over the last `w` slots. */
  function flow(c: Coin, now: number, w: number): bigint {
    const from = now - w;
    let cut = 0;
    while (cut < c.recent.length && c.recent[cut]!.slot <= from) cut++;
    if (cut > 0) c.recent.splice(0, cut);
    let net = 0n;
    for (const t of c.recent) net += t.sol;
    return net;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      readEvents(batch);

      // Fold fills: track tx fees per held position and open new Held records.
      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          // Harness close (complete / flatten / writeoff): position is gone.
          held.delete(f.mint);
          selling.delete(f.mint);
          continue;
        }
        if (f.status === 'filled') {
          if (f.side === 'buy') {
            const h = held.get(f.mint);
            if (h === undefined) {
              held.set(f.mint, {
                openedSlot: f.slot,
                txPaid: BigInt(f.tx_fee_lamports),
                peakValue: 0n,
                devSoldAtOpen: coins.get(f.mint)?.devSold ?? false,
                tookTp1: false,
              });
            } else {
              h.txPaid += BigInt(f.tx_fee_lamports);
            }
          } else {
            const h = held.get(f.mint);
            if (h !== undefined) h.txPaid += BigInt(f.tx_fee_lamports);
          }
        }
      }
      for (const mint of [...selling]) {
        if (!hasPending(state, mint, 'sell')) selling.delete(mint);
      }
      // Drop Held records whose position is gone and nothing is in flight.
      for (const mint of [...held.keys()]) {
        if (!state.positions.has(mint) && !selling.has(mint) && !hasPending(state, mint, 'buy')) {
          held.delete(mint);
        }
      }

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = state.txFeeLamports();
      const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const m of batch.marks) {
        marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });
      }

      // ---- Exits first (sorted mint order). ----
      for (const mint of sortedMints(state.positions)) {
        if (orders.length >= cap) break;
        if (selling.has(mint)) continue;
        const pos = state.positions.get(mint)!;
        let h = held.get(mint);
        if (h === undefined) {
          h = { openedSlot: state.slot, txPaid: tx, peakValue: 0n, devSoldAtOpen: coins.get(mint)?.devSold ?? false, tookTp1: false };
          held.set(mint, h);
        }
        let mk = marks.get(mint);
        if (mk === undefined) {
          const cv = state.curves.get(mint);
          if (cv === undefined) continue;
          mk = { vq: cv.virtual_quote_reserves, vt: cv.virtual_token_reserves };
        }
        const value = sellValue(pos.token_amount, mk.vq, mk.vt) - tx;
        const basis = BigInt(pos.cost_lamports) + h.txPaid;
        if (basis <= 0n) continue;
        if (value > h.peakValue) h.peakValue = value;

        let exit = false;
        // First take-profit: bank part of the position, let the rest ride.
        if (
          !h.tookTp1 &&
          p.tp1Bps > 0n &&
          value * BPS >= basis * (BPS + p.tp1Bps)
        ) {
          const part = (pos.token_amount * p.tp1PartBps) / BPS;
          if (part > 0n && part < pos.token_amount) {
            orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10_000 });
            selling.add(mint);
            h.tookTp1 = true;
            h.peakValue = 0n;
            continue;
          }
        }
        if (value * BPS >= basis * (BPS + p.takeProfitBps)) exit = true;
        if (value * BPS <= basis * (BPS - p.stopLossBps)) exit = true;
        if (
          h.peakValue * BPS >= basis * (BPS + p.trailArmBps) &&
          value * BPS <= h.peakValue * (BPS - p.trailDropBps)
        ) {
          exit = true;
        }
        if (state.slot - h.openedSlot >= p.maxHoldSlots) exit = true;
        const c = coins.get(mint);
        if (c !== undefined) {
          if (c.devSold && !h.devSoldAtOpen) exit = true; // creator dumped while held
          if (
            state.slot - c.lastTradeSlot >= p.staleSlots &&
            value * BPS < basis * (BPS + p.staleMinBps)
          ) {
            exit = true;
          }
          if (p.fadeWindow > 0 && flow(c, state.slot, p.fadeWindow) < -p.fadeNetLamports) exit = true;
        }
        if (!exit) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        selling.add(mint);
        if (c !== undefined) c.entered = true;
      }

      // ---- Entries (sorted mint order). ----
      let free = state.freeCashLamports();
      let open = state.committedPositionCount();
      for (const mint of sortedMints(coins)) {
        if (orders.length >= cap) break;
        if (open >= p.maxOpen) break;
        const c = coins.get(mint)!;
        if (c.entered) continue;
        const age = state.slot - c.createdSlot;
        if (age > p.entryMaxAge) {
          c.entered = true; // too old now; never reconsider
          continue;
        }
        if (state.positions.has(mint) || hasPending(state, mint, 'buy')) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) {
          c.entered = true;
          continue;
        }
        const rq = curve.real_quote_reserves;
        if (rq < p.minRealSol || rq > p.maxRealSol) continue;
        if (c.devSold) continue;
        if (c.devBuy > p.maxDevBuy) continue;
        if (c.buyers.size < p.minBuyers) continue;
        if (c.bought - c.sold < p.minNetInflow) continue;
        if (p.entryFlowWindow > 0 && flow(c, state.slot, p.entryFlowWindow) < p.minEntryFlow) continue;
        // Run-up vs create price: vq/vt now vs vq0/vt0, cross-multiplied.
        const vq = curve.virtual_quote_reserves;
        const vt = curve.virtual_token_reserves;
        if (vt <= 0n || c.vt0 <= 0n) continue;
        const runNum = vq * c.vt0;
        const runDen = vt * c.vq0;
        if (runNum * p.minRunupDen < runDen * p.minRunupNum) continue;
        if (runNum * p.maxRunupDen > runDen * p.maxRunupNum) continue;

        let amount = p.stake;
        const capBuy = state.maxBuyLamports(mint);
        if (amount > capBuy) amount = capBuy;
        if (amount < p.minBuyLamports) continue;
        if (free < amount + tx) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: 10_000 });
        free -= amount + tx;
        c.entered = true;
        open += 1;
      }

      return orders;
    },
  };
}
