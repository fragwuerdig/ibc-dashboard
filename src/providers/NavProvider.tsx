import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { DEFAULT_ROUTE, parseRoute, routeToPath, type Route } from '@/lib/routes';

type NavItem = {
    key: string;
    name: string;
};

type NavContextType = {
    selectableNavItems: NavItem[];
    /** The highlighted tab, or undefined on a page that is not a tab. */
    selectedNavItem: NavItem | undefined;
    route: Route;
    setSelectedNavKey: (key: string) => void;
    navigate: (route: Route) => void;
    /** Rewrites the current URL without adding a history entry. */
    replace: (route: Route) => void;
    /** True when there is somewhere in this app's history to go back to. */
    canGoBack: boolean;
    back: () => void;
};

const NavContext = createContext<NavContextType | undefined>(undefined);

const DEFAULT_NAV_ITEMS: NavItem[] = [
    { key: 'transfers', name: 'IBC Transfers' },
    { key: 'transactions', name: 'Transactions' },
    { key: 'fees', name: 'Relaying Fees' },
    { key: 'status', name: 'Index Status' },
];

export const NavProvider = ({ children }: { children: ReactNode }) => {
    const [selectableNavItems] = useState<NavItem[]>(DEFAULT_NAV_ITEMS);
    const [route, setRoute] = useState<Route>(() => parseRoute(window.location.pathname));
    // Back is only offered for history this app created. The browser cannot say
    // whether the previous entry belongs to us, so depth is counted instead --
    // leaving the site by "back" would be a worse surprise than no button.
    const [depth, setDepth] = useState(0);

    useEffect(() => {
        const onPopState = () => {
            setRoute(parseRoute(window.location.pathname));
            setDepth((current) => Math.max(0, current - 1));
        };
        window.addEventListener('popstate', onPopState);
        return () => window.removeEventListener('popstate', onPopState);
    }, []);

    const navigate = useCallback((next: Route) => {
        window.history.pushState(null, '', routeToPath(next));
        setRoute(next);
        setDepth((current) => current + 1);
        window.scrollTo(0, 0);
    }, []);

    const replace = useCallback((next: Route) => {
        window.history.replaceState(null, '', routeToPath(next));
        setRoute(next);
    }, []);

    const setSelectedNavKey = useCallback(
        (key: string) => navigate({ kind: 'tab', key }),
        [navigate],
    );

    const back = useCallback(() => {
        if (depth > 0) window.history.back();
        else navigate(DEFAULT_ROUTE);
    }, [depth, navigate]);

    const selectedNavItem =
        route.kind === 'tab'
            ? selectableNavItems.find((item) => item.key === route.key)
            : undefined;

    return (
        <NavContext.Provider
            value={{
                selectableNavItems,
                selectedNavItem,
                route,
                setSelectedNavKey,
                navigate,
                replace,
                canGoBack: depth > 0,
                back,
            }}
        >
            {children}
        </NavContext.Provider>
    );
};

export const useNav = (): NavContextType => {
    const context = useContext(NavContext);
    if (!context) {
        throw new Error('useNav must be used within a NavProvider');
    }
    return context;
};
