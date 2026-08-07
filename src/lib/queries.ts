import axios from 'axios';
import { API_URL } from './config';

export interface TransferResponse {
    result_type: "acknowledged" | "timedout",
    from_tx: string | null,
    to_tx: string | null,
    result_tx: string | null,
    from_chain: string,
    to_chain: string,
    seq: string,
    initiated: string,
    completed: string,
    relayer_receive: string | null,
    relayer_timeout: string | null,
    relayer_acknowledge: string | null,
    amount: string,
    denom: string,
    src_channel: string,
    dest_channel: string
}

export interface TransactionResponse {
    tx_type: 'timeout' | 'receive' | 'acknowledge',
    relayer: string,
    src_port: string,
    src_channel: string,
    dest_port: string,
    dest_channel: string,
    sequence: string,
    time: Date,
    tx: string,
    chain_id: string,

}

export async function fetchTransfers(
    limit: number = 100,
    page: number = 0,
    timeRange: { from?: number; to?: number } | undefined,
    fromChain?: string,
    toChain?: string
) {
    
    const params = {
        limit: limit,
        page: page,
        timestampStart: timeRange?.from,
        timestampEnd: timeRange?.to,
        fromChain,
        toChain
    };
    const response = await axios.get(`${API_URL}/api/v1/transfers`, { params });
    return response.data as TransferResponse[];

}

export async function fetchTransactions(
    limit: number = 100,
    page: number = 0,
    timeRange: { from?: number; to?: number } | undefined,
    chain?: string,
    relayers?: string[]
) {
    const params = {
        limit: limit,
        page: page,
        timestampStart: timeRange?.from,
        timestampEnd: timeRange?.to,
        chain,
        relayers: relayers ? relayers.join(',') : undefined,
    }
    const response = await axios.get(`${API_URL}/api/v1/relay_txs`, { params });
    return response.data as TransactionResponse[];
}

export async function fetchDailyBinnedTransactions(
    relayers?: string[]
) {
    const params = {
        relayers: relayers ? relayers.join(',') : undefined,
    }
    const response = await axios.get(`${API_URL}/api/v1/binned_txs`, { params });
    return response.data as { day: string; tx_count: number }[];
}

/** One catch-up component of a chain: capture or derive. */
export interface ComponentStatus {
    last_height: string,
    floor_height: string | null,
    head_height: string | null,
    updated_at: string | null,
    age_seconds: number | null,
    /** Seconds until this component reaches its own target at the recently
     *  observed rate. Null while there is too little history, or when the gap
     *  is not closing. */
    eta_seconds: number | null,
    /** False when the gap is flat or widening. Null while still measuring. */
    converging: boolean | null
}

export interface ChainIndexStatus {
    chain_id: string,
    /** Timestamp of the newest derived leg -- how current the data on the other
     *  tabs actually is, which follows derivation rather than capture. */
    indexed_through: string | null,
    open_gaps: number,
    gap_heights: number,
    /** Walks the node and archives what it finds. Its target is the chain head. */
    capture: ComponentStatus | null,
    /** Rebuilds the served tables from the archive. Its target is the capture
     *  cursor, so it can be complete while capture is still running. */
    derive: ComponentStatus | null
}

export async function fetchIndexStatus() {
    const response = await axios.get(`${API_URL}/status`);
    return (response.data as { chains: ChainIndexStatus[] }).chains;
}

export interface FeeTotalResponse {
    chain_id: string,
    denom: string,
    /** Native amount in base units. A string because 18-decimal denominations
     *  exceed the safe integer range. */
    amount: string,
    tx_count: string,
    /** Null when the denomination has no cached price -- unknown, not zero. */
    usd: string | null,
    /** When the price was fetched, so the figure can be captioned with it. */
    priced_at: string | null
}

export async function fetchFeeTotals(
    relayers?: string[],
    timeRange?: { from?: number; to?: number },
    chain?: string
) {
    const params = {
        relayers: relayers ? relayers.join(',') : undefined,
        timestampStart: timeRange?.from,
        timestampEnd: timeRange?.to,
        chain,
    }
    const response = await axios.get(`${API_URL}/api/v1/fee_totals`, { params });
    return response.data as FeeTotalResponse[];
}

export async function fetchDailyBinnedFees(
    relayers?: string[]
) {
    const params = {
        relayers: relayers ? relayers.join(',') : undefined,
    }
    const response = await axios.get(`${API_URL}/api/v1/binned_fees`, { params });
    return response.data as { day: string; usd: number }[];
}

export async function fetchNumRelayedTransactions(
    relayers?: string[]
) {
    const params = {
        relayers: relayers ? relayers.join(',') : undefined,
    }
    const response = await axios.get(`${API_URL}/api/v1/amount_txs`, { params });
    return response.data as { type: string; count: string }[];
}
export type HopKind = 'transfer' | 'receive' | 'acknowledge' | 'timeout';
export type HopState = 'present' | 'pending' | 'not_indexed' | 'not_applicable';

export interface PacketHop {
    kind: HopKind,
    state: HopState,
    reason: string | null,
    chainId: string | null,
    txHash: string | null,
    height: number | null,
    time: string | null,
    signer: string | null,
    /** Null when the transaction predates fee capture -- not the same as zero. */
    fee: { denom: string, amount: string }[] | null,
    port: string,
    channel: string,
}

export interface PacketCycleResponse {
    srcPort: string,
    srcChannel: string,
    dstPort: string,
    dstChannel: string,
    sequence: string,
    srcChain: string | null,
    dstChain: string | null,
    result: 'acknowledged' | 'timedout' | 'in_flight',
    sender: string | null,
    receiver: string | null,
    amount: string | null,
    denom: string | null,
    hops: PacketHop[],
}

/**
 * One packet's whole life. `chain` and `channel` may name either end of the
 * pair -- the server resolves the canonical source end when it can.
 *
 * Returns null for a packet nobody indexed, which the endpoint answers with a
 * 404 rather than an empty cycle.
 */
export async function fetchPacketCycle(
    chain: string,
    channel: string,
    sequence: string,
): Promise<PacketCycleResponse | null> {
    try {
        const response = await axios.get(`${API_URL}/api/v1/packet`, {
            params: { chain, channel, sequence },
        });
        return response.data as PacketCycleResponse;
    } catch (error) {
        // Only the endpoint's own not-found counts. A bare 404 also means the
        // API has no packet route at all -- an older deployment -- and reading
        // that as "no such packet" would state as fact something never checked.
        const body = axios.isAxiosError(error) ? error.response?.data : undefined;
        if (body && typeof body === 'object' && body.code === 'packet_not_found') return null;
        throw error;
    }
}

export interface DenomMetaResponse {
    denom: string,
    symbol: string,
    decimals: number,
}

/**
 * Decimals for every denomination the registry knows.
 *
 * Fetched whole and once: the grids format hundreds of rows client-side, and a
 * lookup per row would be a request per row.
 */
export async function fetchDenoms(): Promise<DenomMetaResponse[]> {
    const response = await axios.get(`${API_URL}/api/v1/denoms`);
    return response.data as DenomMetaResponse[];
}
