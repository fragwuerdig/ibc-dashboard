import { createContext, useContext, useState, type ReactNode } from 'react';

type NavItem = {
    key: string;
    name: string;
};

type NavContextType = {
    selectableNavItems: NavItem[];
    selectedNavItem: NavItem | undefined;
    setSelectedNavKey: (key: string) => void;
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
    const [selectedNavKey, setSelectedNavKey] = useState<string>(DEFAULT_NAV_ITEMS[0].key);

    const selectedNavItem = selectableNavItems.find(item => item.key === selectedNavKey);

    return (
        <NavContext.Provider value={{ selectableNavItems, selectedNavItem, setSelectedNavKey }}>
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