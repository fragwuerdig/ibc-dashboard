import { createContext, useContext, useState, type ReactNode } from 'react';

type SelectedRelayerContextType = {
    selectedRelayer: string;
    setSelectedRelayer: (relayer: string) => void;
};

const SelectedRelayerContext = createContext<SelectedRelayerContextType | undefined>(undefined);

export const SelectedRelayerProvider = ({ children }: { children: ReactNode }) => {
    const [selectedRelayer, setSelectedRelayer] = useState<string>("all");

    return (
        <SelectedRelayerContext.Provider value={{ selectedRelayer, setSelectedRelayer }}>
            {children}
        </SelectedRelayerContext.Provider>
    );
};

export const useSelectedRelayer = (): SelectedRelayerContextType => {
    const context = useContext(SelectedRelayerContext);
    if (!context) {
        throw new Error('useSelectedRelayer must be used within a SelectedRelayerProvider');
    }
    return context;
};