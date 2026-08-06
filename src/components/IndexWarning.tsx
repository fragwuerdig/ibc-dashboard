import { useState } from "react"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { CHAINS } from "@/lib/config"
import { useIndexStatus } from "@/providers/IndexStatusProvider"
import { useNav } from "@/providers/NavProvider"
import { chainIsCurrent } from "@/lib/indexStatus"

/**
 * Flags that at least one chain is not yet indexed to head. Shown in the header
 * so it follows the user across every view — a partially indexed chain silently
 * thins out the numbers everywhere, not just on the Index Status tab.
 */
export default function IndexWarning() {
  const { chains, loading, error } = useIndexStatus()
  const { setSelectedNavKey } = useNav()
  const [open, setOpen] = useState(false)

  // Nothing to say while the first load is in flight, and a warning built from
  // an unreachable indexer would be guesswork.
  if (loading || error) return null

  // Derivation is what fills the tables the other tabs read, so a chain fully
  // captured but only half derived still thins out every view.
  const incomplete = chains.filter((chain) => !chainIsCurrent(chain))
  if (incomplete.length === 0) return null

  const names = incomplete.map((chain) => CHAINS[chain.chain_id]?.name ?? chain.chain_id)

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={`${incomplete.length} ${
            incomplete.length === 1 ? "chain is" : "chains are"
          } still being indexed — IBC data may be incomplete`}
          className="inline-flex items-center cursor-pointer text-amber-600 dark:text-amber-500 hover:opacity-80"
          onMouseEnter={() => setOpen(true)}
          onMouseLeave={() => setOpen(false)}
        >
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <path
              d="M12 3.5 22 20.5H2L12 3.5Z"
              fill="currentColor"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinejoin="round"
            />
            <path
              d="M12 9.5v5"
              stroke="var(--background)"
              strokeWidth="2"
              strokeLinecap="round"
            />
            <circle cx="12" cy="17.75" r="1.15" fill="var(--background)" />
          </svg>
        </button>
      </PopoverTrigger>

      <PopoverContent align="end" className="max-w-xs text-sm">
        <p className="font-medium">Some chains are actively being indexed</p>
        <p className="mt-1 text-muted-foreground">
          IBC data may be incomplete — transfers and transactions from periods that
          have not been reached yet are missing from every view.
        </p>
        <p className="mt-2 text-muted-foreground">
          Still catching up: <span className="text-foreground">{names.join(", ")}</span>
        </p>
        <button
          type="button"
          className="mt-3 underline underline-offset-2 hover:opacity-80 cursor-pointer"
          onClick={() => {
            setSelectedNavKey("status")
            setOpen(false)
          }}
        >
          View index status
        </button>
      </PopoverContent>
    </Popover>
  )
}
