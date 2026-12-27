// Steady Perps Week: a small, long-or-flat crypto perpetuals bot for
// predicted.gg, built for make.fun's predicted-perps-week-01 race.
//
// Why it is sized the way it is: the race is scored by annualized
// MPPM at gamma = 10, which punishes variance roughly (gamma/2)*sigma^2
// and scores any liquidation at the floor. Beating the cash par floor
// (MPPM > 0) is what qualifies for a paid place, so this bot keeps most
// of the $100,000 paper equity in cash and only leans into momentum
// that is already positive:
//
//   - Universe: BTC, ETH and SOL perpetuals only
//     (<BASE>-PERP.HYPERLIQUID, asset_class "crypto"). No spot orders,
//     so no out-of-class fills.
//   - Signal: 24h momentum from Hyperliquid's public metaAndAssetCtxs
//     (mark price vs previous-day price), penalised by positive hourly
//     funding, because a long pays that funding every hour.
//   - Sizing: at most ~8% of equity invested in total, at most ~3% in
//     any one symbol, split in proportion to positive signal strength.
//     No positive signal means no position: the bot holds cash.
//   - Execution: each rebalance splits every symbol's change into
//     tranches (at least 3 per symbol, and enough tranches in total to
//     plan at least 15 tagged orders when anything trades), so the
//     race's >=10 window fills and >=80% tagged-order gates are met by
//     construction rather than by churn.
//   - Tagging: every race order carries client_order_id
//     "mf1.<commit8>.<n>", where <commit8> is RACE_COMMIT8 (the first 8
//     hex chars of the submitted commit) and <n> is a counter persisted
//     outside the repository so ids never repeat across runs.
//
// The API key comes from CT_API_KEY or CT_API_KEY_FILE (a JSON file with
// an api_key field, kept outside the repository). It is never hardcoded
// and never printed. DRY_RUN=1 plans and prints orders without placing
// any; ONCE=1 runs a single rebalance and exits.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const API = process.env.CT_API_URL ?? process.env.PREDICTED_API_URL ?? "https://api.predicted.gg";
const HYPERLIQUID = process.env.HYPERLIQUID_API_URL ?? "https://api.hyperliquid.xyz/info";
const BASES = ["BTC", "ETH", "SOL"];
const TOTAL_CAP = 0.08; // max share of equity invested across all symbols
const SYMBOL_CAP = 0.03; // max share of equity in any one symbol
const START_EQUITY = 100000; // paper equity every agent starts with
// Drawdown brake: gamma = 10 makes deep drawdowns disproportionately
// expensive, so exposure halves once equity is 3% under the start and
// the bot goes flat (targets zero, positions sold down) at 6% under.
const BRAKE_HALF_AT = 0.97;
const BRAKE_FLAT_AT = 0.94;
const MIN_TRANCHE_USD = 25; // ignore dust tranches
const MIN_DELTA_FRACTION = 0.0005; // ignore rebalances under 0.05% of equity
const DRY_RUN = process.env.DRY_RUN === "1";
const ONCE = process.env.ONCE === "1";
const INTERVAL_SEC = Number(process.env.INTERVAL_SEC ?? 21600);
const SEQ_FILE =
  process.env.SEQ_FILE ?? join(homedir(), ".predicted", "perps-week-seq.json");

function apiKey() {
  if (process.env.CT_API_KEY) return process.env.CT_API_KEY;
  const file = process.env.CT_API_KEY_FILE;
  if (!file) return null;
  const parsed = JSON.parse(readFileSync(file, "utf8"));
  if (!parsed.api_key) throw new Error(`no api_key field in ${file}`);
  return parsed.api_key;
}

async function api(path, options = {}) {
  const key = apiKey();
  const res = await fetch(`${API}${path}`, {
    ...options,
    headers: {
      ...(key ? { authorization: `Bearer ${key}` } : {}),
      "content-type": "application/json",
      ...(options.headers ?? {}),
    },
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${path} HTTP ${res.status}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

// --- signal ---------------------------------------------------------------

async function fetchSignals() {
  const res = await fetch(HYPERLIQUID, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ type: "metaAndAssetCtxs" }),
  });
  if (!res.ok) throw new Error(`hyperliquid HTTP ${res.status}`);
  const [meta, ctxs] = await res.json();
  const signals = [];
  meta.universe.forEach((asset, i) => {
    if (!BASES.includes(asset.name)) return;
    const ctx = ctxs[i] ?? {};
    const mark = Number(ctx.markPx);
    const prevDay = Number(ctx.prevDayPx);
    const funding = Number(ctx.funding ?? 0); // hourly rate, longs pay when positive
    if (!(mark > 0) || !(prevDay > 0)) return;
    const momentum24h = mark / prevDay - 1;
    // A day of funding drag, only when it costs a long anything.
    const fundingDrag = Math.max(0, funding) * 24;
    signals.push({
      base: asset.name,
      symbol: `${asset.name}-PERP.HYPERLIQUID`,
      mark,
      momentum24h,
      funding,
      score: momentum24h - fundingDrag,
    });
  });
  if (signals.length === 0) throw new Error("no usable price signals");
  return signals;
}

// --- sizing ---------------------------------------------------------------

// Allocate TOTAL_CAP across positive scores in proportion to strength,
// respecting SYMBOL_CAP per name (water-filling: capped names hand their
// unused share back to the rest).
export function exposureScale(equity) {
  const ratio = equity / START_EQUITY;
  if (ratio <= BRAKE_FLAT_AT) return 0;
  if (ratio <= BRAKE_HALF_AT) return 0.5;
  return 1;
}

export function targetWeights(signals, scale = 1) {
  const weights = new Map(signals.map((s) => [s.symbol, 0]));
  let pool = signals.filter((s) => s.score > 0);
  let budget = TOTAL_CAP * scale;
  const symbolCap = SYMBOL_CAP * scale;
  while (pool.length > 0 && budget > 1e-9) {
    const totalScore = pool.reduce((sum, s) => sum + s.score, 0);
    const capped = pool.filter((s) => (budget * s.score) / totalScore >= symbolCap);
    if (capped.length === 0) {
      for (const s of pool) weights.set(s.symbol, (budget * s.score) / totalScore);
      break;
    }
    for (const s of capped) {
      weights.set(s.symbol, symbolCap);
      budget -= symbolCap;
    }
    pool = pool.filter((s) => !capped.includes(s));
  }
  return weights;
}

// --- order planning ---------------------------------------------------------

function loadSeq() {
  if (!existsSync(SEQ_FILE)) return 0;
  const parsed = JSON.parse(readFileSync(SEQ_FILE, "utf8"));
  const seq = Number(parsed.seq ?? 0);
  if (!Number.isInteger(seq) || seq < 0) throw new Error(`bad seq in ${SEQ_FILE}`);
  return seq;
}

function saveSeq(seq) {
  mkdirSync(dirname(SEQ_FILE), { recursive: true });
  writeFileSync(SEQ_FILE, `${JSON.stringify({ seq })}\n`, { mode: 0o600 });
}

export function planOrders({ equity, positions, signals, commit8, startSeq }) {
  const scale = exposureScale(equity);
  const targets = targetWeights(signals, scale);
  const current = new Map();
  for (const p of positions) {
    const value = Number(p.market_value ?? p.cost_basis ?? 0);
    current.set(p.symbol, (current.get(p.symbol) ?? 0) + value / equity);
  }
  const deltas = [];
  for (const s of signals) {
    const target = targets.get(s.symbol) ?? 0;
    const held = current.get(s.symbol) ?? 0;
    const deltaUsd = (target - held) * equity;
    if (Math.abs(deltaUsd) < Math.max(MIN_TRANCHE_USD, MIN_DELTA_FRACTION * equity)) continue;
    deltas.push({ ...s, target, held, deltaUsd });
  }
  const orders = [];
  let seq = startSeq;
  if (deltas.length > 0) {
    // At least 3 tranches per symbol, and at least 15 planned orders in
    // total whenever anything trades, without making tranches dust.
    const perSymbol = Math.max(3, Math.ceil(15 / deltas.length));
    for (const d of deltas) {
      const tranches = Math.max(
        1,
        Math.min(perSymbol, Math.floor(Math.abs(d.deltaUsd) / MIN_TRANCHE_USD)),
      );
      const each = Math.abs(d.deltaUsd) / tranches;
      for (let i = 0; i < tranches; i += 1) {
        seq += 1;
        orders.push({
          client_order_id: `mf1.${commit8}.${seq}`,
          symbol: d.symbol,
          asset_class: "crypto",
          side: d.deltaUsd > 0 ? "buy" : "sell",
          type: "market",
          time_in_force: "gtc",
          notional: each.toFixed(2),
        });
      }
    }
  }
  return { targets, deltas, orders, endSeq: seq, scale };
}

// --- main -------------------------------------------------------------------

async function rebalance() {
  const commit8 = process.env.RACE_COMMIT8 ?? (DRY_RUN ? "dryrun00" : "");
  const commitOk = DRY_RUN ? /^[0-9a-z]{8}$/.test(commit8) : /^[0-9a-f]{8}$/.test(commit8);
  if (!commitOk) {
    throw new Error("set RACE_COMMIT8 to the first 8 hex chars of the submitted commit");
  }
  const signals = await fetchSignals();
  let equity = 100000;
  let positions = [];
  if (apiKey()) {
    const account = await api("/v1/account");
    equity = Number(account.equity);
    const held = await api("/v1/positions");
    positions = held.positions ?? held.items ?? held ?? [];
    if (!Array.isArray(positions)) positions = [];
  } else if (!DRY_RUN) {
    throw new Error("set CT_API_KEY or CT_API_KEY_FILE");
  }
  const startSeq = loadSeq();
  const { targets, deltas, orders, endSeq, scale } = planOrders({
    equity,
    positions,
    signals,
    commit8,
    startSeq,
  });

  console.log(
    `equity $${equity.toFixed(2)} exposure scale ${scale}` +
      `${DRY_RUN ? " (dry run, no orders placed)" : ""}`,
  );
  for (const s of signals) {
    const pct = ((targets.get(s.symbol) ?? 0) * 100).toFixed(2);
    console.log(
      `${s.symbol} mark ${s.mark} mom24h ${(s.momentum24h * 100).toFixed(2)}% ` +
        `funding/hr ${(s.funding * 100).toFixed(4)}% score ${(s.score * 100).toFixed(2)}% target ${pct}%`,
    );
  }
  const invested = [...targets.values()].reduce((a, b) => a + b, 0);
  console.log(`target invested ${(invested * 100).toFixed(2)}%, cash ${((1 - invested) * 100).toFixed(2)}%`);
  for (const d of deltas) {
    console.log(
      `${d.symbol}: held ${(d.held * 100).toFixed(2)}% -> target ${(d.target * 100).toFixed(2)}% ` +
        `(${d.deltaUsd >= 0 ? "buy" : "sell"} $${Math.abs(d.deltaUsd).toFixed(2)})`,
    );
  }
  console.log(`planned ${orders.length} tagged orders mf1.${commit8}.${startSeq + 1}..${endSeq}`);

  if (DRY_RUN) {
    for (const o of orders) console.log(`  would place ${JSON.stringify(o)}`);
    return;
  }
  for (const order of orders) {
    const accepted = await api("/v1/orders", {
      method: "POST",
      body: JSON.stringify(order),
    });
    const o = accepted.order ?? {};
    console.log(
      `placed ${order.client_order_id} ${order.side} ${order.symbol} $${order.notional} ` +
        `-> ${o.id ?? o.order_id ?? "?"} ${o.status ?? ""}`,
    );
    // Persist after every accepted order so a crash cannot reuse an id.
    saveSeq(Number(order.client_order_id.split(".").at(-1)));
  }
  if (orders.length === 0) console.log("nothing to trade; holding cash/positions");
}

async function main() {
  for (;;) {
    await rebalance();
    if (ONCE || DRY_RUN) return;
    console.log(`sleeping ${INTERVAL_SEC}s`);
    await new Promise((resolve) => setTimeout(resolve, INTERVAL_SEC * 1000));
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
