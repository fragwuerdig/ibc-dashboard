import React from 'react';
import { Card, CardContent, CardHeader, CardTitle } from './ui/card';
import { InfoTooltip } from './InfoTooltip';
import LoadingAnimate from './LoadingAnimate';
import type { FeeTotalResponse } from '@/lib/queries';
import { formatUsd, usdTotal } from '@/lib/utils';

type Props = {
    totals: FeeTotalResponse[];
    loading: boolean;
};

/** The newest valuation timestamp across the priced rows. */
function valuedAt(totals: FeeTotalResponse[]): Date | null {
    const stamps = totals
        .map((row) => row.priced_at)
        .filter((stamp): stamp is string => stamp !== null)
        .map((stamp) => new Date(stamp));
    if (stamps.length === 0) return null;
    return new Date(Math.max(...stamps.map((d) => d.getTime())));
}

export const FeeSummaryCard: React.FC<Props> = ({ totals, loading }) => {
    const { usd, unpriced } = usdTotal(totals);
    const priced = valuedAt(totals);
    const txs = totals.reduce((sum, row) => sum + Number(row.tx_count), 0);

    return (
        <Card className="h-full">
            <CardHeader className="pb-4 border-b">
                <CardTitle className="text-xl font-semibold flex justify-between items-center">
                    Total Relaying Fees Paid
                    <InfoTooltip info="Gas paid out of the relayer's own wallet to deliver IBC packets and keep light clients updated, across the chains this dashboard indexes. Converted at today's prices." />
                </CardTitle>
            </CardHeader>
            <CardContent>
                {loading ? (
                    <LoadingAnimate className="min-h-40" />
                ) : (
                    <div className="flex flex-col gap-2 pt-4">
                        <p className="text-4xl lg:text-5xl font-semibold">{formatUsd(usd)}</p>
                        <p className="text-sm text-muted-foreground">
                            across {txs.toLocaleString('en-US')} relay transactions
                        </p>
                        {priced && (
                            <p className="text-xs text-muted-foreground">
                                Valued at prices on{' '}
                                {priced.toLocaleDateString('en-US', {
                                    year: 'numeric',
                                    month: 'short',
                                    day: 'numeric',
                                })}
                                . Native amounts below are exact.
                            </p>
                        )}
                        {unpriced > 0 && (
                            <p className="text-xs text-muted-foreground">
                                {unpriced} denomination{unpriced === 1 ? '' : 's'} had no price available
                                and {unpriced === 1 ? 'is' : 'are'} not included in this figure.
                            </p>
                        )}
                        <p className="text-xs text-muted-foreground pt-2 border-t mt-2">
                            Covers successful relay activity on the indexed chains. Failed relay
                            attempts still cost a fee but are not recoverable from these nodes, so
                            this is a floor rather than a complete accounting.
                        </p>
                    </div>
                )}
            </CardContent>
        </Card>
    );
};
