import { motion } from "framer-motion"
import { CHAINS } from "@/lib/config"
import type { ChainIndexStatus, ComponentStatus } from "@/lib/queries"
import {
  COMPONENT_HINT,
  COMPONENT_LABEL,
  STATE_DOT,
  STATE_LABEL,
  formatAge,
  formatBacklog,
  formatEta,
  formatPercent,
  progressPercent,
  stateOf,
  type ComponentKey,
} from "@/lib/indexStatus"

function ComponentTrack({
  which,
  component,
  avgBlockSeconds,
  chainName,
}: {
  which: ComponentKey
  component: ComponentStatus | null
  avgBlockSeconds: number
  chainName: string
}) {
  const state = stateOf(component)
  const percent = progressPercent(component)
  const behind = component?.head_height
    ? Number(component.head_height) - Number(component.last_height)
    : 0
  const eta = formatEta(component, state)

  return (
    <div className="mt-4 first:mt-0">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3">
        <div className="min-w-0">
          <span className="text-sm font-medium">{COMPONENT_LABEL[which]}</span>
          <span className="ml-2 text-xs text-muted-foreground">{COMPONENT_HINT[which]}</span>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <span className={`w-2 h-2 rounded-full ${STATE_DOT[state]}`} aria-hidden="true" />
          <span className="text-sm">{STATE_LABEL[state]}</span>
          <span className="text-sm text-muted-foreground tabular-nums">
            {formatPercent(percent, state)}
          </span>
        </div>
      </div>

      <div
        className="mt-2 h-2 w-full rounded-full bg-[var(--foreground-200)] overflow-hidden"
        role="progressbar"
        aria-valuenow={Math.round(percent)}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-label={`${chainName} ${COMPONENT_LABEL[which].toLowerCase()} progress`}
      >
        <motion.div
          className="h-full rounded-full bg-foreground"
          initial={{ width: 0 }}
          animate={{ width: `${percent}%` }}
          transition={{ duration: 0.6, ease: "easeOut" }}
        />
      </div>

      <div className="mt-2 flex flex-wrap gap-x-5 gap-y-1 text-xs text-muted-foreground">
        {component ? (
          <>
            <span>{formatBacklog(behind, avgBlockSeconds)}</span>
            <span className="tabular-nums">
              Block {Number(component.last_height).toLocaleString()}
              {component.head_height && ` / ${Number(component.head_height).toLocaleString()}`}
            </span>
            {/* "Updated", not "checked": the timestamp moves when a window is
                committed, which while catching up can be minutes apart. */}
            <span>Updated {formatAge(component.age_seconds)}</span>
            {eta && <span>{eta}</span>}
          </>
        ) : (
          <span>Not started</span>
        )}
      </div>
    </div>
  )
}

export default function IndexStatusCard({ status }: { status: ChainIndexStatus }) {
  const chain = CHAINS[status.chain_id]
  const chainName = chain?.name ?? status.chain_id
  const avgBlockSeconds = chain?.avgBlockSeconds ?? 6

  return (
    <div className="p-5 border-b last:border-b-0">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          {chain?.icon && (
            <img src={chain.icon} alt="" aria-hidden="true" className="w-8 h-8 rounded-full shrink-0" />
          )}
          <div className="min-w-0">
            <p className="font-semibold leading-tight truncate">{chainName}</p>
            <p className="text-xs text-muted-foreground font-mono truncate">{status.chain_id}</p>
          </div>
        </div>

        <span className="text-sm text-muted-foreground shrink-0">
          Data through{" "}
          <span className="text-foreground">
            {status.indexed_through
              ? new Date(status.indexed_through).toLocaleDateString()
              : "—"}
          </span>
        </span>
      </div>

      <div className="mt-4">
        <ComponentTrack
          which="capture"
          component={status.capture}
          avgBlockSeconds={avgBlockSeconds}
          chainName={chainName}
        />
        <ComponentTrack
          which="derive"
          component={status.derive}
          avgBlockSeconds={avgBlockSeconds}
          chainName={chainName}
        />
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
