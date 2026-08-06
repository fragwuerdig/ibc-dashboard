import React from 'react';
import { ResponsiveBar } from '@nivo/bar';
import { Card, CardContent, CardHeader, CardTitle } from './ui/card';
import { fetchDailyBinnedFees } from '@/lib/queries';
import LoadingAnimate from './LoadingAnimate';
import { useSelectedRelayer } from '@/providers/SelectedRelayerProvider';
import { RELAYERS } from '@/lib/config';
import { InfoTooltip } from './InfoTooltip';

export const BinnedFees: React.FC = () => {
    const [bins, setBins] = React.useState<{ day: string; usd: number }[]>([]);
    const [loading, setLoading] = React.useState(false);

    const { selectedRelayer } = useSelectedRelayer();

    React.useEffect(() => {
        setLoading(true);
        const addresses = selectedRelayer === 'all' ? [] : RELAYERS[selectedRelayer].addresses;
        async function loadBinnedFees() {
            const data = await fetchDailyBinnedFees(addresses);
            setBins(data);
            setLoading(false);
        }
        loadBinnedFees();
    }, [selectedRelayer]);

    const tickValues = React.useMemo(() => {
        if (bins.length === 0) return [];
        const ticks = [];
        for (let i = 0; i < 30; i += 4) {
            if (i < bins.length) ticks.push(bins[i].day);
        }
        return ticks;
    }, [bins]);

    return (
        <Card className="h-full">
            <CardHeader className="pb-4 border-b">
                <CardTitle className="text-xl font-semibold flex justify-between items-center">
                    Daily Relaying Fees
                    <InfoTooltip info="USD spent on relaying gas per day for the last 30 days, by the selected relayer. Each day is valued at today's prices, so the bars move with the market rather than showing what was paid at the time." />
                </CardTitle>
            </CardHeader>
            <CardContent>
                {loading ? (
                    <LoadingAnimate className="min-h-80" />
                ) : (
                    <div style={{ height: 400 }}>
                        <svg width="0" height="0">
                            <defs>
                                <linearGradient id="feeGradient" x1="0" y1="0" x2="0" y2="1">
                                    <stop offset="0%" stopColor="var(--foreground)" />
                                    <stop offset="100%" stopColor="var(--foreground-500)" />
                                </linearGradient>
                            </defs>
                        </svg>
                        <ResponsiveBar
                            data={bins.map((b) => ({ range: b.day, usd: b.usd }))}
                            keys={['usd']}
                            indexBy="range"
                            // Wider than the transaction chart's left margin: sub-cent
                            // labels run to "$0.000123" and clip against a narrower one.
                            margin={{ top: 30, right: 30, bottom: 60, left: 80 }}
                            padding={0.5}
                            colors={() => 'url(#feeGradient)'}
                            valueFormat={(value) => `$${Number(value).toFixed(4)}`}
                            axisBottom={{
                                tickRotation: 0,
                                legend: undefined,
                                tickValues: tickValues,
                                format: (value) => {
                                    const date = new Date(value);
                                    return `${date.getMonth() + 1}/${date.getDate()}`;
                                },
                            }}
                            axisLeft={{
                                legend: undefined,
                                legendPosition: 'middle',
                                format: (value) => {
                                    const n = Number(value);
                                    if (n === 0) return '$0';
                                    // Daily relaying spend routinely sits well under a
                                    // dollar, so precision has to track magnitude.
                                    // A fixed number of decimals renders adjacent
                                    // ticks as the same label at one end of the range
                                    // or as noise at the other.
                                    if (n >= 1000) return `$${(n / 1000).toFixed(1)}k`;
                                    if (n >= 1) return `$${n.toFixed(2)}`;
                                    if (n >= 0.001) return `$${n.toFixed(4)}`;
                                    return `$${n.toFixed(6)}`;
                                },
                            }}
                            enableLabel={false}
                            enableGridY={false}
                            theme={{
                                tooltip: {
                                    container: {
                                        background: 'var(--background)',
                                        color: 'var(--foreground)',
                                    },
                                },
                                axis: {
                                    ticks: {
                                        text: {
                                            fontSize: 12,
                                            fontWeight: 'bold',
                                            fill: 'var(--foreground-500)',
                                        },
                                    },
                                },
                            }}
                        />
                    </div>
                )}
            </CardContent>
        </Card>
    );
};
