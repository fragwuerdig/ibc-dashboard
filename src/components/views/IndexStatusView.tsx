import { useCallback, useEffect, useState } from "react"
import { motion } from "framer-motion"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { InfoTooltip } from "../InfoTooltip"
import LoadingAnimate from "../LoadingAnimate"
import IndexStatusCard from "../IndexStatusCard"
import { fetchIndexStatus, type ChainIndexStatus } from "@/lib/queries"

const REFRESH_MS = 15_000

export default function IndexStatusView() {
  const [chains, setChains] = useState<ChainIndexStatus[]>([])
  // Only the first load blocks; refreshes update in place so the view does not
  // flash back to a spinner every fifteen seconds.
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async () => {
    try {
      setChains(await fetchIndexStatus())
      setError(null)
    } catch {
      setError("Could not reach the indexer.")
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    load()
    const timer = setInterval(load, REFRESH_MS)
    return () => clearInterval(timer)
  }, [load])

  return (
    <div className="w-full pt-5 flex flex-col gap-5">
      <Card className="shadow-md transition-colors">
        <CardHeader className="pb-4 border-b">
          <CardTitle className="text-xl font-semibold flex justify-between items-center">
            Index Status
            <InfoTooltip info="How far each chain has been indexed. The indexer walks every chain from the earliest block its node still retains up to the current head, then follows the head. A chain still catching up shows partial data in the other views — and a transfer only appears once both of its chains have been indexed over the same period." />
          </CardTitle>
          <p className="text-sm text-muted-foreground mt-1">
            Refreshes every {REFRESH_MS / 1000} seconds.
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
