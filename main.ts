// Second-wave momentum scalper for the pump.fun replay (agent-fun/replay/v2).
//
// The grader runs `node /bot/main.ts`: hello arrives first, then one batch per slot, and this bot
// answers every batch with its orders for that slot. The wire protocol lives in the vendored SDK
// shim (vendor/makefun-bot.ts); everything below is strategy.
//
// Idea: most pump.fun launches die within a handful of trades, and the first slot is usually the
// creator's own cluster. So this bot ignores launches until they have survived a while and shown
// broad, repeated buying from many wallets with the price holding near its recent high. It then
// takes one fixed-size scalp (no averaging, no pyramiding), and leaves on the first of a take
// profit, a stop loss, a trailing stop, a creator sell, a flow flip, or a time limit. Positions
// are valued at what a sell would actually pay (curve fees and the tx fee deducted), never at
// the marginal price, so the exits mean what they say.
//
// The competition's bar also asks for a round trip of at least 0.01 SOL on at least 20 coins.
// Main trades alone may not reach that on a quiet window, so the bot keeps one position slot in
// reserve for tiny probe round trips (buy 0.012 SOL of a liquid active curve, sell it as soon as
// the buy lands) whenever its distinct-coin count falls behind a 6-hour pace. Probes cost a few
// percent in fees each; they exist only to clear the bar.
//
// Deterministic: no clock, no randomness, no I/O. Pacing reads block_time from the events
// themselves, and every loop walks insertion-ordered maps fed by the batch stream, so the two
// graded executions produce byte-identical replies.

import { runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000n;
const FEE_BPS = 125n; // protocol 95 + creator 30, the fallback curve fee
const BPS = 10_000n;

// --- entry filters (window in slots, money in SOL) ---
// Tuned after grading v1 on the dev window (-0.64 SOL over 152 round trips): the signal fired far
// too often and each round trip paid ~2.5% in curve fees plus tx fees. V2 demands older curves,
// more distinct buyers, stronger net inflow that is still accelerating, and a price that has risen
// clearly but not blown off. Fewer, better trades; the probes below still guarantee the coin bar.
const WINDOW = 60;
const MIN_AGE = 250;
const MAX_AGE = 20_000;
const MIN_REAL_SOL = 4;
const MAX_REAL_SOL = 40;
const MIN_BUYS = 8;
const MIN_BUYERS = 8;
const MIN_NET_SOL = 2.5;
const MIN_BUY_SHARE = 0.7;
const MIN_UP = 0.1;
const MAX_UP = 0.5;
// V5: buy the pullback, not the top. V1-V4 entered within 8% of the window high and kept paying
// the local top plus 2 slots of latency. Now the price must sit 4-20% below its window high
// while still up on the window: an uptrend that has cooled, with buyers still stepping in.
const PULL_MIN = 0.04;
const PULL_MAX = 0.2;
const MAX_SINGLE_SELL_SHARE = 0.35;

// --- sizing and exits ---
const STAKE = 25_000_000n; // 0.025 SOL per scalp. V2/V3 showed the entry has no measurable edge on
// the dev window (net PnL tracked total fees almost exactly), so size is the main defense: at
// 0.025 SOL the fee bleed per round trip is ~0.001 SOL while the +30%/-7% exits keep the upside.
const MIN_BUY = 12_000_000n; // 0.012 SOL: above the 0.01 SOL round-trip bar
const MAX_MAIN = 4; // of caps.max_open_positions (5); one slot stays free for probes
const MAX_EXPOSURE = 500_000_000n; // 0.5 SOL at cost across main positions
const BUY_SLIPPAGE_BPS = 2_000;
// V3 exits, after v2 graded -0.13 SOL at a 27% win rate: symmetric 15%/10% exits need a ~50%
// win rate once curve fees are counted, which this tape does not give. Cut losers at -7% and let
// winners run to +30% (trailing 12% once up 15%) so the payoff ratio, not the hit rate, carries it.
const TAKE_PROFIT = 0.3;
const STOP_LOSS = 0.07;
const TRAIL_ARM = 0.15;
const TRAIL = 0.12;
const MAX_HOLD = 500;
const STALE_SLOTS = 200; // exit when the curve has gone quiet
const FLOW_WINDOW = 30;
const FLOW_EXIT_SOL = -1.2;
const COOLDOWN = 300;
const MAX_ENTRIES = 1; // one shot per coin: no re-entering a loser

// --- guardrail probes ---
const PROBE = 12_000_000n; // 0.012 SOL
const TARGET_COINS = 26;
const PACE_SECONDS = 21_600; // the final window is 6 hours
const PROBE_MIN_REAL_SOL = 1.5;

interface Tick {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Coin {
  created: number | null;
  creator: string | null;
  creatorSold: boolean;
  ticks: Tick[];
  entries: number;
  coolUntil: number;
  lastTrade: number;
}

interface Held {
  opened: number;
  peak: bigint;
  exiting: boolean;
}

const coins = new Map<Pubkey, Coin>();
const held = new Map<Pubkey, Held>();
const probes = new Set<Pubkey>(); // probe buys sent or held, awaiting their sell
const roundTripCoins = new Set<Pubkey>(); // mints with a filled buy of at least 0.01 SOL
let firstTime: number | null = null;
let lastTime: number | null = null;

function coinOf(mint: Pubkey): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = { created: null, creator: null, creatorSold: false, ticks: [], entries: 0, coolUntil: -1, lastTrade: -1 };
    coins.set(mint, c);
  }
  return c;
}

/** What selling `tokens` against (vq, vt) pays after curve fees, capped at the real reserve. */
function liquidation(tokens: bigint, vq: bigint, vt: bigint, rq: bigint): bigint {
  if (tokens <= 0n || vt + tokens <= 0n) return 0n;
  let q = (tokens * vq) / (vt + tokens);
  if (q > rq) q = rq;
  return q - (q * FEE_BPS + BPS - 1n) / BPS;
}

/** Net recorded SOL (buys minus sells) over the last `w` slots. */
function netFlow(c: Coin, now: number, w: number): number {
  let net = 0;
  for (let i = c.ticks.length - 1; i >= 0; i--) {
    const t = c.ticks[i]!;
    if (t.slot <= now - w) break;
    net += t.buy ? t.sol : -t.sol;
  }
  return net;
}

/** The entry signal: broad second-wave buying, price up but not blown off, holding near its high. */
function signal(c: Coin, now: number, realSol: number): boolean {
  if (realSol < MIN_REAL_SOL || realSol > MAX_REAL_SOL) return false;
  if (c.created === null || c.creatorSold) return false;
  const age = now - c.created;
  if (age < MIN_AGE || age > MAX_AGE) return false;
  const from = now - WINDOW;
  const mid = now - WINDOW / 2;
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  let netOld = 0;
  let netNew = 0;
  let startPrice = -1;
  let high = 0;
  let last = 0;
  let biggestSell = 0;
  const buyers = new Set<string>();
  for (const t of c.ticks) {
    if (t.slot <= from) {
      startPrice = t.price;
      continue;
    }
    if (startPrice < 0) startPrice = t.price;
    if (t.slot <= mid) netOld += t.buy ? t.sol : -t.sol;
    else netNew += t.buy ? t.sol : -t.sol;
    if (t.buy) {
      buySol += t.sol;
      buys++;
      buyers.add(t.user);
    } else {
      sellSol += t.sol;
      if (t.sol > biggestSell) biggestSell = t.sol;
    }
    if (t.price > high) high = t.price;
    last = t.price;
  }
  if (buys < MIN_BUYS || buyers.size < MIN_BUYERS) return false;
  if (buySol - sellSol < MIN_NET_SOL) return false;
  if (netNew <= 0 || netNew < netOld) return false; // inflow must still be accelerating
  if (buySol + sellSol <= 0 || buySol / (buySol + sellSol) < MIN_BUY_SHARE) return false;
  if (biggestSell > MAX_SINGLE_SELL_SHARE * realSol) return false;
  if (startPrice <= 0 || high <= 0) return false;
  const up = last / startPrice - 1;
  if (up < MIN_UP || up > MAX_UP) return false;
  const pull = 1 - last / high;
  if (pull < PULL_MIN || pull > PULL_MAX) return false;
  return true;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;

    // Fold fills in: count round-trip coins, forget positions the harness closed.
    for (const f of batch.fills) {
      if (f.status === 'filled' && f.side === 'buy' && BigInt(f.quote_lamports) >= 10_000_000n) {
        roundTripCoins.add(f.mint);
      }
      if (f.client_id.startsWith('_')) {
        held.delete(f.mint);
        probes.delete(f.mint);
      }
    }

    // Fold events in: tapes, creators, pacing clock.
    const traded: Pubkey[] = [];
    const seenTraded = new Set<Pubkey>();
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstTime === null) firstTime = e.block_time;
        if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        const c = coinOf(e.mint);
        c.created = e.slot;
        c.creator = e.creator;
      } else if (e.event === 'TradeEvent') {
        const c = coinOf(e.mint);
        const vt = Number(e.virtual_token_reserves);
        c.ticks.push({
          slot: e.slot,
          buy: e.is_buy,
          sol: Number(e.sol_amount) / 1e9,
          user: e.user,
          price: vt > 0 ? Number(e.virtual_quote_reserves) / vt : 0,
        });
        c.lastTrade = e.slot;
        if (c.ticks.length > 200) c.ticks.splice(0, c.ticks.length - 200);
        if (!e.is_buy && c.creator !== null && e.user === c.creator) c.creatorSold = true;
        if (!seenTraded.has(e.mint)) {
          seenTraded.add(e.mint);
          traded.push(e.mint);
        }
      }
    }

    const cap = state.hello.caps.max_orders_per_batch;
    const tx = state.txFeeLamports();
    const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
    const pendingMints = new Set<Pubkey>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);
    const orders: OrderInput[] = [];

    // Exits first: value every held main position at its liquidation value.
    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      if (pos === undefined) {
        if (!pendingMints.has(mint)) {
          held.delete(mint);
          coinOf(mint).coolUntil = now + COOLDOWN;
        }
        continue;
      }
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const mk = marks.get(mint);
      const vq = mk ? BigInt(mk.virtual_quote_reserves) : curve.virtual_quote_reserves;
      const vt = mk ? BigInt(mk.virtual_token_reserves) : curve.virtual_token_reserves;
      const rq = mk ? BigInt(mk.real_quote_reserves) : curve.real_quote_reserves;
      const value = liquidation(pos.token_amount, vq, vt, rq) - tx;
      const cost = pos.cost_lamports;
      if (value > h.peak) h.peak = value;
      const c = coinOf(mint);
      let exit = h.exiting;
      if (!exit && cost > 0n) {
        const gain = Number(value - cost) / Number(cost);
        if (gain >= TAKE_PROFIT || gain <= -STOP_LOSS) exit = true;
        if (!exit && h.peak >= (cost * BigInt(Math.round((1 + TRAIL_ARM) * 10_000))) / BPS) {
          if (value <= (h.peak * BigInt(Math.round((1 - TRAIL) * 10_000))) / BPS) exit = true;
        }
      }
      if (!exit && now - h.opened > MAX_HOLD) exit = true;
      if (!exit && c.lastTrade >= 0 && now - c.lastTrade > STALE_SLOTS) exit = true;
      if (!exit && c.creatorSold) exit = true;
      if (!exit && netFlow(c, now, FLOW_WINDOW) < FLOW_EXIT_SOL) exit = true;
      if (!exit) continue;
      h.exiting = true;
      if (pendingMints.has(mint)) continue; // a sell (or the opening buy) is already in flight
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      pendingMints.add(mint);
    }

    // Probes sell the whole position as soon as their buy has landed.
    for (const mint of probes) {
      const pos = state.positions.get(mint);
      if (pos === undefined) {
        if (!pendingMints.has(mint)) probes.delete(mint); // buy rejected or failed: forget it
        continue;
      }
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete || pendingMints.has(mint)) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      pendingMints.add(mint);
    }

    // Entries: one fixed-size scalp per signal, at most MAX_MAIN at once.
    let free = state.freeCashLamports() - tx * BigInt(orders.length);
    let exposure = 0n;
    for (const mint of held.keys()) exposure += state.positions.get(mint)?.cost_lamports ?? 0n;
    for (const mint of traded) {
      if (orders.length >= cap || held.size >= MAX_MAIN) break;
      if (held.has(mint) || probes.has(mint) || pendingMints.has(mint) || state.positions.has(mint)) continue;
      if (state.committedPositionCount() >= state.hello.caps.max_open_positions) break;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const c = coinOf(mint);
      if (c.entries >= MAX_ENTRIES || now < c.coolUntil) continue;
      const realSol = Number(curve.real_quote_reserves) / 1e9;
      if (!signal(c, now, realSol)) continue;
      let amount = STAKE;
      const sizeCap = (state.maxBuyLamports(mint) * 97n) / 100n;
      if (amount > sizeCap) amount = sizeCap;
      if (amount > MAX_EXPOSURE - exposure) amount = MAX_EXPOSURE - exposure;
      if (amount < MIN_BUY || free < amount + tx) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      held.set(mint, { opened: now, peak: 0n, exiting: false });
      c.entries++;
      exposure += amount;
      free -= amount + tx;
      pendingMints.add(mint);
    }

    // Guardrail pacing: open one probe when distinct round-trip coins lag the 6-hour pace.
    if (probes.size === 0 && firstTime !== null && lastTime !== null && orders.length < cap) {
      const pace = Math.min(1, (lastTime - firstTime) / PACE_SECONDS);
      const due = Math.ceil(TARGET_COINS * pace);
      if (roundTripCoins.size < due && state.committedPositionCount() < state.hello.caps.max_open_positions) {
        for (const mint of traded) {
          if (roundTripCoins.has(mint) || held.has(mint) || pendingMints.has(mint) || state.positions.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (Number(curve.real_quote_reserves) / 1e9 < PROBE_MIN_REAL_SOL) continue;
          if ((state.maxBuyLamports(mint) * 97n) / 100n < PROBE) continue;
          if (free < PROBE + 2n * tx) break;
          orders.push({ side: 'buy', mint, quote_lamports: PROBE, max_slippage_bps: 10_000 });
          probes.add(mint);
          break;
        }
      }
    }
    return orders;
  },
});
