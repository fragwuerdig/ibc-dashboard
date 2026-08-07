import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { fetchDenoms, type DenomMetaResponse } from '@/lib/queries';

/** Denomination as the registry names it, to its metadata. */
export type DenomRegistry = ReadonlyMap<string, DenomMetaResponse>;

const EMPTY: DenomRegistry = new Map();

const DenomRegistryContext = createContext<DenomRegistry>(EMPTY);

/**
 * Decimals for the denominations packets carry, fetched once.
 *
 * Amounts are stored in base units and cannot be displayed without knowing how
 * many of them make a whole token. The curated list covers what relayers pay
 * fees in; transfers carry hundreds more, and the denomination's shape does not
 * reliably say -- `inj` is 18 with no prefix and `basecro` is 8, where the
 * micro convention would say 6.
 *
 * A failed fetch leaves the map empty rather than falling back to a guess.
 * Amounts then render in base units, which is unhelpful but never wrong.
 */
export const DenomRegistryProvider = ({ children }: { children: ReactNode }) => {
    const [registry, setRegistry] = useState<DenomRegistry>(EMPTY);

    useEffect(() => {
        let cancelled = false;
        fetchDenoms()
            .then((rows) => {
                if (cancelled) return;
                setRegistry(new Map(rows.map((row) => [row.denom, row])));
            })
            .catch(() => {
                // Nothing to do and nothing to say: the amounts degrade to base
                // units on their own, which is the honest presentation.
            });
        return () => {
            cancelled = true;
        };
    }, []);

    return (
        <DenomRegistryContext.Provider value={registry}>{children}</DenomRegistryContext.Provider>
    );
};

export const useDenomRegistry = (): DenomRegistry => useContext(DenomRegistryContext);
