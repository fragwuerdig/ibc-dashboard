import React, { use } from 'react'
import { ResponsiveBar } from '@nivo/bar'
import { Card, CardContent, CardHeader, CardTitle } from './ui/card'
import { fetchDailyBinnedTransactions } from '@/lib/queries'
import LoadingAnimate from './LoadingAnimate'
import { formatNumber } from '@/lib/utils'
import { useSelectedRelayer } from '@/providers/SelectedRelayerProvider'
import { se } from 'date-fns/locale'
import { RELAYERS } from '@/lib/config'
import InfoTooltip from './InfoTooltip'

type BinnedChartProps = {
    today?: Date
    days?: number
    values?: Date[]
}

export const BinnedTransactions: React.FC<BinnedChartProps> = () => {
    
    //const data = values ?? generateRandomDates(today, 30, 300)
    const [bins, setBins] = React.useState<{ day: string; tx_count: number }[]>([])
    const [loading, setLoading] = React.useState(false)

    const {selectedRelayer} = useSelectedRelayer();

    React.useEffect(() => {
        setLoading(true);
        const addresses = selectedRelayer === "all" ? [] : RELAYERS[selectedRelayer].addresses;
        async function loadBinnedData() {
            const data = await fetchDailyBinnedTransactions(addresses)
            console.log("Binned data:", data)

            setBins(data)
            setLoading(false);
        }
        loadBinnedData()
    }, [selectedRelayer]);

    const tickValues = React.useMemo(() => {
        if (bins.length === 0) return [];
        const interval = 4;
        const ticks = [];
        for (let i = 0; i < 30; i = i + interval) {
            if (i < bins.length) ticks.push(bins[i].day);
        }
        return ticks;
    }, [bins]);

    const yTickValues = React.useMemo(() => {
        if (bins.length === 0) return [];
        const maxCount = Math.max(...bins.map(b => b.tx_count));
        if (maxCount === 0) return [];
        const maxCountMagnitude = Math.pow(10, Math.floor(Math.log10(maxCount)));
        const maxInterval = Math.ceil(maxCount / maxCountMagnitude) * maxCountMagnitude;
        console.log(maxInterval );
        const interval = Math.ceil(maxInterval / 4);
        const ticks = [];
        for (let i = interval; i <= maxInterval; i += interval) {
            ticks.push(i);
            console.log(i);
        }
        return ticks;
    }, [bins]);

    return (
        <Card className='h-full'>
            <CardHeader className="pb-4 border-b">
                <CardTitle className="text-xl font-semibold flex justify-between items-center">
                    Daily Relay Transactions
                    <InfoTooltip info="Relaying performance. Number of daily relaying transactions (PacketReceive, PacketAcknowledgement, PacketTimeout) performed by the selected relayer for the last 30 days." />
                </CardTitle>
            </CardHeader>
            <CardContent className=''>
                {loading ? <LoadingAnimate className="min-h-80" /> : <div style={{ height: 400 }}>
                    <svg width="0" height="0">
                        <defs>
                            <linearGradient id="grayGradient" x1="0" y1="0" x2="0" y2="1">
                                <stop offset="0%" stopColor="var(--foreground)" />
                                <stop offset="100%" stopColor="var(--foreground-500)" />
                            </linearGradient>
                        </defs>
                    </svg>
                    <ResponsiveBar
                        data={bins.map(b => ({ range: b.day, count: b.tx_count }))}
                        keys={['count']}
                        indexBy="range"
                        margin={{ top: 30, right: 30, bottom: 60, left: 40 }}
                        padding={0.5}
                        colors={() => 'url(#grayGradient)'}
                        axisBottom={{
                            tickRotation: 0,
                            legend: undefined,
                            tickValues: tickValues,
                            format: (value) => {
                                const date = new Date(value);
                                return `${date.getMonth() + 1}/${date.getDate()}`;
                            }
                        }}
                        axisLeft={{
                            legend: undefined,
                            legendPosition: 'middle',
                            tickValues: yTickValues,
                            format: (value) => {
                                const n = Number(value);
                                if (n >= 1_000_000_000_000) return `${(n / 1_000_000_000_000).toFixed(1)}T`;
                                if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(1)}B`;
                                if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
                                if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
                                return `${n}`;
                            },
                        }}
                        enableLabel={false}
                        enableGridY={false}
                        theme={{
                            textColor: 'var(--foreground)',
                            tooltip: { container: { background: 'var(--background)', color: 'var(--foreground)' } },
                            axis: {
                                ticks: {
                                    text: {
                                        fontSize: 12,
                                        fontWeight: 'bold',
                                        fill: 'var(--foreground-500)', // Ensures axis ticks use foreground color
                                    },
                                },
                            },
                        }}
                    />
                </div>}
            </CardContent>
        </Card>

    )
}
