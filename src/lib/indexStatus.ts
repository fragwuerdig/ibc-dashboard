import type { ChainIndexStatus, ComponentStatus } from "@/lib/queries"

/** A component is considered current when it sits within this many blocks of
 *  its own target. */
const LIVE_THRESHOLD = 500
/** Past this cursor age the component has stopped making progress. */
const STALLED_AFTER_SECONDS = 300

export type State = "live" | "catching-up" | "stalled" | "starting"

/**
 * A chain has two catch-up components that advance independently.
 *
 * Capture walks the node and archives what it finds; its target is the chain
 * head. Derivation rebuilds the served tables from that archive; its target is
 * how far capture has got. A chain routinely sits with capture finished and
 * derivation still working, which is why one bar could not express it.
 */
export type ComponentKey = "capture" | "derive"

export const COMPONENT_LABEL: Record<ComponentKey, string> = {
  capture: "Chain capture",
  derive: "Cache build",
}

export const COMPONENT_HINT: Record<ComponentKey, string> = {
  capture: "Reading the chain and archiving every IBC transaction",
  derive: "Rebuilding the served tables from the archive",
}

export function stateOf(component: ComponentStatus | null): State {
  if (!component) return "starting"
  if (component.age_seconds !== null && component.age_seconds > STALLED_AFTER_SECONDS) {
    return "stalled"
  }
  if (!component.head_height || !component.floor_height) return "starting"
  return Number(component.head_height) - Number(component.last_height) <= LIVE_THRESHOLD
    ? "live"
    : "catching-up"
}

/**
 * Whether the data the other tabs show is complete.
 *
 * Derivation is what fills those tables, so a chain fully captured but only
 * half derived still renders thinned-out numbers everywhere.
 */
export function chainIsCurrent(status: ChainIndexStatus): boolean {
  return stateOf(status.capture) === "live" && stateOf(status.derive) === "live"
}

export const STATE_LABEL: Record<State, string> = {
  live: "Live",
  "catching-up": "Catching up",
  stalled: "Stalled",
  starting: "Starting",
}

export const STATE_DOT: Record<State, string> = {
  live: "bg-green-500",
  "catching-up": "bg-amber-500",
  stalled: "bg-red-500",
  starting: "bg-muted-foreground",
}

export function progressPercent(component: ComponentStatus | null): number {
  if (!component || !component.head_height || !component.floor_height) return 0
  const floor = Number(component.floor_height)
  const span = Number(component.head_height) - floor
  if (span <= 0) return 100
  const done = Number(component.last_height) - floor
  return Math.max(0, Math.min(100, (done / span) * 100))
}

/** Expresses a block backlog as chain time, which reads far better than a
 *  block count. Deliberately not an ETA: throughput varies with IBC density,
 *  so predicting completion would be a guess dressed up as a number. */
export function formatBacklog(blocks: number, avgBlockSeconds: number): string {
  if (blocks <= LIVE_THRESHOLD) return "at target"
  const seconds = blocks * avgBlockSeconds
  const days = Math.floor(seconds / 86400)
  if (days >= 1) return `~${days.toLocaleString()} ${days === 1 ? "day" : "days"} of chain time behind`
  const hours = Math.floor(seconds / 3600)
  if (hours >= 1) return `~${hours} ${hours === 1 ? "hour" : "hours"} of chain time behind`
  return `~${Math.max(1, Math.floor(seconds / 60))} min of chain time behind`
}

/** Only a component actually at its target shows 100%. Rounding one that is
 *  still thousands of blocks behind up to "100.0%" reads as finished. */
export function formatPercent(percent: number, state: State): string {
  if (state === "live") return "100%"
  return `${(Math.floor(percent * 10) / 10).toFixed(1)}%`
}

/**
 * Time until a component reaches its target, at the rate observed over the
 * last stretch.
 *
 * Kept deliberately coarse. Throughput swings by orders of magnitude, so a
 * precise-looking figure would be false confidence.
 */
export function formatEta(component: ComponentStatus | null, state: State): string | null {
  if (!component || state === "live") return null
  if (component.converging === false) return "not catching up at the current rate"
  if (component.eta_seconds === null) return "estimating…"

  const seconds = component.eta_seconds
  if (seconds < 90 * 60) return `~${Math.max(1, Math.round(seconds / 60))} min to catch up`

  const hours = seconds / 3600
  if (hours < 48) return `~${Math.round(hours)} hours to catch up`

  const days = Math.round(hours / 24)
  return `~${days} ${days === 1 ? "day" : "days"} to catch up`
}

export function formatAge(seconds: number | null): string {
  if (seconds === null) return "not yet"
  if (seconds < 60) return `${seconds}s ago`
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`
  return `${Math.floor(seconds / 3600)}h ago`
}
