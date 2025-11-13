import React from 'react';
import { useNav } from '@/providers/NavProvider';
import RelayTxsView from './views/RelayTxsView';
import TransfersView from './views/TransfersView';


const ROUTED_COMPONENTS: Record<string, React.FC> = {
    transfers: TransfersView,
    transactions: RelayTxsView,
};

const AppContent: React.FC = () => {
    const { selectedNavItem } = useNav();
    if (!selectedNavItem) {
        return null;
    }
    return ROUTED_COMPONENTS[selectedNavItem.key] ? React.createElement(ROUTED_COMPONENTS[selectedNavItem.key]) : null;
};

export default AppContent;