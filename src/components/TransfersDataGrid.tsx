import { use, useEffect, useState } from "react"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { Input } from "@/components/ui/input"
import { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } from "@/components/ui/select"
import { Button } from "@/components/ui/button"
import { Calendar } from "lucide-react"
import { motion } from "framer-motion"
import { fetchTransfers, type TransferResponse } from "@/lib/queries"
import { coinConfigForDenom, dateRangeToTimestamps, ellipsizeTxId, formatNumber } from "@/lib/utils"
import LoadingAnimate from "./LoadingAnimate"
import { DateRangePicker } from "./DateRangePicker"
import { set } from "date-fns"
import { CHAINS } from "@/lib/config"
import InfoTooltip from "./InfoTooltip"
import NavigateExplorerButton from "./NavigateExplorerButton"

const SELECTABLE_CHAINS = [
  'columbus-5',
  'osmosis-1',
]

export default function TransactionsDataGrid() {
  
  const [pageSize, setPageSize] = useState(10)
  const [page, setPage] = useState(0)
  const [fetchPage, setFetchPage] = useState(0)
  const [fetchMore, setFetchMore] = useState(0)

  const [dateRange, setDateRange] = useState<{ from?: Date; to?: Date }>({})
  
  const [fromChain, setFromChain] = useState<string | undefined>(undefined)
  const [toChain, setToChain] = useState<string | undefined>(undefined)
  
  const [search, setSearch] = useState("")
  const [loading, setLoading] = useState(false)
  
  const [transactions, setTransactions] = useState<TransferResponse[]>([]);

  useEffect(() => {
    setLoading(true);
    async function loadData() {
      let timeRange = undefined;
      if (dateRange && dateRange.from && dateRange.to) {
        timeRange = dateRangeToTimestamps({ from: dateRange.from as Date, to: dateRange.to as Date });
      } 
      
      const data = await fetchTransfers(100, fetchPage, timeRange, fromChain, toChain);
      
      setTransactions(prev => [...prev, ...data]);
      setLoading(false);
      setFetchPage(fetchPage + 1);
    }
    loadData();
  }, [fetchMore]);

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

  const handleChainSelected = async (from: string | undefined, to: string | undefined) => {
    setFromChain(from);
    setToChain(to);
    setFetchPage(0);
    setLoading(true);
    setTransactions([]);
    await new Promise(resolve => setTimeout(resolve, 500)); // wait for data to load
    setFetchMore(fetchMore + 1);
  }

  const handleReset = async () => {
    setFromChain(undefined);
    setToChain(undefined);
    setSearch("");
    setFetchPage(0);
    setDateRange({});
    setLoading(true);
    setTransactions([]);
    setFetchMore(fetchMore + 1);
    await new Promise(resolve => setTimeout(resolve, 500)); // wait for data to load
  }

  return (
    <div className="min-h-screen w-full transition-colors duration-300">
      <Card className="shadow-md transition-colors">
        <CardHeader className="pb-4 border-b">
          <CardTitle className="text-xl font-semibold flex justify-between items-center">
            IBC Transfers
            <InfoTooltip info="Show and filter all (indexed) transfer requests initiated by users on the selected chains. Theses transfer requests have been carried out by relayers through performing relay transactions like PacketReceive, PacketAcknowledgement, and PacketTimeout messages." />
          </CardTitle>
          <div className="flex flex-wrap gap-2 mt-3">
            <DateRangePicker onSelect={handleDateRangeSelected}/>

            {/* From Chain Selector */}
            <Select value={fromChain ? fromChain : ""} onValueChange={(value) => handleChainSelected(value, toChain)}>
              <SelectTrigger className="w-[160px]">
                <SelectValue placeholder="From Chain" />
              </SelectTrigger>
              <SelectContent>
                {SELECTABLE_CHAINS.map((chain) => (
                  <SelectItem key={chain} value={chain}>
                    {CHAINS[chain]?.name || chain}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>

            {/* To Chain Selector */}
            <Select value={toChain ? toChain : ""} onValueChange={(value) => handleChainSelected(fromChain, value)}>
              <SelectTrigger className="w-[160px]">
                <SelectValue placeholder="To Chain" />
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
                  <TableHead className="pl-6">Coin</TableHead>
                  <TableHead>Amount</TableHead>
                  <TableHead>Init TX</TableHead>
                  <TableHead>From Chain</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>To Chain</TableHead>
                  <TableHead>Concluded (UTC)</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {
                  transactions
                    .slice(page * pageSize, (page + 1) * pageSize)
                    .map((tx, i) => {
                    
                      const isSuccess = tx.result_type === "acknowledged";
                      const color = isSuccess ? "bg-green-500" : "bg-amber-500";
                      const hint = isSuccess ? "Success" : "Timed out";
                      const coinCfg = coinConfigForDenom(tx.denom);

                      return (
                        <TableRow key={i}>
                          <TableCell className="pl-6">
                            <div className="flex flex-row items-center gap-2">
                              <img src={coinCfg?.icon} alt={coinCfg?.symbol} className="w-5 h-5 rounded-full" />
                              <p className="font-semibold">{coinCfg?.symbol}</p>
                            </div>
                          </TableCell>
                          <TableCell>{formatNumber(Number(tx.amount), coinCfg.decimals)}</TableCell>
                          <TableCell>
                            <div className="flex flex-row gap-1 items-center">
                              <NavigateExplorerButton tx={tx.from_tx || ""} chain={tx.from_chain} />
                              <p>{ellipsizeTxId(tx.from_tx)}</p>
                            </div>
                          </TableCell>
                          <TableCell>{tx.from_chain}</TableCell>
                          <TableCell className="font-mono text-sm">
                            <div
                              title={hint}
                              className={`w-3 h-3 rounded-full ${color} inline-block`}
                            />
                          </TableCell>
                          <TableCell>{tx.to_chain}</TableCell>
                          <TableCell>{tx.completed ? new Date(tx.completed).toLocaleString() : "-"}</TableCell>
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