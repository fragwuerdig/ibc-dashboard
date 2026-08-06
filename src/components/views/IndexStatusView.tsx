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
            <InfoTooltip info="How far each chain has been indexed. Each chain has two components that catch up separately. Chain capture reads the node and archives every IBC transaction, working from the earliest block the node still retains up to the current head. Cache build then rebuilds the tables this dashboard reads, following behind capture at its own pace.

A chain can be fully captured while its cache is still building — the data is safe, but the other views are still filling in. A transfer only appears once both of its chains have been derived over the same period.

Progress is written one committed window at a time, so a catching-up chain's timestamp updates far less often than this page does." />
          </CardTitle>
          <p className="text-sm text-muted-foreground mt-1">
            This page reloads every {REFRESH_MS / 1000} seconds. Each component's
            own timestamp only moves when it commits a batch of blocks, so it can
            lag by minutes while a chain is catching up.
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
