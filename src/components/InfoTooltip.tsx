import {
  Popover,
  PopoverTrigger,
  PopoverContent,
} from "@/components/ui/popover";

type InfoTooltipProps = {
  info: React.ReactNode;
  size?: number;
};

export function InfoTooltip({ info, size = 18 }: InfoTooltipProps) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <span style={{ cursor: "pointer", display: "inline-flex" }}>
          <svg
            width={size}
            height={size}
            viewBox="0 0 24 24"
            aria-hidden="true"
          >
            <circle cx="12" cy="12" r="12" fill="var(--foreground-500)" />
            <text
              x="12"
              y="16"
              textAnchor="middle"
              fontSize="14"
              fill="#fff"
              fontFamily="Arial, sans-serif"
            >
              i
            </text>
          </svg>
        </span>
      </PopoverTrigger>

      <PopoverContent className="max-w-xs whitespace-pre-line">
        {info}
      </PopoverContent>
    </Popover>
  );
}
