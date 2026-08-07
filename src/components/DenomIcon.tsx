import React, { useState } from 'react';
import { coinConfigForDenom } from '@/lib/utils';

type Props = {
    denom: string;
    /** Passed rather than read from context so this stays usable in a row that
     *  has already resolved the config it renders alongside. */
    registry?: ReadonlyMap<string, { symbol: string; decimals: number }>;
    className?: string;
};

/**
 * The avatar for a denomination, or a question mark when there is none.
 *
 * Most denominations crossing these channels are not curated -- ubbn, ubld and
 * dozens of others -- and rendering an `<img>` for an icon that does not exist
 * leaves the browser's broken-image glyph, which reads as a bug rather than as
 * "this token is unknown to the dashboard".
 *
 * The load handler covers the other case: a curated denomination whose file has
 * been renamed or removed. Failing to the same placeholder keeps a missing
 * asset from ever showing as breakage.
 */
export const DenomIcon: React.FC<Props> = ({ denom, registry, className = 'w-5 h-5' }) => {
    const coin = coinConfigForDenom(denom, registry);
    const [failed, setFailed] = useState(false);

    if (!coin.icon || failed) {
        return (
            <span
                title={`No icon for ${coin.symbol}`}
                aria-label={coin.symbol}
                className={`${className} rounded-full bg-muted text-muted-foreground inline-flex items-center justify-center text-[0.6rem] font-semibold shrink-0 select-none`}
            >
                ?
            </span>
        );
    }

    return (
        <img
            src={coin.icon}
            alt={coin.symbol}
            onError={() => setFailed(true)}
            className={`${className} rounded-full object-contain shrink-0`}
        />
    );
};

export default DenomIcon;
