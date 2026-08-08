import React from 'react';
import TransactionsDataGrid from '../TransactionsDataGrid';
import { BinnedTransactions } from '../BinnedTransactions';
import TransactionTypesPies from '../TransactionTypesPies';
import { RelayerSelector } from '../RelayerSelector';

const RelayTxsView: React.FC = () => {
    return (
        <div className='w-full pt-5 flex flex-col gap-5'>
            <div className='w-full'>
                <RelayerSelector />
            </div>
            <div className='w-full flex flex-col lg:flex-row gap-5'>
                <div className='lg:flex-3'>
                    <BinnedTransactions />
                </div>
                <div className='lg:flex-1'>
                    <TransactionTypesPies />
                </div>
            </div>
            
            <TransactionsDataGrid />   
        </div>
    );
};

export default RelayTxsView;