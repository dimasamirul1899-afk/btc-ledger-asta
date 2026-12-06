// BTC Ledger bot: slow-trend alt/BTC rotation.
//
// Idea (backtested on the practice window, Dec 1-4 2026): alt/BTC ratios drift
// slowly while 15-minute candles mostly whipsaw (the naive one-candle momentum
// baseline scores 0.621, paying 0.232 BTC in fees over 440 trades). So this bot
// trades rarely: it enters only on a confirmed slow uptrend, sizes 50% of total
// holdings per asset, and exits on trend breakdown or a 2.5% trailing stop.
// Backtest (exact replay of the practice window): score 1.0488, final 1.0712 BTC,
// worst drawdown 2.10%, 8 trades, 0.012 BTC fees. Hold scores exactly 1.0000.
//
// The bot keeps its own ledger that mirrors the replay's rules exactly (fills at
// the next candle's open, 0.3% fee, integer pBTC arithmetic), so its sizing and
// affordability checks match what the replay will do. Indicators use floats only
// for EMA ratios; every amount is a BigInt, so runs are deterministic.
//
// Protocol (agent-fun/btc-ledger/v1): one JSON candle per stdin line, one JSON
// decision per line on stdout, nothing else. Read until EOF, then exit.

const STEP_MS = 15 * 60_000;
const PBTC = 10n ** 12n;
const TOTAL_STEPS = 288; // the window, per RULES.txt
const END_BLOCK = 12; // no new entries in the last 12 steps
const NF = 8; // fast EMA length (candles)
const NS = 32; // slow EMA length (candles)
const KRET = 24; // return lookback (candles) for the entry filter
const ENTRY_RET = 0.015; // 24-candle return must beat this to enter
const GAP_MIN = 0.003; // fast EMA must clear slow EMA by this fraction
const BUY_PCT = 50; // percent of total holdings per entry
const TRAIL = 0.025; // trailing stop below the peak close since entry
const COOL = 24; // candles to wait after an exit before re-entering

const HOLD = { action: 'hold' } as const;

const value = (qty: bigint, price: bigint): bigint => (qty * price) / PBTC;
const afterFee = (x: bigint): bigint => (x * 9970n) / 10000n;

/** The bot's own ledger, mirroring the replay: balance, positions, pending orders. */
let balance = PBTC;
const pos = new Map<string, bigint>();
const latestClose = new Map<string, bigint>();
interface Pending {
  asset: string;
  side: 'buy' | 'sell';
  amt: bigint; // buy: spend in pBTC; sell: quantity in 1e-12 units
  t: number;
}
const pending: Pending[] = [];

function totalHoldings(): bigint {
  let e = balance;
  for (const [a, q] of pos) {
    const c = latestClose.get(a);
    if (q > 0n && c !== undefined) e += value(q, c);
  }
  return e;
}

/**
 * Resolve this asset's pending order against the candle that just arrived.
 * A fill happens only at the very next step (t == decided + 15 min); a later
 * candle means the order was rejected (no_candle). Fills use this candle's open.
 */
function resolvePending(asset: string, t: number, open: bigint): void {
  for (let i = pending.length - 1; i >= 0; i--) {
    const p = pending[i];
    if (p.asset !== asset) continue;
    pending.splice(i, 1);
    if (t !== p.t + STEP_MS) continue; // rejected: no candle at the next step
    if (p.side === 'buy') {
      const qty = (afterFee(p.amt) * PBTC) / open;
      if (qty > 0n) {
        balance -= p.amt;
        pos.set(asset, (pos.get(asset) ?? 0n) + qty);
      }
    } else {
      const gross = value(p.amt, open);
      balance += afterFee(gross);
      pos.set(asset, (pos.get(asset) ?? 0n) - p.amt);
    }
  }
}

/** Every stdin line, split on "\n" alone; a last line with no newline is yielded too. */
async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

/**
 * Record a sell-100% order the way the replay will size it: want = total
 * holdings, qty = want in units at the latest close (or the whole position when
 * that is as much or more), less sells of this asset already waiting to fill.
 * Returns false when there is nothing to sell.
 */
function recordSell(asset: string, t: number): boolean {
  const c = latestClose.get(asset);
  if (c === undefined) return false;
  const heldQty = pos.get(asset) ?? 0n;
  if (heldQty <= 0n) return false;
  let qty = (totalHoldings() * PBTC) / c;
  if (qty >= heldQty) qty = heldQty;
  for (const p of pending) if (p.asset === asset && p.side === 'sell') qty -= p.amt;
  if (qty <= 0n) return false;
  pending.push({ asset, side: 'sell', amt: qty, t });
  return true;
}

/** Per-asset trend state. Closes are stored as floats (pBTC); values are < 2^53, exact. */
interface AssetState {
  closes: number[];
  emaF: number | null;
  emaS: number | null;
  prevEmaF: number | null;
  peakClose: number;
  lastExit: number; // step index of the last exit, for the re-entry cooldown
}
const assets = new Map<string, AssetState>();
function assetState(a: string): AssetState {
  let s = assets.get(a);
  if (s === undefined) {
    s = { closes: [], emaF: null, emaS: null, prevEmaF: null, peakClose: 0, lastExit: -1e9 };
    assets.set(a, s);
  }
  return s;
}
const emaUpdate = (prev: number | null, x: number, n: number): number => {
  const k = 2 / (n + 1);
  return prev === null ? x : prev + (x - prev) * k;
};

let curStepT = -1;
let stepIdx = -1;

function decide(line: string): object {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  const o = BigInt(open);
  const k = BigInt(close);
  if (t !== curStepT) {
    curStepT = t as number;
    stepIdx++;
  }
  // This asset's pending order fills (or is rejected) against this candle's open.
  resolvePending(asset, t as number, o);
  latestClose.set(asset, k);

  const s = assetState(asset);
  const closeNum = Number(k);
  s.closes.push(closeNum);
  s.emaF = emaUpdate(s.emaF, closeNum, NF);
  s.emaS = emaUpdate(s.emaS, closeNum, NS);
  const held = (pos.get(asset) ?? 0n) > 0n;
  s.peakClose = held ? Math.max(s.peakClose, closeNum) : closeNum;
  if (s.closes.length < NS + 2) return HOLD;

  const ef = s.emaF as number;
  const es = s.emaS as number;
  // In the last steps: no new entries; only a trend-break exit.
  if (stepIdx >= TOTAL_STEPS - END_BLOCK) {
    return held && ef < es && recordSell(asset, t as number) ? { action: 'sell', pct: 100 } : HOLD;
  }
  const rising = s.prevEmaF === null ? false : ef > (s.prevEmaF as number);
  s.prevEmaF = ef;

  if (held) {
    if (ef < es || closeNum < s.peakClose * (1 - TRAIL)) {
      if (recordSell(asset, t as number)) {
        s.lastExit = stepIdx;
        return { action: 'sell', pct: 100 };
      }
    }
    return HOLD;
  }
  // Flat: enter only on a confirmed slow uptrend, after the cooldown.
  if (stepIdx - s.lastExit < COOL) return HOLD;
  const retK = s.closes[s.closes.length - 1] / s.closes[s.closes.length - 1 - KRET] - 1;
  if (ef > es && rising && retK > ENTRY_RET && ef / es - 1 > GAP_MIN) {
    const e = totalHoldings();
    const spend = (e * BigInt(BUY_PCT)) / 100n;
    let reserved = 0n;
    for (const p of pending) if (p.side === 'buy') reserved += p.amt;
    // Only send a buy the replay can actually fill.
    if (spend <= balance - reserved) {
      pending.push({ asset, side: 'buy', amt: spend, t: t as number });
      return { action: 'buy', pct: BUY_PCT };
    }
  }
  return HOLD;
}

for await (const line of stdinLines()) {
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
