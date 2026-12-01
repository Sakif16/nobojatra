import { ChevronDown } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";
import { cn } from "@/lib/utils";

const variants = {
  field: "rounded-xl",
  pill: "rounded-full",
  filter: "rounded-full sm:h-9 sm:text-xs",
};

type Props = ComponentProps<"select"> & {
  /** Layout classes for the wrapper around the select and its icons. */
  className?: string;
  variant?: keyof typeof variants;
  leading?: ReactNode;
  active?: boolean;
};

export default function SelectField({ children, className, variant = "field", leading, active, ...props }: Props) {
  return (
    <span className={cn("relative inline-flex min-w-0 max-w-full items-center", className)}>
      <select
        {...props}
        className={cn(
          // Keep a 16px font and a 44px target on phones, including for filters.
          "peer block h-11 w-full min-w-0 cursor-pointer appearance-none truncate border pr-9 text-base font-medium outline-none transition-colors hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-45 forced-colors:appearance-auto sm:text-sm [&_option]:bg-popover [&_option]:text-popover-foreground",
          variants[variant],
          leading ? "pl-9" : "pl-3",
          active ? "border-primary bg-primary/10 text-primary" : "border-input bg-background/60 text-foreground",
        )}
      >
        {children}
      </select>
      {leading && <span aria-hidden="true" className="pointer-events-none absolute left-3 text-base peer-disabled:opacity-45">{leading}</span>}
      <ChevronDown aria-hidden="true" className={cn(
        "pointer-events-none absolute right-3 size-4 peer-disabled:opacity-45 forced-colors:hidden",
        active ? "text-primary" : "text-muted-foreground",
      )} />
    </span>
  );
}
