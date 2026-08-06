/**
 * ICS-20 packet payload extraction.
 *
 * Sends emit no `fungible_token_packet`, so denom and amount have to come from
 * the packet payload itself. `packet_data` (plain JSON) is present on some
 * chains and absent on others -- Terra Classic emits only `packet_data_hex` --
 * so the hex form is the one that can always be relied on.
 */

export interface TokenPayload {
  denom: string;
  amount: string;
  sender: string | null;
  receiver: string | null;
}

export function decodePacketData(
  packetData: string | undefined,
  packetDataHex: string | undefined,
): unknown | null {
  const raw = packetData ?? (packetDataHex ? hexToUtf8(packetDataHex) : undefined);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    // Non-JSON payloads belong to non-transfer applications; not an error.
    return null;
  }
}

export function hexToUtf8(hex: string): string {
  const clean = hex.startsWith('0x') ? hex.slice(2) : hex;
  return Buffer.from(clean, 'hex').toString('utf8');
}

/**
 * Reads an ICS-20 token payload, returning null for any packet that is not a
 * fungible token transfer. Interchain accounts, GMP calls, and other packet
 * applications ride the same channels and must not be recorded as transfers.
 */
export function readTokenPayload(data: unknown): TokenPayload | null {
  if (data === null || typeof data !== 'object') return null;
  const record = data as Record<string, unknown>;

  // ICS-20 v1: flat denom/amount.
  if (typeof record.denom === 'string' && isAmount(record.amount)) {
    return {
      denom: record.denom,
      amount: String(record.amount),
      sender: asStringOrNull(record.sender),
      receiver: asStringOrNull(record.receiver),
    };
  }

  // ICS-20 v2: a tokens array, denom either a string or a {base, trace} object.
  if (Array.isArray(record.tokens) && record.tokens.length > 0) {
    const first = record.tokens[0] as Record<string, unknown>;
    const denom = readV2Denom(first?.denom);
    if (denom !== null && isAmount(first?.amount)) {
      return {
        denom,
        amount: String(first.amount),
        sender: asStringOrNull(record.sender),
        receiver: asStringOrNull(record.receiver),
      };
    }
  }

  return null;
}

function readV2Denom(denom: unknown): string | null {
  if (typeof denom === 'string') return denom;
  if (denom && typeof denom === 'object') {
    const record = denom as Record<string, unknown>;
    const base = record.base;
    if (typeof base !== 'string') return null;
    // A trace prefixes the base, matching the v1 "transfer/channel-N/base" form
    // the frontend's baseDenom() already knows how to strip.
    if (Array.isArray(record.trace) && record.trace.length > 0) {
      return [...record.trace.map(String), base].join('/');
    }
    return base;
  }
  return null;
}

function isAmount(value: unknown): value is string | number {
  if (typeof value === 'number') return Number.isFinite(value);
  return typeof value === 'string' && /^\d+$/.test(value);
}

function asStringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}
