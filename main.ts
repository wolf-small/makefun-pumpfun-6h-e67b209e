// Pump.fun 6H Paper Sprint — bonding-curve-reserves momentum bot.
//
// Design (from the fleet's pump.fun v2/v3 principles, calibrated on this
// kit's dev window with an offline replica of the replay engine):
//  - Track BONDING-CURVE RESERVES per coin. Never keep a self-summed
//    wallet-balance ledger: the harness runs CHEAT_CHECK twin (jitter +
//    150-slot shift) and blocks (random 8-trade segments spliced from other
//    coins), and a wallet ledger breaks under blocks. Reserves only.
//  - Enter only on net-green slots (buySol > sellSol this slot, green
//    streak >= 1) in the liquidity zone rq 20..60 SOL, with a 5-factor
//    confidence score (early-cohort share, net 300-slot flow, 300-slot
//    volume, dev share, 1500-slot launch count) above a cutoff, and only
//    on coins young enough (<= 500 slots) with strong recent net flow.
//  - Early-dump shield: the inventory of wallets that bought within
//    createSlot+3 (a FROZEN birth snapshot) as a share of the real
//    circulating supply on the curve now; block extreme concentration only
//    (rug-level s3/dev/top5 shares).
//  - Exits are fast: a small-rung profit ladder, a trailing stop, a tight
//    stop-loss, a red-slot exit, a time stop and a max hold. Losers dump in
//    ~15 slots while winners climb over ~60, so losers are cut at -3% and
//    winners are banked rung by rung.
//  - Slippage caps are tight and proportional to confidence (~50 bps):
//    with 2-slot latency they act as a calm-market filter — an order whose
//    fill would be much worse than the decision price is rejected for free
//    and retried next slot instead of chasing a spike.
//  - Profit-gated pyramiding: only add to a core position really up
//    (>= +15% here) and holding >= 88% of its peak, rq >= 15 SOL, small
//    size, long gap. Never pyramid a loser.
//  - Smooth CPPI-style brake with a 15% floor (never locks cash fully).
//  - Pre-graduation harvest: at rq >= 70 SOL take up to 50% in at most
//    2 steps before the CompleteEvent zeroes the skew.
//  - Compliance pacing floor: trade >= 26 distinct coins per 6h window;
//    if short, a tiny scout (~0.014 SOL) auto-stops once the minimum is
//    reached. One entry per coin ever (no re-entry into a dumped coin).
//  - Hard stop: flatten everything and stop if equity falls under 65% of
//    its peak (max drawdown stays well under the 50% guardrail).
//
// Deterministic: no clock, no environment, no Math.random; every decision
// is a pure function of the batches seen so far. Same input gives a
// byte-identical reply stream.

import {
  runBot,
  LAMPORTS_PER_SOL,
  type Batch,
  type BotState,
  type OrderInput,
} from './vendor/makefun-bot.ts';

const LAM = 1_000_000_000n;
const TX_FEE = 105_000n; // base 5000 + priority 100000 lamports per order
const MIN_BUY = 10_000_000n; // 0.01 SOL: the round-trip minimum
const MAX_POS = 5;

// ---- entry ----
const RQ_LO = 20; // SOL of real quote reserves; prefer the 20..60 zone
const RQ_HI = 60;
const GS_MIN = 1; // green streak: consecutive net-green slots
const NET300_MIN = 20; // SOL of net buy flow over the trailing 300 slots
const AGE_MAX = 500; // slots since creation
const CONF_CUT = 0.4;
const BASE_SIZE_SOL = 0.3; // SOL, scaled by (0.5 + confidence) * CPPI factor
const SINGLE_ENTRY = true; // one entry per coin ever; no re-entry

// ---- exits ----
const LADDER: ReadonlyArray<readonly [number, number]> = [
  [0.03, 0.5], // sell 50% of what remains at +3%
  [0.06, 0.3], // sell 30% of what remains at +6%
  [0.1, 0.2], // sell 20% of what remains at +10%
];
const TRAIL_ARM = 0.08; // arm the trailing stop once peak ret reaches +8%
const TRAIL_GIVE = 0.06; // exit when ret falls 6pp below its peak
const STOP_LOSS = 0.03; // hard stop at -3% (losers dump in ~15 slots)
const RED_EXIT_RET = 0; // red slot while underwater -> exit at once
const TIME_STOP_SLOTS = 30;
const TIME_STOP_RET = 0.01;
const MAX_HOLD_SLOTS = 300;
const HARVEST_RQ = 70; // pre-graduation harvest starts here
const HARVEST_STEPS = 2;

// ---- pyramiding (profit-gated, conservative) ----
const PYR_MIN_RET = 0.15; // really up >= +15%
const PYR_PEAK_FRAC = 0.88; // holding >= 88% of its peak
const PYR_MIN_RQ = 15; // SOL; no pyramiding below 15 SOL reserves
const PYR_GAP = 200; // slots between adds
const PYR_SIZE_SOL = 0.05;

// ---- risk ----
const CPPI_FLOOR = 1_500_000_000n; // 1.5 SOL protected; floor is 15% of capital
const CPPI_MIN = 0.15; // never lock cash fully
const HARD_STOP_KEEP = 0.65; // stop trading under 65% of peak equity

// ---- shield (rug-level concentration only) ----
const S3_BLOCK = 2.0;
const DEV_BLOCK = 0.8;
const TOP5_BLOCK = 1.5;

// ---- 5-factor confidence ----
const W_S3 = 0.1;
const W_DEV = 0.1;
const W_TOP5 = 0.05;
const W_NET = 0.35;
const W_VOL = 0.2;
const W_LC = 0.05;
const NET_SCALE = 25; // SOL
const VOL_SCALE = 40; // SOL
const DEV_LO = 0.1;
const DEV_HI = 0.5;
const TOP5_LO = 0.5;
const TOP5_HI = 1.0;
const LC_LO = 3;
const LC_HI = 12;

// ---- slippage: tight, proportional to confidence ----
const SLIP_BASE = 40;
const SLIP_SCALE = 20;

// ---- compliance pacing floor ----
const SCOUT_MIN_COINS = 26;
const SCOUT_SIZE = 14_000_000n; // ~0.014 SOL
const SCOUT_RQ_LO = 3;
const SCOUT_RQ_HI = 60;
const SCOUT_CREATED_MIN = 150; // start scouting only once 150 coins exist:
// the scout is a backstop for a slow window, not an early accelerator.
// Scouting too early buys 26 tiny positions before normal entries ramp
// up and drags PnL by ~0.10 SOL in fees; by 150 creates the normal lane
// has had its chance and the floor still has time to fill.

interface Coin {
  mint: string;
  created: number | null;
  creator: string | null;
  vt0: bigint;
  vq: bigint;
  vt: bigint;
  rq: bigint;
  rt: bigint;
  birth: Map<string, bigint>;
  frozen: boolean;
  s3net: bigint;
  devnet: bigint;
  top5net: bigint;
  gs: number;
  win: Array<[number, bigint, bigint]>; // [slot, buyLamports, sellLamports]
  net300: number; // SOL
  vol300: number; // SOL
  complete: boolean;
}

interface PosMeta {
  entrySlot: number;
  peakRet: number;
  peakPrice: number;
  entryPrice: number;
  stage: number;
  harvest: number;
  lastPyr: number;
  conf: number;
  scout: boolean;
}

const coins = new Map<string, Coin>();
const creates: number[] = []; // slots of CreateEvents, in order
let createdCount = 0;
const posMeta = new Map<string, PosMeta>();
const enteredOnce = new Set<string>();
const entryConf = new Map<string, number>();
const tradedMints = new Set<string>(); // mints with a filled buy
const exitedUntil = new Map<string, number>();
let equityPeak = 10n * LAM;
let stopped = false;
let firstSlot = -1;

function priceOf(c: Coin): number {
  if (c.vt <= 0n) return 0;
  return Number(c.vq) / Number(c.vt); // lamports per token
}

function circNow(c: Coin): bigint {
  return c.vt0 - c.vt;
}

/** Frozen birth snapshot over current circulating supply. */
function shares(c: Coin): [number, number, number] {
  const circ = circNow(c);
  if (circ <= 0n) return [9, 9, 9];
  const f = Number(circ);
  return [Number(c.s3net) / f, Number(c.devnet) / f, Number(c.top5net) / f];
}

function launchCount(slot: number): number {
  while (creates.length > 0 && creates[0] < slot - 1500) creates.shift();
  return creates.length;
}

function clamp01(x: number): number {
  return x < 0 ? 0 : x > 1 ? 1 : x;
}

function confidence(c: Coin, slot: number): number {
  const [s3, dev, top5] = shares(c);
  // s3: inverted-U — a holding early cohort is bullish, extreme
  // concentration is a rug; peak score for s3 in [0.5, 1.0].
  let fS3: number;
  if (s3 < 0.5) fS3 = Math.max(0, s3 / 0.5);
  else if (s3 <= 1.0) fS3 = 1;
  else fS3 = Math.max(0, 1 - (s3 - 1.0));
  const fDev = clamp01((DEV_HI - dev) / (DEV_HI - DEV_LO));
  const fTop5 = clamp01((TOP5_HI - top5) / (TOP5_HI - TOP5_LO));
  const fNet = clamp01(c.net300 / NET_SCALE);
  const fVol = clamp01(c.vol300 / VOL_SCALE);
  const lc = launchCount(slot);
  const fLc = clamp01((LC_HI - lc) / (LC_HI - LC_LO));
  return (
    W_S3 * fS3 + W_DEV * fDev + W_TOP5 * fTop5 + W_NET * fNet + W_VOL * fVol + W_LC * fLc
  );
}

function shieldBlocked(c: Coin): boolean {
  const [s3, dev, top5] = shares(c);
  return s3 > S3_BLOCK || dev > DEV_BLOCK || top5 > TOP5_BLOCK;
}

function slipFor(conf: number): number {
  return Math.round(SLIP_BASE + conf * SLIP_SCALE);
}

/** Net close value of a position in lamports (curve + tx fees deducted). */
function closeValue(tokens: bigint, c: Coin): bigint {
  const p = priceOf(c);
  if (p <= 0) return 0n;
  const gross = BigInt(Math.floor(Number(tokens) * p));
  const net = (gross * 9875n) / 10000n - TX_FEE;
  return net > 0n ? net : 0n;
}

function equityNow(state: BotState): bigint {
  let e = state.cash;
  for (const [mint, pos] of state.positions) {
    const c = coins.get(mint);
    if (c) e += closeValue(pos.token_amount, c);
  }
  return e;
}

function cppiFactor(state: BotState): number {
  const eq = equityNow(state);
  if (eq > equityPeak) equityPeak = eq;
  if (eq <= CPPI_FLOOR) return CPPI_MIN;
  const f = Number(eq - CPPI_FLOOR) / Number(10n * LAM - CPPI_FLOOR);
  return Math.max(CPPI_MIN, Math.min(1, f));
}

function getCoin(mint: string): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint,
      created: null,
      creator: null,
      vt0: 0n,
      vq: 0n,
      vt: 0n,
      rq: 0n,
      rt: 0n,
      birth: new Map(),
      frozen: true,
      s3net: 0n,
      devnet: 0n,
      top5net: 0n,
      gs: 0,
      win: [],
      net300: 0,
      vol300: 0,
      complete: false,
    };
    coins.set(mint, c);
  }
  return c;
}

function freezeBirth(c: Coin): void {
  if (c.frozen) return;
  c.frozen = true;
  let s3 = 0n;
  const positives: bigint[] = [];
  for (const v of c.birth.values()) if (v > 0n) {
    s3 += v;
    positives.push(v);
  }
  positives.sort((a, b) => (a > b ? -1 : a < b ? 1 : 0));
  let top5 = 0n;
  for (let i = 0; i < Math.min(5, positives.length); i++) top5 += positives[i];
  c.s3net = s3;
  c.devnet = c.creator !== null ? (c.birth.get(c.creator) ?? 0n) : 0n;
  if (c.devnet < 0n) c.devnet = 0n;
  c.top5net = top5;
}

async function onBatch(state: BotState, batch: Batch): Promise<OrderInput[]> {
  const slot = batch.slot;
  if (firstSlot < 0) firstSlot = slot;
  const orders: OrderInput[] = [];
  if (stopped) return orders;

  // Filled buys so far count toward the compliance floor.
  for (const f of batch.fills) {
    if (f.status === 'filled' && f.side === 'buy') tradedMints.add(f.mint);
  }

  // Per-slot aggregates for the coins traded in this batch.
  const agg = new Map<string, [bigint, bigint]>();
  for (const e of batch.events) {
    const mint = e.mint;
    if (e.event === 'CreateEvent') {
      const c = getCoin(mint);
      c.created = e.slot;
      c.creator = e.creator;
      c.vt0 = BigInt(e.virtual_token_reserves);
      c.vq = BigInt(e.virtual_quote_reserves);
      c.vt = BigInt(e.virtual_token_reserves);
      c.rq = 0n;
      c.rt = BigInt(e.real_token_reserves);
      c.frozen = false;
      creates.push(e.slot);
      createdCount++;
      continue;
    }
    const c = getCoin(mint);
    if (e.event === 'TradeEvent') {
      c.vq = BigInt(e.virtual_quote_reserves);
      c.vt = BigInt(e.virtual_token_reserves);
      c.rq = BigInt(e.real_quote_reserves);
      c.rt = BigInt(e.real_token_reserves);
      if (c.vt0 === 0n) c.vt0 = c.vt;
      const a = agg.get(mint) ?? [0n, 0n];
      const s = BigInt(e.sol_amount);
      if (e.is_buy) a[0] += s;
      else a[1] += s;
      agg.set(mint, a);
      // Birth-window wallet nets, frozen at createSlot + 3.
      if (c.created !== null && !c.frozen && e.slot <= c.created + 3) {
        const tok = BigInt(e.token_amount);
        const prev = c.birth.get(e.user) ?? 0n;
        c.birth.set(e.user, prev + (e.is_buy ? tok : -tok));
      }
    } else if (e.event === 'CompleteEvent') {
      c.complete = true;
    }
  }

  // Freeze birth windows whose window passed; update green streaks and
  // trailing 300-slot net flow / volume.
  for (const [mint, pair] of agg) {
    const c = coins.get(mint)!;
    if (c.created !== null && !c.frozen && slot > c.created + 3) freezeBirth(c);
    const buySol = Number(pair[0]) / 1e9;
    const sellSol = Number(pair[1]) / 1e9;
    if (buySol > sellSol) c.gs += 1;
    else if (sellSol > buySol) c.gs = 0;
    c.win.push([slot, pair[0], pair[1]]);
    c.net300 += buySol - sellSol;
    c.vol300 += buySol + sellSol;
    while (c.win.length > 0 && c.win[0][0] < slot - 300) {
      const old = c.win.shift()!;
      c.net300 -= Number(old[1]) / 1e9 - Number(old[2]) / 1e9;
      c.vol300 -= Number(old[1]) / 1e9 + Number(old[2]) / 1e9;
    }
  }

  // Hard stop: flatten everything and stop if equity fell under 65% of peak.
  const eq = equityNow(state);
  if (eq > equityPeak) equityPeak = eq;
  if (eq < (equityPeak * 65n) / 100n && equityPeak > 0n) {
    for (const [mint, pos] of state.positions) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: 300,
      });
    }
    stopped = true;
    return orders;
  }

  const cppi = cppiFactor(state);
  let freeCash = state.freeCashLamports();
  if (freeCash < 0n) freeCash = 0n;

  // Clean up metadata for positions that are gone (sold / completed).
  for (const mint of [...posMeta.keys()]) {
    if (!state.positions.has(mint)) {
      let pendingBuy = false;
      for (const p of state.pending.values()) {
        if (p.order.mint === mint && p.order.side === 'buy') {
          pendingBuy = true;
          break;
        }
      }
      if (!pendingBuy) posMeta.delete(mint);
    }
  }

  // ---- manage open positions ----
  for (const [mint, pos] of state.positions) {
    const c = coins.get(mint);
    if (!c) continue;
    let meta = posMeta.get(mint);
    if (!meta) {
      const p0 = priceOf(c);
      meta = {
        entrySlot: slot,
        peakRet: -1e9,
        peakPrice: p0,
        entryPrice: p0,
        stage: 0,
        harvest: 0,
        lastPyr: -1e9,
        conf: entryConf.get(mint) ?? 0.5,
        scout: false,
      };
      posMeta.set(mint, meta);
    }
    const price = priceOf(c);
    if (meta.peakPrice <= 0) {
      meta.peakPrice = price;
      meta.entryPrice = price;
    }
    if (price > meta.peakPrice) meta.peakPrice = price;
    const mtmNet = closeValue(pos.token_amount, c);
    const cost = pos.cost_lamports;
    const ret = cost > 0n ? Number(mtmNet) / Number(cost) - 1 : 0;
    if (ret > meta.peakRet) meta.peakRet = ret;
    const rq = Number(c.rq) / 1e9;
    const sellSlip = slipFor(meta.conf);
    const sellAll = (): void => {
      orders.push({
        side: 'sell',
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: sellSlip,
      });
      exitedUntil.set(mint, SINGLE_ENTRY ? Number.POSITIVE_INFINITY : slot + 500);
      posMeta.delete(mint);
    };

    // Pre-graduation harvest: at rq >= 70 take up to 50% in at most 2 steps
    // before the CompleteEvent zeroes the skew.
    if (rq >= HARVEST_RQ && meta.harvest < HARVEST_STEPS) {
      const frac = meta.harvest === 0 ? 0.25 : 0.33;
      const amt = (pos.token_amount * BigInt(Math.floor(frac * 100))) / 100n;
      if (amt > 0n) {
        orders.push({ side: 'sell', mint, token_amount: amt, max_slippage_bps: sellSlip });
        meta.harvest++;
        continue;
      }
    }
    // Red-slot exit: this slot turned red while underwater -> get out fast.
    const pair = agg.get(mint);
    if (
      pair !== undefined &&
      pair[1] > pair[0] &&
      ret < RED_EXIT_RET &&
      slot - meta.entrySlot > 3
    ) {
      sellAll();
      continue;
    }
    // Profit ladder (scout positions exit all at once instead).
    if (!meta.scout && meta.stage < LADDER.length && ret >= LADDER[meta.stage][0]) {
      const frac = LADDER[meta.stage][1];
      const amt = (pos.token_amount * BigInt(Math.floor(frac * 100))) / 100n;
      if (amt > 0n) {
        orders.push({ side: 'sell', mint, token_amount: amt, max_slippage_bps: sellSlip });
        meta.stage++;
        continue;
      }
    }
    // Trailing stop.
    if (meta.peakRet >= TRAIL_ARM && ret < meta.peakRet - TRAIL_GIVE) {
      sellAll();
      continue;
    }
    // Stop-loss.
    if (ret <= -STOP_LOSS) {
      sellAll();
      continue;
    }
    // Time stop: a position that has not moved up quickly is dead money.
    if (slot - meta.entrySlot > TIME_STOP_SLOTS && ret < TIME_STOP_RET) {
      sellAll();
      continue;
    }
    // Max hold: never hold forever.
    if (slot - meta.entrySlot > MAX_HOLD_SLOTS) {
      sellAll();
      continue;
    }
    // Profit-gated pyramiding: only add to a core position really up
    // (>= +15%) and holding >= 88% of its peak, rq >= 15 SOL. Never add
    // to a loser.
    if (
      ret >= PYR_MIN_RET &&
      price >= PYR_PEAK_FRAC * meta.peakPrice &&
      rq >= PYR_MIN_RQ &&
      slot - meta.lastPyr >= PYR_GAP
    ) {
      const cap = state.maxBuyLamports(mint);
      let size = BigInt(Math.floor(PYR_SIZE_SOL * 1e9 * cppi));
      const capSize = (cap * 95n) / 100n;
      if (size > capSize) size = capSize;
      if (size >= MIN_BUY && size <= freeCash - TX_FEE) {
        orders.push({
          side: 'buy',
          mint,
          quote_lamports: size,
          max_slippage_bps: slipFor(meta.conf),
        });
        meta.lastPyr = slot;
        freeCash -= size + TX_FEE;
      }
    }
  }

  // ---- entries ----
  let npos = state.committedPositionCount();
  const cands: Array<{ conf: number; mint: string; rq: number }> = [];
  for (const [mint, pair] of agg) {
    const c = coins.get(mint)!;
    if (state.positions.has(mint)) continue;
    if (enteredOnce.has(mint)) continue;
    const until = exitedUntil.get(mint);
    if (until !== undefined && until > slot) continue;
    if (c.complete) continue;
    const rq = Number(c.rq) / 1e9;
    if (rq < RQ_LO || rq > RQ_HI) continue;
    const buySol = Number(pair[0]) / 1e9;
    const sellSol = Number(pair[1]) / 1e9;
    if (!(buySol > sellSol && c.gs >= GS_MIN)) continue;
    if (shieldBlocked(c)) continue;
    if (c.net300 < NET300_MIN) continue;
    if (c.created !== null && slot - c.created > AGE_MAX) continue;
    const conf = confidence(c, slot);
    if (conf < CONF_CUT) continue;
    cands.push({ conf, mint, rq });
  }
  // Highest confidence first; mint breaks ties deterministically.
  cands.sort(
    (a, b) =>
      b.conf - a.conf ||
      (a.mint < b.mint ? 1 : a.mint > b.mint ? -1 : 0) ||
      b.rq - a.rq,
  );
  for (const cand of cands) {
    if (npos >= MAX_POS) break;
    if (orders.length >= 14) break;
    const cap = state.maxBuyLamports(cand.mint);
    let size = BigInt(Math.floor(BASE_SIZE_SOL * 1e9 * (0.5 + cand.conf) * cppi));
    const capSize = (cap * 95n) / 100n;
    if (size > capSize) size = capSize;
    if (size < MIN_BUY) continue;
    if (size > freeCash - TX_FEE) {
      size = freeCash - TX_FEE;
      if (size < MIN_BUY) continue;
    }
    orders.push({
      side: 'buy',
      mint: cand.mint,
      quote_lamports: size,
      max_slippage_bps: slipFor(cand.conf),
    });
    enteredOnce.add(cand.mint);
    entryConf.set(cand.mint, cand.conf);
    freeCash -= size + TX_FEE;
    npos++;
  }

  // ---- compliance pacing floor: tiny scout, auto-stops at 26 coins ----
  if (tradedMints.size < SCOUT_MIN_COINS && createdCount >= SCOUT_CREATED_MIN) {
    for (const [mint, pair] of agg) {
      if (tradedMints.size >= SCOUT_MIN_COINS) break;
      if (npos >= MAX_POS) break;
      if (orders.length >= 15) break;
      const c = coins.get(mint)!;
      if (state.positions.has(mint)) continue;
      if (enteredOnce.has(mint)) continue;
      const until = exitedUntil.get(mint);
      if (until !== undefined && until > slot) continue;
      if (c.complete) continue;
      const rq = Number(c.rq) / 1e9;
      if (rq < SCOUT_RQ_LO || rq > SCOUT_RQ_HI) continue;
      const buySol = Number(pair[0]) / 1e9;
      const sellSol = Number(pair[1]) / 1e9;
      if (!(buySol > sellSol)) continue;
      if (shieldBlocked(c)) continue;
      const cap = state.maxBuyLamports(mint);
      let size = SCOUT_SIZE;
      const capSize = (cap * 95n) / 100n;
      if (size > capSize) size = capSize;
      if (size < MIN_BUY) continue;
      if (size > freeCash - TX_FEE) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: size,
        max_slippage_bps: 50,
      });
      enteredOnce.add(mint);
      entryConf.set(mint, 0.5);
      // Mark it as a scout so its exit is a single all-at-once sell.
      const p0 = priceOf(c);
      posMeta.set(mint, {
        entrySlot: slot,
        peakRet: -1e9,
        peakPrice: p0,
        entryPrice: p0,
        stage: 0,
        harvest: 0,
        lastPyr: -1e9,
        conf: 0.5,
        scout: true,
      });
      freeCash -= size + TX_FEE;
      npos++;
    }
  }

  return orders;
}

await runBot({ onBatch });
