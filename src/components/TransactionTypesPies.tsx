import { ResponsivePie } from '@nivo/pie'
import { Card, CardContent, CardHeader, CardTitle } from './ui/card'
import { useEffect, useState } from 'react'
import { fetchNumRelayedTransactions } from '@/lib/queries'
import { useSelectedRelayer } from '@/providers/SelectedRelayerProvider';
import { RELAYERS } from '@/lib/config';
import { InfoTooltip } from './InfoTooltip';
import LoadingAnimate from './LoadingAnimate';


export default function TransactionTypesPies() {

  const [data, setData] = useState<{ id: string; label: string; value: number; color: string }[]>([]);
  const [loading, setLoading] = useState(false);
  const {selectedRelayer} = useSelectedRelayer();

  useEffect(() => {
    async function fetchData() {
      setLoading(true);
      let txs = await fetchNumRelayedTransactions(selectedRelayer === "all" ? [] : RELAYERS[selectedRelayer].addresses);
      console.log("Transaction types:", txs);
      let total = txs.reduce((sum, t) => sum + parseInt(t.count), 0);
      console.log("Total transactions:", total);
      let mapped = txs.map(t => {
        let percentage = total > 0 ? (parseInt(t.count) / total) * 100 : 0;
        console.log(`Type: ${t.type}, Count: ${t.count}, Percentage: ${percentage}`);
        return {
          id: t.type.charAt(0).toUpperCase() + t.type.slice(1),
          label: t.type.charAt(0).toUpperCase() + t.type.slice(1),
          value: Math.round(percentage * 10) / 10,
          color: 'var(--foreground)',
        }
      });
      setData(mapped);
      setLoading(false);
    }
    fetchData();
  }, [selectedRelayer]);

  const pieProps = {
    margin: { top: 10, right: 10, bottom: 10, left: 10 },
    innerRadius: 0.75,
    padAngle: 0,
    cornerRadius: 0,
    colors: { datum: 'data.color' },
    borderWidth: 0,
    enableArcLabels: false,
    enableArcLinkLabels: false,
    startAngle: 0,
    endAngle: 360,
    sortByValue: false,
  }

  const donutData = (d: any) => [
    { id: d.label, label: d.label, value: d.value, color: d.color },
    { id: 'Rest', label: 'Rest', value: 100 - d.value, color: 'var(--foreground-200)' },
  ]

  return (
    <Card>
      <CardHeader className="pb-4 border-b">
        <CardTitle className="text-xl font-semibold flex justify-between items-center">
          Transaction Types
          <InfoTooltip info="Distribution of different types of relaying transactions (PacketReceive, PacketAcknowledgement, PacketTimeout) performed by the selected relayer." />
        </CardTitle>
      </CardHeader>
      <CardContent>
        {loading ? <LoadingAnimate className="min-h-80" /> : <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            justifyContent: 'center',
            alignItems: 'center',
            borderRadius: '12px',
            padding: '20px',
            gap: '30px',
          }}
        >
          {data.map(d => (
            <div key={d.id} style={{ textAlign: 'center' }}>
              <div style={{ width: 120, height: 120, margin: '0 auto' }}>
                <ResponsivePie
                  data={donutData(d)}
                  {...pieProps}
                  layers={['arcs', ({ centerX, centerY }) => (
                    <text
                      x={centerX}
                      y={centerY}
                      textAnchor="middle"
                      dominantBaseline="central"
                      style={{ fontSize: '15px', fontWeight: 'bold', fill: 'var(--foreground)' }}
                    >
                      {d.value}%
                    </text>
                  )]}
                />
              </div>
              <div style={{ marginTop: 8, fontSize: 14, fontWeight: 500 }}>{d.label}</div>
            </div>
          ))}
        </div>}
      </CardContent>
    </Card>
  )
}