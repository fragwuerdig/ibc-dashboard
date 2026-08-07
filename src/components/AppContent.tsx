import React from 'react';
import { useNav } from '@/providers/NavProvider';
import RelayTxsView from './views/RelayTxsView';
import TransfersView from './views/TransfersView';
import IndexStatusView from './views/IndexStatusView';
import RelayFeesView from './views/RelayFeesView';
import PacketCycleView from './views/PacketCycleView';


const ROUTED_COMPONENTS: Record<string, React.FC> = {
    transfers: TransfersView,
    transactions: RelayTxsView,
    fees: RelayFeesView,
    status: IndexStatusView,
};

const AppContent: React.FC = () => {
    const { route } = useNav();

    if (route.kind === 'packet') {
        return (
            <PacketCycleView
                chain={route.chain}
                channel={route.channel}
                sequence={route.sequence}
            />
        );
    }

    const Component = ROUTED_COMPONENTS[route.key];
    return Component ? <Component /> : null;
};

export default AppContent;
