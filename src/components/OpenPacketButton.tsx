import React from 'react';
import { Button } from './ui/button';
import { useNav } from '@/providers/NavProvider';

interface OpenPacketButtonProps {
    /** Either end of the packet's channel pair -- the server resolves the rest. */
    chain: string;
    channel: string;
    sequence: string;
}

/**
 * Opens a row's packet page.
 *
 * This used to jump straight to a block explorer, which could only ever show
 * the one hop the row happened to be. The explorer links now live on the packet
 * page, one per hop, so the row leads to the whole story rather than a quarter
 * of it.
 */
const OpenPacketButton: React.FC<OpenPacketButtonProps> = ({ chain, channel, sequence }) => {
    const { navigate } = useNav();

    return (
        <Button
            title="Show the full transfer cycle"
            aria-label="Show the full transfer cycle"
            onClick={() => navigate({ kind: 'packet', chain, channel, sequence })}
            style={{ padding: '0', fontSize: '0.6rem', minWidth: 'unset', height: '16px', width: '16px' }}
        >
            <svg width="6" height="6" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                <path d="M4 8h8M8 4l4 4-4 4" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"/>
            </svg>
        </Button>
    );
};

export default OpenPacketButton;
