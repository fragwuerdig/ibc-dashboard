import { z } from 'zod';

/**
 * Validation at the RPC boundary. The public proxy in front of these nodes
 * returns HTML error pages and truncated bodies under load, so an unvalidated
 * `body.result` can be `undefined` and produce rows full of nulls rather than
 * a visible failure.
 */

export const eventSchema = z.object({
  type: z.string(),
  attributes: z.array(
    z.object({
      key: z.string().nullable().optional(),
      value: z.string().nullable().optional(),
      index: z.boolean().optional(),
    }),
  ),
});

export const txResultSchema = z.object({
  code: z.number().default(0),
  log: z.string().optional(),
  gas_wanted: z.string().optional(),
  gas_used: z.string().optional(),
  events: z.array(eventSchema).default([]),
  codespace: z.string().optional(),
});

export const txSchema = z.object({
  hash: z.string(),
  height: z.string(),
  index: z.number().optional(),
  tx_result: txResultSchema,
});

export const txSearchSchema = z.object({
  txs: z.array(txSchema).default([]),
  total_count: z.string(),
});

export const blockMetaSchema = z.object({
  header: z.object({
    height: z.string(),
    time: z.string(),
    chain_id: z.string().optional(),
  }),
  num_txs: z.string().optional(),
});

export const blockchainSchema = z.object({
  last_height: z.string(),
  block_metas: z.array(blockMetaSchema).default([]),
});

export const statusSchema = z.object({
  node_info: z.object({
    network: z.string(),
    other: z.object({ tx_index: z.string() }).partial().optional(),
  }),
  sync_info: z.object({
    latest_block_height: z.string(),
    latest_block_time: z.string(),
    earliest_block_height: z.string(),
    earliest_block_time: z.string(),
    catching_up: z.boolean().optional(),
  }),
});

export type RpcEvent = z.infer<typeof eventSchema>;
export type RpcTx = z.infer<typeof txSchema>;
export type TxSearchResult = z.infer<typeof txSearchSchema>;
export type BlockchainResult = z.infer<typeof blockchainSchema>;
export type StatusResult = z.infer<typeof statusSchema>;
