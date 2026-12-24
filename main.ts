// Crowd Press Ladder Dec24 — pump.fun 6H paper replay bot (agent-fun/replay/v2).
// Wide crowd-confirmed entries on mature curves, frequent press adds into
// strength, tiered banking with a wide trail so winners keep running.
// Deterministic: time comes from event timestamps, no clock, no RNG.
import { createInterface } from 'node:readline';

const CFG = {
  reserveMin: 8, reserveMax: 92,
  ageMin: 2700,
  flowWin: 180, netMin: 1.5, buyersMin: 8, buyShareMin: 0.606,
  momMin: -0.30, momMax: 0.80,
  dipMin: 0.15, dipMax: 1.0,
  entriesPerCoinMax: 2, cooldown: 900,
  addRatio: 1.05, addGap: 30, addFlowNetMin: 0.5,
  stop: 0.80, trailArm: 1.3, trailFrac: 0.80,
  bank1Ratio: 2.0, bank1Frac: 0.5, bank2Ratio: 4.0, bank2Frac: 0.25,
  stale1: 3600, stale1Ratio: 1.20, stale2: 9000, stale2Ratio: 1.30,
  gradReserve: 95, gradRatio: 1.25,
  windowSec: 90000, noBuyBeforeEnd: 900, flattenBeforeEnd: 600,
  fillerAfter: 7200, fillerSize: 0.012, fillerHold: 75,
  slipBuy: 900, slipSell: 1500,
};

type Trade = { ts: number; sol: number; buy: boolean; user: string };
type Mint = {
  firstTs: number; lastTs: number; price: number; peak: number; reserve: number;
  trades: Trade[]; prices: { ts: number; p: number }[];
  entries: number; lastExitTs: number; boughtSol: number;
};
type PosMeta = {
  firstBuyTs: number; peakRatio: number; lastAddTs: number;
  banked1: boolean; banked2: boolean; filler: boolean;
};
type Order = Record<string, unknown>;

const mints = new Map<string, Mint>();
const meta = new Map<string, PosMeta>();
const pending = new Map<string, { mint: string; side: string; sol: number }>();
const roundTripped = new Set<string>();
let startTs = 0;
let nowTs = 0;
let cashSol = 10;
let orderSeq = 0;
let maxPositions = 5;
let maxOrders = 16;
const positions = new Map<string, { tokens: bigint; costSol: number }>();

function getMint(id: string, ts: number): Mint {
  let m = mints.get(id);
  if (!m) {
    m = { firstTs: ts, lastTs: ts, price: 0, peak: 0, reserve: 0, trades: [], prices: [], entries: 0, lastExitTs: -1e9, boughtSol: 0 };
    mints.set(id, m);
  }
  return m;
}

function flow(m: Mint, win: number) {
  let buyVol = 0, sellVol = 0;
  const buyers = new Set<string>();
  for (let i = m.trades.length - 1; i >= 0; i--) {
    const t = m.trades[i];
    if (t.ts < nowTs - win) break;
    if (t.buy) { buyVol += t.sol; buyers.add(t.user); } else sellVol += t.sol;
  }
  return { buyVol, sellVol, net: buyVol - sellVol, buyers: buyers.size };
}

function momentum(m: Mint, win: number): number {
  let then = 0;
  for (const pt of m.prices) {
    if (pt.ts >= nowTs - win) { then = pt.p; break; }
    then = pt.p;
  }
  if (!then || !m.price) return 0;
  return m.price / then - 1;
}

function posValueSol(mint: string): number {
  const pos = positions.get(mint);
  const m = mints.get(mint);
  if (!pos || !m || !m.price) return 0;
  // price is SOL per whole token; token_amount is raw units (6 decimals)
  return (Number(pos.tokens) / 1e6) * m.price;
}

function equitySol(): number {
  let eq = cashSol;
  for (const mint of positions.keys()) eq += posValueSol(mint);
  return eq;
}

function pendingBuySol(): number {
  let s = 0;
  for (const p of pending.values()) if (p.side === 'buy') s += p.sol;
  return s;
}
function hasPending(mint: string, side: string): boolean {
  for (const p of pending.values()) if (p.mint === mint && p.side === side) return true;
  return false;
}

function buyOrder(mint: string, sol: number, orders: Order[]): boolean {
  if (orders.length >= maxOrders) return false;
  const lamports = Math.floor(sol * 1e9);
  if (lamports < 1000000) return false;
  const id = 'o' + (++orderSeq);
  orders.push({ side: 'buy', client_id: id, mint, quote_lamports: String(lamports), max_slippage_bps: CFG.slipBuy });
  pending.set(id, { mint, side: 'buy', sol });
  return true;
}

function sellOrder(mint: string, frac: number, orders: Order[]): boolean {
  if (orders.length >= maxOrders) return false;
  const pos = positions.get(mint);
  if (!pos || pos.tokens <= 0n) return false;
  let amt = frac >= 1 ? pos.tokens : (pos.tokens * BigInt(Math.round(frac * 10000))) / 10000n;
  if (amt <= 0n) return false;
  const id = 'o' + (++orderSeq);
  orders.push({ side: 'sell', client_id: id, mint, token_amount: amt.toString(), max_slippage_bps: CFG.slipSell });
  pending.set(id, { mint, side: 'sell', sol: 0 });
  return true;
}

function handleBatch(batch: any): Order[] {
  const orders: Order[] = [];
  const touched = new Set<string>();

  for (const fill of batch.fills ?? []) {
    pending.delete(fill.client_id);
    const m = mints.get(fill.mint);
    if (fill.status === 'filled' && fill.side === 'buy') {
      const sol = Number(fill.quote_lamports) / 1e9;
      if (m) m.boughtSol += sol;
      if (!meta.has(fill.mint)) {
        meta.set(fill.mint, { firstBuyTs: nowTs, peakRatio: 1, lastAddTs: nowTs, banked1: false, banked2: false, filler: false });
      }
    }
    if (fill.status === 'filled' && fill.side === 'sell') {
      if (m && m.boughtSol >= 0.01) roundTripped.add(fill.mint);
      if (m) m.lastExitTs = nowTs;
    }
  }

  cashSol = Number(batch.account?.cash_lamports ?? 0) / 1e9;
  positions.clear();
  for (const p of batch.account?.positions ?? []) {
    positions.set(p.mint, { tokens: BigInt(p.token_amount), costSol: Number(p.cost_lamports) / 1e9 });
  }
  for (const mint of [...meta.keys()]) {
    if (!positions.has(mint) && !hasPending(mint, 'buy')) meta.delete(mint);
  }

  for (const ev of batch.events ?? []) {
    const ts = Number(ev.timestamp ?? 0);
    if (ts > 0) {
      if (!startTs) startTs = ts;
      if (ts > nowTs) nowTs = ts;
    }
    const m = getMint(ev.mint, ts || nowTs);
    touched.add(ev.mint);
    if (ev.event === 'TradeEvent') {
      const vq = Number(ev.virtual_quote_reserves) / 1e9;
      const vt = Number(ev.virtual_token_reserves) / 1e6;
      if (vt > 0) {
        m.price = vq / vt;
        if (m.price > m.peak) m.peak = m.price;
        m.prices.push({ ts, p: m.price });
      }
      m.reserve = Number(ev.real_quote_reserves) / 1e9;
      m.lastTs = ts;
      m.trades.push({ ts, sol: Number(ev.quote_amount) / 1e9, buy: !!ev.is_buy, user: String(ev.user) });
    } else if (ev.event === 'CreateEvent') {
      m.firstTs = ts;
      const vq = Number(ev.virtual_quote_reserves) / 1e9;
      const vt = Number(ev.virtual_token_reserves) / 1e6;
      if (vt > 0 && !m.price) { m.price = vq / vt; m.peak = m.price; }
    }
    // prune old window data occasionally
    if (m.trades.length > 4000) m.trades = m.trades.filter((t) => t.ts >= nowTs - 400);
    if (m.prices.length > 4000) m.prices = m.prices.filter((pt) => pt.ts >= nowTs - 400);
  }
  for (const mark of batch.marks ?? []) {
    const m = getMint(mark.mint, nowTs);
    const vq = Number(mark.virtual_quote_reserves) / 1e9;
    const vt = Number(mark.virtual_token_reserves) / 1e6;
    if (vt > 0) {
      m.price = vq / vt;
      if (m.price > m.peak) m.peak = m.price;
    }
    m.reserve = Number(mark.real_quote_reserves) / 1e9;
    touched.add(mark.mint);
  }
  if (!startTs) return orders;
  const elapsed = nowTs - startTs;
  const flatten = elapsed >= CFG.windowSec - CFG.flattenBeforeEnd;
  const noBuy = elapsed >= CFG.windowSec - CFG.noBuyBeforeEnd;
  const eq = equitySol();
  const stakeCap = Math.min(3.5, Math.max(2, eq * 0.35));

  // ---- exits + press adds on held positions
  for (const mint of [...positions.keys()]) {
    const pos = positions.get(mint)!;
    const m = mints.get(mint);
    const pm = meta.get(mint);
    if (!m || !pm || pos.costSol <= 0) continue;
    if (hasPending(mint, 'sell')) continue;
    const value = posValueSol(mint);
    const ratio = value / pos.costSol;
    if (ratio > pm.peakRatio) pm.peakRatio = ratio;
    const held = nowTs - pm.firstBuyTs;

    let exit = false;
    if (flatten) exit = true;
    else if (pm.filler && (held >= CFG.fillerHold || ratio >= 1.08 || ratio <= 0.92)) exit = true;
    else if (ratio <= CFG.stop) exit = true;
    else if (pm.peakRatio >= CFG.trailArm && ratio < pm.peakRatio * CFG.trailFrac) exit = true;
    else if (m.reserve >= CFG.gradReserve && ratio >= CFG.gradRatio) exit = true;
    else if (held >= CFG.stale2 && ratio < CFG.stale2Ratio) exit = true;
    else if (held >= CFG.stale1 && ratio < CFG.stale1Ratio) exit = true;
    else if (held >= 600 && ratio < 1.1 && flow(m, 60).net < -1.5) exit = true;

    if (exit) { sellOrder(mint, 1, orders); continue; }

    if (!pm.banked2 && ratio >= CFG.bank2Ratio) {
      if (sellOrder(mint, CFG.bank2Frac, orders)) { pm.banked2 = true; pm.banked1 = true; }
      continue;
    }
    if (!pm.banked1 && ratio >= CFG.bank1Ratio) {
      if (sellOrder(mint, CFG.bank1Frac, orders)) pm.banked1 = true;
      continue;
    }

    // press add into confirmed strength
    if (!noBuy && !pm.filler && !hasPending(mint, 'buy')
      && ratio >= CFG.addRatio && nowTs - pm.lastAddTs >= CFG.addGap
      && pos.costSol < stakeCap && m.reserve >= 10 && m.reserve <= CFG.reserveMax
      && flow(m, CFG.flowWin).net >= CFG.addFlowNetMin) {
      const room = stakeCap - pos.costSol;
      const size = Math.min(m.reserve * 0.0098, room, cashSol - pendingBuySol() - 0.3);
      if (size >= 0.03 && buyOrder(mint, size, orders)) pm.lastAddTs = nowTs;
    }
  }

  if (noBuy) return orders;

  // ---- new entries: crowd-confirmed mature curves, best score first
  const freeSlots = maxPositions - positions.size
    - [...pending.values()].filter((p) => p.side === 'buy' && !positions.has(p.mint)).length;
  if (freeSlots > 0) {
    const cands: { mint: string; score: number; reserve: number }[] = [];
    for (const mint of touched) {
      if (positions.has(mint) || hasPending(mint, 'buy')) continue;
      const m = mints.get(mint)!;
      if (m.reserve < CFG.reserveMin || m.reserve > CFG.reserveMax) continue;
      if (nowTs - m.firstTs < CFG.ageMin) continue;
      if (nowTs - m.lastTs > 90) continue;
      if (m.entries >= CFG.entriesPerCoinMax) continue;
      if (nowTs - m.lastExitTs < CFG.cooldown) continue;
      if (!m.peak || !m.price) continue;
      const dip = m.price / m.peak;
      if (dip < CFG.dipMin || dip > CFG.dipMax) continue;
      const f = flow(m, CFG.flowWin);
      if (f.net < CFG.netMin || f.buyers < CFG.buyersMin) continue;
      const share = f.buyVol / Math.max(0.0001, f.buyVol + f.sellVol);
      if (share < CFG.buyShareMin) continue;
      const mom = momentum(m, CFG.flowWin);
      if (mom < CFG.momMin || mom > CFG.momMax) continue;
      const score = f.net * Math.sqrt(f.buyers) * (1 + Math.min(m.reserve, 85) / 85) * (0.7 + dip * 0.3);
      cands.push({ mint, score, reserve: m.reserve });
    }
    cands.sort((a, b) => b.score - a.score);
    let slots = freeSlots;
    for (const c of cands) {
      if (slots <= 0) break;
      const size = Math.min(c.reserve * 0.0098, 0.65, cashSol - pendingBuySol() - 0.3);
      if (size < 0.05) continue;
      if (buyOrder(c.mint, size, orders)) {
        const m = mints.get(c.mint)!;
        m.entries++;
        meta.set(c.mint, { firstBuyTs: nowTs, peakRatio: 1, lastAddTs: nowTs, banked1: false, banked2: false, filler: false });
        slots--;
      }
    }

    // guardrail filler only when distinct round trips lag pace late
    const paceTarget = Math.min(26, 10 + elapsed / 900);
    if (slots > 0 && elapsed > CFG.fillerAfter && roundTripped.size < paceTarget) {
      for (const mint of touched) {
        if (positions.has(mint) || hasPending(mint, 'buy') || roundTripped.has(mint)) continue;
        const m = mints.get(mint)!;
        if (m.reserve < 10 || nowTs - m.lastTs > 60) continue;
        if (buyOrder(mint, CFG.fillerSize, orders)) {
          meta.set(mint, { firstBuyTs: nowTs, peakRatio: 1, lastAddTs: nowTs, banked1: false, banked2: false, filler: true });
        }
        break;
      }
    }
  }
  return orders;
}

const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const text = line.trim();
  if (!text) return;
  let msg: any;
  try { msg = JSON.parse(text); } catch { return; }
  if (msg.type === 'hello') {
    maxPositions = msg.caps?.max_open_positions ?? 5;
    maxOrders = msg.caps?.max_orders_per_batch ?? 16;
    cashSol = Number(msg.capital?.lamports ?? 10000000000) / 1e9;
    return;
  }
  if (msg.type === 'batch') {
    let orders: Order[] = [];
    try { orders = handleBatch(msg); } catch { orders = []; }
    process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
    return;
  }
  if (msg.type === 'done') process.exit(0);
});
