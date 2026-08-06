import { motion } from "framer-motion"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { InfoTooltip } from "../InfoTooltip"
import LoadingAnimate from "../LoadingAnimate"
import IndexStatusCard from "../IndexStatusCard"
import { REFRESH_MS, useIndexStatus } from "@/providers/IndexStatusProvider"

export default function IndexStatusView() {
  // Polling lives in the provider so the header warning and this view share a
  // single /status request.
  const { chains, loading, error } = useIndexStatus()

  return (
    <div className="w-full pt-5 flex flex-col gap-5">
      <Card className="shadow-md transition-colors">
        <CardHeader className="pb-4 border-b">
          <CardTitle className="text-xl font-semibold flex justify-between items-center">
            Index Status
            <InfoTooltip info="How far each chain has been indexed. The indexer walks every chain from the earliest block its node still retains up to the current head, then follows the head. A chain still catching up shows partial data in the other views — and a transfer only appears once both of its chains have been indexed over the same period.

Progress is written one committed window of blocks at a time, so a backfilling chain's timestamp updates far less often than this page does. A chain that is following head reports in every few seconds." />
          </CardTitle>
          <p className="text-sm text-muted-foreground mt-1">
            This page reloads every {REFRESH_MS / 1000} seconds. Each chain's own
            timestamp only moves when the indexer commits a batch of blocks, so it
            can lag by minutes while a chain is backfilling.
          </p>
        </CardHeader>

        <CardContent className="p-0">
          {loading ? (
            <LoadingAnimate className="min-h-80" />
          ) : error ? (
            <p className="p-6 text-sm text-muted-foreground">{error}</p>
          ) : chains.length === 0 ? (
            <p className="p-6 text-sm text-muted-foreground">
              No chains are being indexed yet.
            </p>
          ) : (
            <motion.div
              initial={{ opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.3 }}
            >
              {chains.map((chain) => (
                <IndexStatusCard key={chain.chain_id} status={chain} />
              ))}
            </motion.div>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
