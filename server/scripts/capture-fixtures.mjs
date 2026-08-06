#!/usr/bin/env node
/**
 * Records real node responses into test/fixtures/.
 *
 * The decoder is the unit where silent wrongness lives, so its tests run
 * against genuine payloads rather than hand-written mocks -- hex-encoded
 * packet data, msg_index placement, and batched relay shapes are exactly the
 * details a mock gets subtly wrong.
 *
 * The public RPC proxy returns intermittent 502s, hence the retry loop.
 *
 * Usage: node scripts/capture-fixtures.mjs [chain]
 */

import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, '..', 'test', 'fixtures');

const RPC = {
  'columbus-5': 'https://tc-rpc.luncgoblins.com',
  'osmosis-1': 'https://osmo-rpc.luncgoblins.com',
  'axelar-dojo-1': 'https://axelar-rpc.luncgoblins.com',
  'noble-1': 'https://noble-rpc.luncgoblins.com',
};

const ACTIONS = {
  send: '/ibc.applications.transfer.v1.MsgTransfer',
  recv: '/ibc.core.channel.v1.MsgRecvPacket',
  ack: '/ibc.core.channel.v1.MsgAcknowledgement',
  timeout: '/ibc.core.channel.v1.MsgTimeout',
};

async function rpc(base, path, params, attempts = 6) {
  const url = new URL(base + path);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  let lastError;
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(120_000) });
      const text = await res.text();
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 120)}`);
      const body = JSON.parse(text);
      if (body.error) throw new Error(`RPC error: ${JSON.stringify(body.error)}`);
      return body.result;
    } catch (error) {
      lastError = error;
      const backoff = Math.min(2 ** i * 500, 8000);
      process.stderr.write(`  retry ${i + 1}/${attempts} after ${backoff}ms (${error.message})\n`);
      await new Promise((r) => setTimeout(r, backoff));
    }
  }
  throw lastError;
}

async function head(base) {
  const status = await rpc(base, '/status', {});
  return {
    latest: Number(status.sync_info.latest_block_height),
    earliest: Number(status.sync_info.earliest_block_height),
  };
}

/** Walk backwards from head in windows until `want` matching txs are found. */
async function sample(base, action, latest, want, windowSize = 200_000) {
  const found = [];
  let hi = latest;
  for (let step = 0; step < 40 && found.length < want; step++) {
    const lo = Math.max(0, hi - windowSize);
    let result;
    try {
      result = await rpc(base, '/tx_search', {
        query: `"message.action='${action}' AND tx.height >= ${lo} AND tx.height < ${hi}"`,
        per_page: '20',
        page: '1',
        order_by: '"desc"',
      });
    } catch {
      hi = lo;
      continue;
    }
    for (const tx of result.txs ?? []) {
      found.push(tx);
      if (found.length >= want) break;
    }
    hi = lo;
  }
  return found;
}

function countEvents(tx, type) {
  return (tx.tx_result?.events ?? []).filter((e) => e.type === type).length;
}

async function main() {
  const only = process.argv[2];
  const chains = only ? [only] : Object.keys(RPC);
  await mkdir(OUT, { recursive: true });

  for (const chain of chains) {
    const base = RPC[chain];
    process.stderr.write(`\n=== ${chain}\n`);
    const { latest } = await head(base);

    for (const [name, action] of Object.entries(ACTIONS)) {
      process.stderr.write(`  ${name}\n`);
      const txs = await sample(base, action, latest, 6);
      if (txs.length === 0) {
        process.stderr.write(`  ! no ${name} txs found for ${chain}\n`);
        continue;
      }

      const eventType = { send: 'send_packet', recv: 'recv_packet', ack: 'acknowledge_packet', timeout: 'timeout_packet' }[name];
      const single = txs.find((t) => countEvents(t, eventType) === 1) ?? txs[0];
      const batched = txs.find((t) => countEvents(t, eventType) > 1);

      await writeFile(join(OUT, `${chain}.${name}.single.json`), JSON.stringify(single, null, 2));
      if (batched) {
        await writeFile(join(OUT, `${chain}.${name}.batched.json`), JSON.stringify(batched, null, 2));
        process.stderr.write(`    + batched (${countEvents(batched, eventType)} packets)\n`);
      }
    }

    const blockchain = await rpc(base, '/blockchain', {
      minHeight: String(latest - 19),
      maxHeight: String(latest),
    });
    await writeFile(join(OUT, `${chain}.blockchain.json`), JSON.stringify(blockchain, null, 2));
  }
  process.stderr.write('\ndone\n');
}

main().catch((error) => {
  process.stderr.write(`FAILED: ${error.stack}\n`);
  process.exit(1);
});
