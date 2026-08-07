import React from 'react';
import { CHAINS, relayerForAddress } from '@/lib/config';
import { BASE_UNITS_HINT, coinConfigForDenom, ellipsizeTxId, formatCoinValue } from '@/lib/utils';
import { useDenomRegistry } from '@/providers/DenomRegistryProvider';
import type { PacketHop as Hop } from '@/lib/queries';

const HOP_TITLE: Record<Hop['kind'], string> = {
    transfer: 'Transfer',
    receive: 'Receive Packet',
    acknowledge: 'Acknowledge Packet',
    timeout: 'Timeout Packet',
};

/** Who pays, which is not the same party on every hop. */
const HOP_PAYER: Record<Hop['kind'], string> = {
    transfer: 'Sender',
    receive: 'Relayer',
    acknowledge: 'Relayer',
    timeout: 'Relayer',
};

const STATE_LABEL: Record<Hop['state'], string> = {
    present: '',
    pending: 'Pending',
    not_indexed: 'Not indexed',
    not_applicable: 'Not applicable',
};

function Field({ label, children }: { label: string; children: React.ReactNode }) {
    return (
        <div className="flex flex-col gap-0.5 min-w-0">
            <span className="text-xs uppercase tracking-wide text-muted-foreground">{label}</span>
            <span className="text-sm break-all">{children}</span>
        </div>
    );
}

function Fee({ fee }: { fee: Hop['fee'] }) {
    const denoms = useDenomRegistry();
    // Null and empty are different answers: nothing recorded versus a fee of
    // zero, which Noble genuinely emits.
    if (fee === null) return <span className="text-muted-foreground">not recorded</span>;
    if (fee.length === 0) return <span>0</span>;

    return (
        <span className="flex flex-row flex-wrap gap-x-2">
            {fee.map((coin) => {
                const config = coinConfigForDenom(coin.denom, denoms);
                const value = formatCoinValue(Number(coin.amount), config);
                return (
                    <span
                        key={coin.denom}
                        className="font-mono"
                        title={value.baseUnits ? BASE_UNITS_HINT : undefined}
                    >
                        {value.text}{' '}
                        <span className="font-sans">
                            {config.symbol}
                            {value.baseUnits ? <span className="text-muted-foreground"> base</span> : null}
                        </span>
                    </span>
                );
            })}
        </span>
    );
}

function Signer({ hop }: { hop: Hop }) {
    const relayer = relayerForAddress(hop.signer);

    if (!hop.signer) return <span className="text-muted-foreground">-</span>;
    if (!relayer) return <span className="font-mono text-xs">{hop.signer}</span>;

    return (
        <span className="flex flex-row items-center gap-2">
            <img
                src={relayer.icon}
                alt={relayer.name}
                className="h-5 w-5 rounded-full object-cover shrink-0"
            />
            <span>{relayer.name}</span>
        </span>
    );
}

export const PacketHop: React.FC<{ hop: Hop; index: number }> = ({ hop, index }) => {
    const chain = hop.chainId ? CHAINS[hop.chainId] : undefined;
    const explorerBase = hop.chainId ? CHAINS[hop.chainId]?.explorerUrlTxLookup : undefined;
    const absent = hop.state !== 'present';

    return (
        <div className={`flex flex-row gap-4 py-5 ${absent ? 'opacity-60' : ''}`}>
            <div className="flex flex-col items-center shrink-0">
                <div className="flex h-7 w-7 items-center justify-center rounded-full border text-xs font-semibold">
                    {index}
                </div>
            </div>

            <div className="flex-1 min-w-0 flex flex-col gap-3">
                <div className="flex flex-row items-center gap-3 flex-wrap">
                    {chain ? (
                        <img
                            src={chain.icon}
                            alt={chain.name}
                            className="h-6 w-6 object-contain rounded-full shrink-0"
                        />
                    ) : null}
                    <span className="font-semibold">{HOP_TITLE[hop.kind]}</span>
                    <span className="text-sm text-muted-foreground">
                        {chain?.name ?? hop.chainId ?? 'unknown chain'}
                    </span>
                    {absent ? (
                        <span className="text-xs rounded-full border px-2 py-0.5 text-muted-foreground">
                            {STATE_LABEL[hop.state]}
                        </span>
                    ) : null}
                </div>

                {absent ? (
                    <p className="text-sm text-muted-foreground">{hop.reason}</p>
                ) : (
                    <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
                        <Field label="Transaction">
                            {explorerBase && hop.txHash ? (
                                <a
                                    className="font-mono text-xs underline underline-offset-2 hover:no-underline"
                                    href={`${explorerBase}${hop.txHash}`}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                >
                                    {ellipsizeTxId(hop.txHash)}
                                </a>
                            ) : (
                                <span className="font-mono text-xs">{ellipsizeTxId(hop.txHash)}</span>
                            )}
                        </Field>
                        <Field label={HOP_PAYER[hop.kind]}>
                            <Signer hop={hop} />
                        </Field>
                        <Field label="Fee paid">
                            <Fee fee={hop.fee} />
                        </Field>
                        <Field label="Channel">
                            <span className="font-mono text-xs">
                                {hop.port}/{hop.channel}
                            </span>
                        </Field>
                    </div>
                )}

                {hop.time ? (
                    <span className="text-xs text-muted-foreground">
                        {new Date(hop.time).toLocaleString()}
                    </span>
                ) : null}
            </div>
        </div>
    );
};

export default PacketHop;
