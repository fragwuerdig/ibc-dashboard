import React from 'react';
import { Card, CardContent, CardHeader, CardTitle } from './ui/card';
import { InfoTooltip } from './InfoTooltip';
import LoadingAnimate from './LoadingAnimate';
import { CHAINS } from '@/lib/config';
import { BASE_UNITS_HINT, coinConfigForDenom, formatCoinValue, formatUsd } from '@/lib/utils';
import { useDenomRegistry } from '@/providers/DenomRegistryProvider';
import type { FeeTotalResponse } from '@/lib/queries';

type Props = {
    totals: FeeTotalResponse[];
    loading: boolean;
};

export const FeesByChain: React.FC<Props> = ({ totals, loading }) => {
    const denoms = useDenomRegistry();
    // Every indexed chain is listed, including those with no spend for this
    // selection -- an absent row reads as "chain missing" rather than "no
    // activity", which are very different claims.
    const byChain = Object.keys(CHAINS).map((chainId) => ({
        chainId,
        chain: CHAINS[chainId],
        rows: totals.filter((row) => row.chain_id === chainId),
    }));

    return (
        <Card className="h-full">
            <CardHeader className="pb-4 border-b">
                <CardTitle className="text-xl font-semibold flex justify-between items-center">
                    Fees by Chain
                    <InfoTooltip info="Native amounts are what actually left the relayer's wallet. USD is derived at today's prices and is shown for comparison across chains." />
                </CardTitle>
            </CardHeader>
            <CardContent>
                {loading ? (
                    <LoadingAnimate className="min-h-60" />
                ) : (
                    <div className="flex flex-col divide-y">
                        {byChain.map(({ chainId, chain, rows }) => (
                            <div key={chainId} className="flex flex-row items-center gap-4 py-4">
                                <img
                                    src={chain.icon}
                                    alt={chain.name}
                                    className="h-8 w-8 object-contain rounded-full shrink-0"
                                />
                                <div className="flex-1 min-w-0">
                                    <p className="font-semibold">{chain.name}</p>
                                    {rows.length === 0 ? (
                                        <p className="text-sm text-muted-foreground">No fees recorded</p>
                                    ) : (
                                        <div className="flex flex-col gap-1 pt-1">
                                            {rows.map((row) => {
                                                const coin = coinConfigForDenom(row.denom, denoms);
                                                const amount = formatCoinValue(Number(row.amount), coin);
                                                return (
                                                    <div
                                                        key={row.denom}
                                                        className="flex flex-row items-baseline gap-2 flex-wrap"
                                                    >
                                                        <span
                                                            className="font-mono"
                                                            title={amount.baseUnits ? BASE_UNITS_HINT : undefined}
                                                        >
                                                            {amount.text}
                                                            {amount.baseUnits ? ' base' : ''}
                                                        </span>
                                                        <span className="text-sm">{coin.symbol}</span>
                                                        <span className="text-sm text-muted-foreground">
                                                            {row.usd === null
                                                                ? 'no price available'
                                                                : formatUsd(Number(row.usd))}
                                                        </span>
                                                    </div>
                                                );
                                            })}
                                        </div>
                                    )}
                                </div>
                                <div className="text-right text-sm text-muted-foreground shrink-0">
                                    {rows.reduce((sum, row) => sum + Number(row.tx_count), 0).toLocaleString('en-US')} txs
                                </div>
                            </div>
                        ))}
                    </div>
                )}
            </CardContent>
        </Card>
    );
};
