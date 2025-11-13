import * as React from "react"
import { Calendar } from "@/components/ui/calendar"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Button } from "@/components/ui/button"
import { CalendarIcon } from "lucide-react"
import { format } from "date-fns"

type DateRange = { from?: Date; to?: Date }

interface DateRangePickerProps {
  value?: DateRange
  onSelect?: (range: DateRange) => void
}

export function DateRangePicker({ value, onSelect }: DateRangePickerProps) {
  const [open, setOpen] = React.useState(false)
  const [range, setRange] = React.useState<DateRange>(value ?? {})

  function handleSelect(next: DateRange | undefined) {
    const newRange = next ?? {}
    setRange(newRange)
  }

  const label = range.from
    ? range.to
      ? `${format(range.from, "LLL dd, y")} - ${format(range.to, "LLL dd, y")}`
      : format(range.from, "LLL dd, y")
    : "Pick a date range"

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button variant="outline" className="w-[280px] justify-start text-left font-normal">
          <CalendarIcon className="mr-2 h-4 w-4" />
          {label}
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-auto p-0" align="start">
        <Calendar
          mode="range"
          numberOfMonths={1}
          selected={{  from: range.from, to: range.to }}
          onSelect={handleSelect}
          required
        />
        <div className="flex justify-end p-2">
          <Button size="sm" onClick={() => { setOpen(false); onSelect?.(range); }}>
            Done
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  )
}
