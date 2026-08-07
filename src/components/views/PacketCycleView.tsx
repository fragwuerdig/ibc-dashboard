import React, { useEffect, useState } from 'react';
import { Card, CardContent, CardHeader, CardTitle } from '../ui/card';
import { Button } from '../ui/button';
import LoadingAnimate from '../LoadingAnimate';
import PacketHop from '../PacketHop';
import { InfoTooltip } from '../InfoTooltip';
import { useNav } from '@/providers/NavProvider';
import { CHAINS } from '@/lib/config';
import { BASE_UNITS_HINT, coinConfigForDenom, formatCoinValue } from '@/lib/utils';
import { useDenomRegistry } from '@/providers/DenomRegistryProvider';
import { fetchPacketCycle, type PacketCycleResponse } from '@/lib/queries';

type Props = {
    chain: string;
    channel: string;
    sequence: string;
};

/** Whether a chain and channel name either end of a cycle already loaded. */
function describesSameEnd(cycle: PacketCycleResponse, chain: string, channel: string): boolean {
    return (
        (cycle.srcChain === chain && cycle.srcChannel === channel) ||
        (cycle.dstChain === chain && cycle.dstChannel === channel)
    );
}

const RESULT_LABEL: Record<PacketCycleResponse['result'], string> = {
    acknowledged: 'Acknowledged',
    timedout: 'Timed out',
    in_flight: 'In flight',
};

const PacketCycleView: React.FC<Props> = ({ chain, channel, sequence }) => {
    const { back, canGoBack, replace } = useNav();
    const denoms = useDenomRegistry();
    const [cycle, setCycle] = useState<PacketCycleResponse | null>(null);
    const [loading, setLoading] = useState(true);
    const [failed, setFailed] = useState(false);

    useEffect(() => {
        // Normalizing the URL to the source end changes these props, and the
        // packet already in hand is the one they now name -- refetching it
        // would flash the spinner for a result nobody is waiting on.
        if (cycle && cycle.sequence === sequence && describesSameEnd(cycle, chain, channel)) return;

        let cancelled = false;
        setLoading(true);
        setFailed(false);

        fetchPacketCycle(chain, channel, sequence)
            .then((result) => {
                if (cancelled) return;
                setCycle(result);
            })
            .catch(() => {
                if (!cancelled) setFailed(true);
            })
            .finally(() => {
                if (!cancelled) setLoading(false);
            });

        return () => {
            cancelled = true;
        };
        // `cycle` is read to decide whether a fetch is needed at all, not to
        // trigger one -- adding it here would refetch on every result.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [chain, channel, sequence]);

    // A packet reached from its destination end has a second URL for the same
    // page. Rewriting to the source end once it is known keeps shared links
    // converging on one address.
    useEffect(() => {
        if (!cycle?.srcChain) return;
        if (cycle.srcChain === chain && cycle.srcChannel === channel) return;
        replace({
            kind: 'packet',
            chain: cycle.srcChain,
            channel: cycle.srcChannel,
            sequence: cycle.sequence,
        });
    }, [cycle, chain, channel, replace]);

    const coin = cycle?.denom ? coinConfigForDenom(cycle.denom, denoms) : null;
    const amount = coin && cycle?.amount ? formatCoinValue(Number(cycle.amount), coin) : null;

    return (
        <div className="w-full pt-5 flex flex-col gap-5">
            <div>
                <Button variant="outline" size="sm" onClick={back}>
                    {canGoBack ? 'Back' : 'Back to IBC Transfers'}
                </Button>
            </div>

            <Card>
                <CardHeader className="pb-4 border-b">
                    <CardTitle className="text-xl font-semibold flex justify-between items-center gap-3">
                        <span className="min-w-0 break-all">
                            Packet {channel} &middot; #{sequence}
                        </span>
                        <InfoTooltip info="Every hop of one packet's life, as this dashboard indexed it. Hops it does not hold are shown with the reason rather than left out." />
                    </CardTitle>
                </CardHeader>
                <CardContent>
                    {loading ? (
                        <LoadingAnimate className="min-h-60" />
                    ) : failed ? (
                        <div className="py-10 flex flex-col items-center gap-2 text-center">
                            <p className="font-semibold">This packet could not be loaded</p>
                            <p className="text-sm text-muted-foreground">
                                The API did not answer with a cycle. It may be unreachable, or it
                                may be a version that does not serve packet lookups yet. This is
                                not a statement about whether the packet exists.
                            </p>
                        </div>
                    ) : !cycle ? (
                        <div className="py-10 flex flex-col items-center gap-2 text-center">
                            <p className="font-semibold">No packet indexed here</p>
                            <p className="text-sm text-muted-foreground">
                                Nothing is recorded for sequence {sequence} on {channel} of {chain}.
                                It may belong to a chain this dashboard does not index, or lie
                                outside the indexed history.
                            </p>
                        </div>
                    ) : (
                        <div className="flex flex-col">
                            <div className="flex flex-row flex-wrap items-center gap-x-6 gap-y-3 pb-5">
                                <div className="flex flex-col gap-0.5">
                                    <span className="text-xs uppercase tracking-wide text-muted-foreground">
                                        Status
                                    </span>
                                    <span className="font-semibold">{RESULT_LABEL[cycle.result]}</span>
                                </div>
                                <div className="flex flex-col gap-0.5">
                                    <span className="text-xs uppercase tracking-wide text-muted-foreground">
                                        Route
                                    </span>
                                    <span className="text-sm">
                                        {CHAINS[cycle.srcChain ?? '']?.name ?? cycle.srcChain ?? 'not indexed'}
                                        {' → '}
                                        {CHAINS[cycle.dstChain ?? '']?.name ?? cycle.dstChain ?? 'not indexed'}
                                    </span>
                                </div>
                                <div className="flex flex-col gap-0.5">
                                    <span className="text-xs uppercase tracking-wide text-muted-foreground">
                                        Amount
                                    </span>
                                    <span className="text-sm">
                                        {amount && coin ? (
                                            <span title={amount.baseUnits ? BASE_UNITS_HINT : undefined}>
                                                <span className="font-mono">{amount.text}</span>{' '}
                                                {coin.symbol}
                                                {amount.baseUnits ? (
                                                    <span className="text-muted-foreground"> base units</span>
                                                ) : null}
                                            </span>
                                        ) : (
                                            <span className="text-muted-foreground">not indexed</span>
                                        )}
                                    </span>
                                </div>
                                <div className="flex flex-col gap-0.5 min-w-0">
                                    <span className="text-xs uppercase tracking-wide text-muted-foreground">
                                        Receiver
                                    </span>
                                    <span className="font-mono text-xs break-all">
                                        {cycle.receiver ?? '-'}
                                    </span>
                                </div>
                            </div>

                            <div className="flex flex-col divide-y border-t">
                                {cycle.hops.map((hop, i) => (
                                    <PacketHop key={hop.kind} hop={hop} index={i + 1} />
                                ))}
                            </div>
                        </div>
                    )}
                </CardContent>
            </Card>
        </div>
    );
};

export default PacketCycleView;
