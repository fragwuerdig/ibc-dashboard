import React from 'react';
import { RelayerSelector } from '../RelayerSelector';
import { FeeSummaryCard } from '../FeeSummaryCard';
import { FeesByChain } from '../FeesByChain';
import { BinnedFees } from '../BinnedFees';
import { fetchFeeTotals, type FeeTotalResponse } from '@/lib/queries';
import { useSelectedRelayer } from '@/providers/SelectedRelayerProvider';
import { RELAYERS } from '@/lib/config';

const RelayFeesView: React.FC = () => {
    const [totals, setTotals] = React.useState<FeeTotalResponse[]>([]);
    const [loading, setLoading] = React.useState(false);

    const { selectedRelayer } = useSelectedRelayer();

    // The summary and the per-chain breakdown are two views of one response,
    // so it is fetched once here rather than twice in the children.
    React.useEffect(() => {
        setLoading(true);
        const addresses = selectedRelayer === 'all' ? [] : RELAYERS[selectedRelayer].addresses;
        async function loadTotals() {
            const data = await fetchFeeTotals(addresses);
            setTotals(data);
            setLoading(false);
        }
        loadTotals();
    }, [selectedRelayer]);

    return (
        <div className="w-full pt-5 flex flex-col gap-5">
            <div className="w-full">
                <RelayerSelector />
            </div>
            <div className="w-full flex flex-col lg:flex-row gap-5">
                <div className="flex-1">
                    <FeeSummaryCard totals={totals} loading={loading} />
                </div>
                <div className="flex-1">
                    <FeesByChain totals={totals} loading={loading} />
                </div>
            </div>
            <BinnedFees />
        </div>
    );
};

export default RelayFeesView;
