import React from 'react';
import { Button } from './ui/button';
import { CHAINS } from '@/lib/config';

interface NavigateExplorerButtonProps {
    tx: string;
    chain: string;
}

const NavigateExplorerButton: React.FC<NavigateExplorerButtonProps> = ({ tx, chain }) => {
    const handleClick = () => {
        const explorerUrlBase = CHAINS[chain]?.explorerUrlTxLookup;
        if (explorerUrlBase) {
            const url = `${explorerUrlBase}${tx}`;
            window.open(url, '_blank', 'noopener,noreferrer');
        } else {
            console.error(`Explorer URL not found for chain: ${chain}`);
        }
    };

    return (
        <Button
            onClick={handleClick}
            style={{ padding: '0', fontSize: '0.6rem', minWidth: 'unset', height: '16px', width: '16px' }}
        >
            <svg width="6" height="6" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path d="M4 8h8M8 4l4 4-4 4" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>
            </svg>
        </Button>
    );
};

export default NavigateExplorerButton;