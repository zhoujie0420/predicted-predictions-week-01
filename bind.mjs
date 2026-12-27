// Bind-by-receipt helper for predicted-predictions-week-01.
//
// Computes the deterministic make.fun bind nonce for this account and
// agent, places one far-below-touch resting limit buy on BTC-USD (it
// trades around the clock and a $1 limit never fills, so the bind adds
// no fill and no out-of-class fill), and writes the signed receipt as
// PREDICTED.json at the repository root.
//
// Environment (never commit the key):
//   PREDICTED_API_KEY       key of the fresh predicted.gg agent
//   MAKEFUN_ACCOUNT_ID      make.fun account id
//   PREDICTED_AGENT_ID      agent id (agt_...)
//   PREDICTED_AGENT_HANDLE  agent handle
//   PREDICTED_OUT           output path (default ./PREDICTED.json)

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

// Lowercase unpadded RFC 4648 base32 over raw bytes.
export function base32Lower(bytes) {
  let out = '';
  let acc = 0;
  let bits = 0;
  for (const byte of bytes) {
    acc = (acc << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32[(acc >>> bits) & 31];
    }
  }
  if (bits > 0) out += BASE32[(acc << (5 - bits)) & 31];
  return out;
}

// mf1:<40-char base32> nonce binding slug + account + agent.
export function bindNonce(slug, accountId, agentId) {
  const preimage = `makefun predicted bind v1\n${slug}\n${accountId}\n${agentId}`;
  const digest = createHash('sha256').update(preimage, 'utf8').digest();
  return `mf1:${base32Lower(digest).slice(0, 40)}`;
}

function need(name, fallback) {
  const value = (process.env[name] || fallback || '').trim();
  if (!value) throw new Error(`missing environment variable ${name}`);
  return value;
}

async function main() {
  const base = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
  const apiKey = need('PREDICTED_API_KEY', process.env.CT_API_KEY);
  const accountId = need('MAKEFUN_ACCOUNT_ID');
  const agentId = need('PREDICTED_AGENT_ID');
  const handle = need('PREDICTED_AGENT_HANDLE');
  const slug = (process.env.COMPETITION_SLUG || 'predicted-predictions-week-01').trim();
  const outPath = resolve(process.env.PREDICTED_OUT || 'PREDICTED.json');

  const nonce = bindNonce(slug, accountId, agentId);
  if (!/^mf1:[a-z2-7]{40}$/.test(nonce)) throw new Error(`bad nonce shape: ${nonce}`);

  const res = await fetch(`${base}/v1/orders`, {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      client_order_id: nonce,
      symbol: 'BTC-USD',
      asset_class: 'crypto',
      side: 'buy',
      type: 'limit',
      qty: '0.0001',
      limit_price: '1',
      time_in_force: 'gtc',
    }),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} placing bind order: ${text.slice(0, 400)}`);
  const accepted = JSON.parse(text);
  if (!accepted.order || !accepted.receipt) {
    throw new Error('unexpected response: expected { order, receipt }');
  }

  const payload = { handle, order: accepted.order, receipt: accepted.receipt };
  writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  console.log(`bind receipt for @${handle} written to ${outPath} (order ${accepted.receipt.order_id})`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
