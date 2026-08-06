import { motion } from "framer-motion"
import { CHAINS } from "@/lib/config"
import type { ChainIndexStatus } from "@/lib/queries"

/** A chain is considered current when it sits within this many blocks of head. */
const LIVE_THRESHOLD = 500
/** Past this cursor age the indexer has stopped making progress on the chain. */
const STALLED_AFTER_SECONDS = 300

export type State = "live" | "catching-up" | "stalled" | "starting"

export function stateOf(status: ChainIndexStatus): State {
  if (status.age_seconds > STALLED_AFTER_SECONDS) return "stalled"
  if (!status.head_height || !status.floor_height) return "starting"
  return Number(status.head_height) - Number(status.last_height) <= LIVE_THRESHOLD
    ? "live"
    : "catching-up"
}

const STATE_LABEL: Record<State, string> = {
  live: "Live",
  "catching-up": "Catching up",
  stalled: "Stalled",
  starting: "Starting",
}

const STATE_DOT: Record<State, string> = {
  live: "bg-green-500",
  "catching-up": "bg-amber-500",
  stalled: "bg-red-500",
  starting: "bg-muted-foreground",
}

export function progressPercent(status: ChainIndexStatus): number {
  if (!status.head_height || !status.floor_height) return 0
  const floor = Number(status.floor_height)
  const span = Number(status.head_height) - floor
  if (span <= 0) return 100
  const done = Number(status.last_height) - floor
  return Math.max(0, Math.min(100, (done / span) * 100))
}

/** Expresses a block backlog as chain time, which reads far better than a
 *  block count. Deliberately not an ETA: throughput varies with IBC density,
 *  so predicting completion would be a guess dressed up as a number. */
export function formatBacklog(blocks: number, avgBlockSeconds: number): string {
  if (blocks <= LIVE_THRESHOLD) return "at chain head"
  const seconds = blocks * avgBlockSeconds
  const days = Math.floor(seconds / 86400)
  if (days >= 1) return `~${days.toLocaleString()} ${days === 1 ? "day" : "days"} of chain time behind`
  const hours = Math.floor(seconds / 3600)
  if (hours >= 1) return `~${hours} ${hours === 1 ? "hour" : "hours"} of chain time behind`
  return `~${Math.max(1, Math.floor(seconds / 60))} min of chain time behind`
}

/** Only a chain that is actually at head shows 100%. Rounding a chain that is
 *  still thousands of blocks behind up to "100.0%" reads as finished when it
 *  is not, so anything short of live is floored instead. */
export function formatPercent(percent: number, state: State): string {
  if (state === "live") return "100%"
  return `${(Math.floor(percent * 10) / 10).toFixed(1)}%`
}

/**
 * Time until a chain reaches head, at the rate observed over the last stretch.
 *
 * Kept deliberately coarse. Throughput swings by orders of magnitude with IBC
 * density across a chain's history, so a precise-looking figure would be
 * false confidence — the number is honest about being a projection of the
 * present, not a prediction.
 */
export function formatEta(status: ChainIndexStatus, state: State): string | null {
  if (state === "live") return null
  if (status.converging === false) return "not catching up at the current rate"
  if (status.eta_seconds === null) return "estimating…"

  const seconds = status.eta_seconds
  if (seconds < 90 * 60) return `~${Math.max(1, Math.round(seconds / 60))} min to catch up`

  const hours = seconds / 3600
  if (hours < 48) return `~${Math.round(hours)} hours to catch up`

  const days = Math.round(hours / 24)
  return `~${days} ${days === 1 ? "day" : "days"} to catch up`
}

function formatAge(seconds: number): string {
  if (seconds < 60) return `${seconds}s ago`
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`
  return `${Math.floor(seconds / 3600)}h ago`
}

export default function IndexStatusCard({ status }: { status: ChainIndexStatus }) {
  const chain = CHAINS[status.chain_id]
  const state = stateOf(status)
  const percent = progressPercent(status)
  const behind = status.head_height
    ? Number(status.head_height) - Number(status.last_height)
    : 0
  const eta = formatEta(status, state)

  return (
    <div className="p-5 border-b last:border-b-0">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          {chain?.icon && (
            <img
              src={chain.icon}
              alt=""
              aria-hidden="true"
              className="w-8 h-8 rounded-full shrink-0"
            />
          )}
          <div className="min-w-0">
            <p className="font-semibold leading-tight truncate">
              {chain?.name ?? status.chain_id}
            </p>
            <p className="text-xs text-muted-foreground font-mono truncate">{status.chain_id}</p>
          </div>
        </div>

        <div className="flex flex-col items-end gap-0.5 shrink-0">
          <div className="flex items-center gap-2">
            <span className={`w-2.5 h-2.5 rounded-full ${STATE_DOT[state]}`} aria-hidden="true" />
            <span className="text-sm font-medium">{STATE_LABEL[state]}</span>
            <span className="text-sm text-muted-foreground tabular-nums">
              {formatPercent(percent, state)}
            </span>
          </div>
          {eta && <span className="text-xs text-muted-foreground">{eta}</span>}
        </div>
      </div>

      <div
        className="mt-4 h-2 w-full rounded-full bg-[var(--foreground-200)] overflow-hidden"
        role="progressbar"
        aria-valuenow={Math.round(percent)}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-label={`${chain?.name ?? status.chain_id} indexing progress`}
      >
        <motion.div
          className="h-full rounded-full bg-foreground"
          initial={{ width: 0 }}
          animate={{ width: `${percent}%` }}
          transition={{ duration: 0.6, ease: "easeOut" }}
        />
      </div>

      <div className="mt-3 flex flex-wrap gap-x-6 gap-y-1 text-sm text-muted-foreground">
        <span>
          Indexed through{" "}
          <span className="text-foreground">
            {status.indexed_through
              ? new Date(status.indexed_through).toLocaleDateString()
              : "—"}
          </span>
        </span>
        <span>{formatBacklog(behind, chain?.avgBlockSeconds ?? 6)}</span>
        <span className="tabular-nums">
          Block {Number(status.last_height).toLocaleString()}
          {status.head_height && ` / ${Number(status.head_height).toLocaleString()}`}
        </span>
        {/* "Updated", not "checked": the timestamp moves when a window of blocks
            is committed, which during backfill can be minutes apart. Calling it
            a check invited the reading that the indexer had gone quiet. */}
        <span>Updated {formatAge(status.age_seconds)}</span>
      </div>

      {status.open_gaps > 0 && (
        <p className="mt-3 text-sm text-amber-600 dark:text-amber-500">
          {status.open_gaps} unreadable {status.open_gaps === 1 ? "range" : "ranges"} skipped
          {" "}({status.gap_heights.toLocaleString()} blocks) — recorded rather than silently dropped.
        </p>
      )}
    </div>
  )
}
