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

export interface ChainIndexStatus {
    chain_id: string,
    floor_height: string | null,
    last_height: string,
    head_height: string | null,
    /** Timestamp of the newest indexed relay leg on this chain. */
    indexed_through: string | null,
    updated_at: string,
    age_seconds: number,
    open_gaps: number,
    gap_heights: number,
    /** Seconds until this chain reaches head at the recently observed rate.
     *  Null while there is too little history, or when the gap is not closing. */
    eta_seconds: number | null,
    /** False when the gap is flat or widening. Null while still measuring. */
    converging: boolean | null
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