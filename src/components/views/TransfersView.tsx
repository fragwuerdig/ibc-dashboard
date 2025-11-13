import React from 'react';
import TransfersDataGrid from '../TransfersDataGrid';

const TransfersView: React.FC = () => {
    return (
        <div className='w-full pt-5 flex flex-col gap-5'>
            <TransfersDataGrid />   
        </div>
    );
};

export default TransfersView;