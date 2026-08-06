import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { fetchIndexStatus, type ChainIndexStatus } from '@/lib/queries';

export const REFRESH_MS = 15_000;

type IndexStatusContextType = {
    chains: ChainIndexStatus[];
    /** True only until the first load settles; refreshes update in place. */
    loading: boolean;
    error: string | null;
};

const IndexStatusContext = createContext<IndexStatusContextType | undefined>(undefined);

export const IndexStatusProvider = ({ children }: { children: ReactNode }) => {
    const [chains, setChains] = useState<ChainIndexStatus[]>([]);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);

    const load = useCallback(async () => {
        try {
            setChains(await fetchIndexStatus());
            setError(null);
        } catch {
            setError('Could not reach the indexer.');
        } finally {
            setLoading(false);
        }
    }, []);

    useEffect(() => {
        load();
        const timer = setInterval(load, REFRESH_MS);
        return () => clearInterval(timer);
    }, [load]);

    return (
        <IndexStatusContext.Provider value={{ chains, loading, error }}>
            {children}
        </IndexStatusContext.Provider>
    );
};

export const useIndexStatus = (): IndexStatusContextType => {
    const context = useContext(IndexStatusContext);
    if (!context) {
        throw new Error('useIndexStatus must be used within an IndexStatusProvider');
    }
    return context;
};
