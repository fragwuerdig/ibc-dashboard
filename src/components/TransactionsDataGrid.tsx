import { useEffect, useRef, useState } from "react"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } from "@/components/ui/select"
import { Button } from "@/components/ui/button"
import { motion } from "framer-motion"
import { fetchTransactions, type TransactionResponse } from "@/lib/queries"
import { appendUnique, dateRangeToTimestamps, ellipsizeTxId } from "@/lib/utils"
import LoadingAnimate from "./LoadingAnimate"
import { DateRangePicker } from "./DateRangePicker"
import { CHAINS, RELAYERS } from "@/lib/config"
import { useSelectedRelayer } from "@/providers/SelectedRelayerProvider"
import { InfoTooltip } from "./InfoTooltip"
import OpenPacketButton from "./OpenPacketButton"

const SELECTABLE_CHAINS = [
  'columbus-5',
  'osmosis-1',
  'axelar-dojo-1',
  'noble-1',
]

/** A leg is one packet message: the transaction it landed in, plus which one. */
const legKey = (row: TransactionResponse) =>
  `${row.chain_id}|${row.tx}|${row.tx_type}|${row.sequence}`

export default function TransactionsDataGrid() {
  
  const [pageSize, _setPageSize] = useState(10)
  const [page, setPage] = useState(0)
  const [fetchPage, setFetchPage] = useState(0)
  const [fetchMore, setFetchMore] = useState(0)

  const [dateRange, setDateRange] = useState<{ from?: Date; to?: Date }>({})
  
  const [chain, setChain] = useState<string | undefined>(undefined)
  
  const [loading, setLoading] = useState(false)
  
  const [transactions, setTransactions] = useState<TransactionResponse[]>([]);

  const {selectedRelayer} = useSelectedRelayer();

  // Only the newest request may write -- see TransfersDataGrid for why.
  const latestRequest = useRef(0);

  useEffect(() => {
    const request = (latestRequest.current += 1);
    setLoading(true);
    async function loadData() {
      let timeRange = undefined;
      if (dateRange && dateRange.from && dateRange.to) {
        timeRange = dateRangeToTimestamps({ from: dateRange.from as Date, to: dateRange.to as Date });
      } 
      const data = await fetchTransactions(100, fetchPage, timeRange, chain, selectedRelayer === "all" ? [] : RELAYERS[selectedRelayer].addresses);
      if (latestRequest.current !== request) return;
      setTransactions(prev => appendUnique(prev, data, legKey));
      setLoading(false);
      setFetchPage(fetchPage + 1);
    }
    loadData();
  }, [fetchMore]);

  useEffect(() => {
    async function resetAndLoad() {
      setLoading(true);
      setFetchPage(0);
      setDateRange({});
      setLoading(true);
      setTransactions([]);
      setFetchMore(fetchMore + 1);
      await new Promise(resolve => setTimeout(resolve, 500)); // wait for data to load
    }
    resetAndLoad();
  }, [selectedRelayer]);

  const handleFetchMore = () => {
    setFetchMore(fetchMore + 1);
  }

  const handleDateRangeSelected = async (range: { from?: Date; to?: Date }) => {
    setDateRange(range);
    setFetchPage(0);
    setLoading(true);
    setTransactions([]);
    await new Promise(resolve => setTimeout(resolve, 500)); // wait for data to load
    setFetchMore(fetchMore + 1);
  }

  const handleChainSelected = async (chain: string | undefined) => {
    setChain(chain);
    setFetchPage(0);
    setLoading(true);
    setTransactions([]);
    await new Promise(resolve => setTimeout(resolve, 500)); // wait for data to load
    setFetchMore(fetchMore + 1);
  }

  const handleReset = async () => {
    setChain(undefined);
    setFetchPage(0);
    setDateRange({});
    setLoading(true);
    setTransactions([]);
    setFetchMore(fetchMore + 1);
    await new Promise(resolve => setTimeout(resolve, 500)); // wait for data to load
  }

  return (
    <div className="w-full">
      <Card className="shadow-md transition-colors">
        <CardHeader className="pb-4 border-b">
          <CardTitle className="text-xl font-semibold flex justify-between items-center">
            IBC Transactions
            <InfoTooltip info="Show and filter all (indexed) relaying transactions that have been performed by the selected relayer. This includes PacketReceive, PacketAcknowledgement, and PacketTimeout messages." />
          </CardTitle>
          <div className="flex flex-wrap gap-2 mt-3">
            <DateRangePicker onSelect={handleDateRangeSelected}/>

            {/* Chain Selector */}
            <Select value={chain ? chain : ""} onValueChange={(value) => handleChainSelected(value)}>
              <SelectTrigger className="w-[160px]">
                <SelectValue placeholder="Chain" />
              </SelectTrigger>
              <SelectContent>
                {SELECTABLE_CHAINS.map((chain) => (
                  <SelectItem key={chain} value={chain}>
                    {CHAINS[chain]?.name || chain}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>

            <Button
              onClick={handleReset}
              variant="outline"
            >
              Reset
            </Button>
          </div>
        </CardHeader>

        <CardContent className="p-0">
          <motion.div initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.3 }}>
            {loading ? <LoadingAnimate className="min-h-80" /> : <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="pl-6">Tx</TableHead>
                  <TableHead>Type</TableHead>
                  <TableHead>Chain</TableHead>
                  <TableHead>Concluded (UTC)</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {
                  transactions
                    .slice(page * pageSize, (page + 1) * pageSize)
                    .map((tx, i) => {
                      return (
                        <TableRow key={i}>
                          <TableCell className="pl-6">
                            <div className="flex flex-row gap-1 items-center">
                              <OpenPacketButton
                                chain={tx.chain_id}
                                // An acknowledge or timeout leg is observed on the
                                // source chain, a receive on the destination. Passing
                                // the end this row actually saw lets the server do the
                                // topology lookup instead of the grid.
                                channel={tx.tx_type === 'receive' ? tx.dest_channel : tx.src_channel}
                                sequence={tx.sequence}
                              />
                              <p>{ellipsizeTxId(tx.tx)}</p>
                              
                            </div>
                            
                          </TableCell>
                          <TableCell>{tx.tx_type.charAt(0).toUpperCase() + tx.tx_type.slice(1)}</TableCell>
                          <TableCell>{tx.chain_id}</TableCell>
                          <TableCell>{tx.time ? new Date(tx.time).toLocaleString() : "-"}</TableCell>
                        </TableRow>
                      );
                    })
                }
              </TableBody>
            </Table>}
          </motion.div>
        </CardContent>

        <div className="p-4 flex justify-end items-center gap-2 border-t">
          <Button onClick={() => setPage(Math.max(page - 1, 0))} variant="outline" size="sm">Prev</Button>
          <span className="text-sm">Page {page + 1} / {Math.ceil(transactions.length / pageSize)}</span>
          <Button onClick={() => setPage(Math.min(page + 1, Math.ceil(transactions.length / pageSize) - 1))} variant="outline" size="sm">Next</Button>
          <Button onClick={handleFetchMore} variant="secondary" size="sm">Load More</Button>
        </div>
      </Card>
    </div>
  )
}