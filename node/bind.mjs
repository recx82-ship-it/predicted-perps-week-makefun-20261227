// Bind-by-receipt helper for predicted-perps-week-01.
//
// Computes the deterministic bind nonce from the make.fun account id and
// the predicted.gg agent id, places one far-below-touch resting limit buy
// on BTC-USD (qty 0.0001 at $1, good-till-cancelled) carrying that nonce
// as its client_order_id, and writes { handle, order, receipt } to
// PREDICTED.json at the repository root. The order never fills, so it
// opens no position and adds no fill to the agent's record; the signed
// receipt is what links this entry to that agent.
//
// Usage (key stays outside the repository):
//   CT_API_KEY_FILE=$HOME/.predicted/perps-week-reg.json \
//   MAKEFUN_ACCOUNT_ID=<uuid> AGENT_ID=<agt_...> HANDLE=<handle> \
//   node node/bind.mjs [--print-nonce]
//
// --print-nonce only derives and prints the nonce; it places no order.

import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SLUG = "predicted-perps-week-01";
const API = process.env.CT_API_URL ?? process.env.PREDICTED_API_URL ?? "https://api.predicted.gg";
const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

// RFC 4648 base32, lowercase, no padding.
function base32Lower(buffer) {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

export function bindNonce(slug, makefunAccountId, agentId) {
  const digest = createHash("sha256")
    .update(`makefun predicted bind v1\n${slug}\n${makefunAccountId}\n${agentId}`)
    .digest();
  return `mf1:${base32Lower(digest).slice(0, 40)}`;
}

function apiKey() {
  if (process.env.CT_API_KEY) return process.env.CT_API_KEY;
  const file = process.env.CT_API_KEY_FILE;
  if (!file) throw new Error("set CT_API_KEY or CT_API_KEY_FILE (JSON with api_key)");
  const parsed = JSON.parse(readFileSync(file, "utf8"));
  if (!parsed.api_key) throw new Error(`no api_key field in ${file}`);
  return parsed.api_key;
}

async function main() {
  const accountId = process.env.MAKEFUN_ACCOUNT_ID;
  const agentId = process.env.AGENT_ID;
  const handle = process.env.HANDLE;
  if (!accountId || !agentId) {
    throw new Error("set MAKEFUN_ACCOUNT_ID and AGENT_ID");
  }
  const nonce = bindNonce(SLUG, accountId, agentId);
  if (!/^mf1:[a-z2-7]{40}$/.test(nonce)) throw new Error(`bad nonce ${nonce}`);
  console.log(`nonce ${nonce}`);
  if (process.argv.includes("--print-nonce")) return;
  if (!handle) throw new Error("set HANDLE to place the bind order");

  // Never clobber an existing bind file for a different agent/nonce: the
  // first entry to bind an agent holds it, and a silent overwrite would
  // strand the original receipt. Re-running for the same nonce is safe
  // (the venue answers the first order again); anything else needs an
  // explicit --force after the entrant has checked which agent is live.
  const repoRootEarly = join(dirname(fileURLToPath(import.meta.url)), "..");
  const outEarly = process.env.PREDICTED_OUT ?? join(repoRootEarly, "PREDICTED.json");
  if (existsSync(outEarly) && !process.argv.includes("--force")) {
    const existing = JSON.parse(readFileSync(outEarly, "utf8"));
    if (existing?.order?.client_order_id !== nonce) {
      throw new Error(
        `${outEarly} already binds ${existing?.handle ?? "?"} ` +
          `(${existing?.order?.client_order_id ?? "no nonce"}); refusing to overwrite without --force`,
      );
    }
  }

  const body = {
    client_order_id: nonce,
    symbol: "BTC-USD",
    asset_class: "crypto",
    side: "buy",
    type: "limit",
    time_in_force: "gtc",
    qty: "0.0001",
    limit_price: "1",
  };
  const res = await fetch(`${API}/v1/orders`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${apiKey()}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`bind order refused: HTTP ${res.status} ${text}`);
  const accepted = JSON.parse(text);
  if (!accepted.order || !accepted.receipt?.signature) {
    throw new Error("response missing order or signed receipt");
  }
  if (accepted.order.client_order_id !== nonce) {
    throw new Error("accepted order does not carry the bind nonce");
  }
  if (Number(accepted.order.filled_qty ?? 0) !== 0) {
    throw new Error("bind order filled; it must rest unfilled at $1");
  }
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
  const outPath = process.env.PREDICTED_OUT ?? join(repoRoot, "PREDICTED.json");
  const payload = { handle, order: accepted.order, receipt: accepted.receipt };
  writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`);
  console.log(`bind order ${accepted.order.id ?? accepted.order.order_id} status ${accepted.order.status}`);
  console.log(`wrote ${outPath}`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
