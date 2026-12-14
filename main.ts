// Deterministic paper bot for pumpfun-replay: launch conviction, flow
// runners, and small guardrail probes. Decisions use only batch data.
import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const L = 1e9;
type Kind = 'launch' | 'runner' | 'probe';
interface Slice { slot: number; buy: number; sell: number; who: Set<string> }
interface Coin { maker: string; born: number; makerOut: boolean; hist: Slice[]; lastBuy: number }
interface Pos { kind: Kind; since: number; peak: number; exiting: boolean }
interface Tally { bornHere: boolean; makerBuy: number; makerSell: number; buy: number; sell: number; who: Set<string>; whaleSell: number }

const coins = new Map<string, Coin>();
const pos = new Map<string, Pos>();
const tried = new Set<string>();
let t0 = -1, entries = 0, probesDone = 0;

function tallyBatch(b: Batch): Map<string, Tally> {
  const m = new Map<string, Tally>();
  const get = (mint: string): Tally => {
    let t = m.get(mint);
    if (!t) { t = { bornHere: false, makerBuy: 0, makerSell: 0, buy: 0, sell: 0, who: new Set(), whaleSell: 0 }; m.set(mint, t); }
    return t;
  };
  for (const ev of b.events) {
    if (ev.event === 'CreateEvent') {
      get(ev.mint).bornHere = true;
      coins.set(ev.mint, { maker: ev.creator, born: b.slot, makerOut: false, hist: [], lastBuy: 0 });
    } else if (ev.event === 'TradeEvent') {
      const t = get(ev.mint), amt = Number(BigInt((ev as { quote_amount: string }).quote_amount)), c = coins.get(ev.mint);
      if (ev.is_buy) {
        t.buy += amt; t.who.add(ev.user);
        if (c && ev.user === c.maker) t.makerBuy += amt;
      } else {
        t.sell += amt; t.whaleSell = Math.max(t.whaleSell, amt);
        if (c && ev.user === c.maker) { t.makerSell += amt; c.makerOut = true; }
      }
    }
  }
  for (const [mint, t] of m) {
    const c = coins.get(mint); if (!c) continue;
    c.lastBuy = t.buy;
    c.hist.push({ slot: b.slot, buy: t.buy, sell: t.sell, who: t.who });
    while (c.hist.length && b.slot - c.hist[0].slot > 40) c.hist.shift();
  }
  return m;
}

function mark(s: BotState, mint: string): number {
  const p = s.positions.get(mint), c = s.curves.get(mint);
  if (!p || !c || c.virtual_token_reserves === 0n) return 0;
  return Number((p.token_amount * c.virtual_quote_reserves) / c.virtual_token_reserves);
}

function decide(s: BotState, b: Batch): OrderInput[] {
  const slot = b.slot;
  if (t0 < 0) t0 = slot;
  const tallies = tallyBatch(b);
  for (const f of b.fills) {
    if (f.side !== 'sell') continue;
    const p = pos.get(f.mint); if (!p) continue;
    if (f.status === 'filled') { if (p.kind === 'probe') probesDone++; pos.delete(f.mint); }
    else p.exiting = false;
  }
  if (slot % 2000 === 0) for (const [mint, c] of coins)
    if (!pos.has(mint) && slot - c.born > 4000) coins.delete(mint);

  const orders: OrderInput[] = [];
  const caps = s.hello.caps, fee = Number(s.txFeeLamports());
  let cash = Number(s.freeCashLamports());
  let room = caps.max_open_positions - s.committedPositionCount();

  const sellAll = (mint: string) => {
    const p = s.positions.get(mint), n = pos.get(mint);
    if (!p || !n || n.exiting || orders.length >= caps.max_orders_per_batch) return;
    n.exiting = true;
    orders.push({ side: 'sell', mint, token_amount: p.token_amount, max_slippage_bps: 10000 });
  };
  const buy = (mint: string, want: number, kind: Kind): boolean => {
    const amt = Math.floor(Math.min(want, Number(s.maxBuyLamports(mint))));
    if (amt < 0.01 * L || cash < amt + fee || orders.length >= caps.max_orders_per_batch) return false;
    const old = pos.get(mint);
    if (!old && room <= 0) return false;
    orders.push({ side: 'buy', mint, quote_lamports: BigInt(amt), max_slippage_bps: 2500 });
    cash -= amt + fee;
    if (!old) { room--; pos.set(mint, { kind, since: slot, peak: 0, exiting: false }); tried.add(mint); entries++; }
    return true;
  };

  // exits
  for (const [mint, n] of [...pos]) {
    const p = s.positions.get(mint); if (!p) continue;
    const t = tallies.get(mint), c = coins.get(mint), v = mark(s, mint);
    n.peak = Math.max(n.peak, v);
    const cost = Number(p.cost_lamports), pnl = cost ? v / cost - 1 : 0, age = slot - n.since;
    let out = !!(t && t.makerSell > 0);
    if (n.kind === 'launch') {
      if (age >= 12 || pnl >= 0.25 || pnl <= -0.08) out = true;
      if (t && t.whaleSell > 0.3 * L && pnl < 0.05) out = true;
      if (c && age >= 8 && c.lastBuy === 0 && pnl < 0) out = true;
    } else if (n.kind === 'probe') {
      if (age >= 12 || pnl >= 0.25 || pnl <= -0.08) out = true;
    } else {
      if (pnl <= -0.12 || age >= 1200) out = true;
      if (n.peak > 1.15 * cost && v < 0.82 * n.peak) out = true;
      if (t && t.sell > 2 * t.buy && t.sell > 0.5 * L) out = true;
    }
    if (out) sellAll(mint);
  }
  if (entries >= 50) return orders;

  // runners: young liquid curve, strong 40-slot net inflow, many buyers
  let runners = [...pos.values()].filter((n) => n.kind === 'runner').length;
  const cand: { mint: string; net: number }[] = [];
  for (const mint of tallies.keys()) {
    const c = coins.get(mint); if (!c || c.makerOut) continue;
    const age = slot - c.born; if (age < 3 || age > 900) continue;
    const curve = s.curves.get(mint); if (!curve || curve.complete) continue;
    const res = Number(curve.real_quote_reserves);
    if (res < 8 * L || res > 72 * L) continue;
    let buySum = 0, sellSum = 0; const who = new Set<string>();
    for (const h of c.hist) { buySum += h.buy; sellSum += h.sell; for (const w of h.who) who.add(w); }
    const net = buySum - sellSum;
    if (net < 4 * L || who.size < 12) continue;
    if (sellSum > 0 && buySum / sellSum < 2.5) continue;
    cand.push({ mint, net });
  }
  cand.sort((a, b2) => b2.net - a.net);
  for (const { mint } of cand) {
    const old = pos.get(mint);
    if (old && old.kind !== 'runner') continue;
    if (!old && runners >= 2) continue;
    const spent = Number(s.positions.get(mint)?.cost_lamports ?? 0n);
    if (spent >= 0.8 * L) continue;
    if (buy(mint, Math.min(Number(s.maxBuyLamports(mint)), 0.8 * L - spent), 'runner') && !old) runners++;
  }

  // launches: creator conviction in the birth batch, little selling
  for (const [mint, t] of tallies) {
    if (!t.bornHere || tried.has(mint)) continue;
    const curve = s.curves.get(mint); if (!curve || curve.complete) continue;
    if (t.makerBuy < 0.4 * L || Number(curve.real_quote_reserves) < 1.0 * L) continue;
    if (t.who.size < 2 || t.sell > 0.2 * t.buy) continue;
    buy(mint, Number(s.maxBuyLamports(mint)), 'launch');
  }

  // probes: tiny round trips until 24 distinct coins qualify
  const probesHeld = [...pos.values()].filter((n) => n.kind === 'probe').length;
  let want = 24 - probesDone - probesHeld;
  const floor = slot - t0 > 20000 ? 1.2 * L : 1.5 * L;
  for (const [mint, t] of tallies) {
    if (want <= 0 || room <= 1) break;
    if (tried.has(mint) || pos.has(mint)) continue;
    const c = coins.get(mint); if (!c || c.makerOut || slot - c.born > 300) continue;
    const curve = s.curves.get(mint); if (!curve || curve.complete) continue;
    if (Number(curve.real_quote_reserves) < floor || t.buy <= t.sell) continue;
    if (buy(mint, 0.012 * L, 'probe')) want--;
  }
  return orders;
}

await runBot({ onBatch: (s: BotState, b: Batch) => decide(s, b) });
