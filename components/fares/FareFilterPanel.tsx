"use client";

import { Dialog } from "@base-ui/react/dialog";
import { SlidersHorizontal, X } from "lucide-react";
import { useId } from "react";
import { buttonVariants } from "@/components/ui/button";
import Chip from "@/components/ui/chip";
import Panel from "@/components/ui/panel";
import { countFilters, NO_FILTERS, type FareFilters, type FilterChoices } from "@/lib/fare-filters";
import { cn } from "@/lib/utils";

const PROVIDER_NAMES: Record<string, string> = { cng: "CNG" };

function getProviderName(provider: string) {
  return PROVIDER_NAMES[provider] ?? `${provider.charAt(0).toUpperCase()}${provider.slice(1)}`;
}

type Props = {
  choices: FilterChoices;
  /** The filters that are having an effect. */
  active: FareFilters;
  /**
   * Passed a change, not a result: it is made to the latest filters, so a
   * second quick click can't undo the first.
   */
  onChange: (change: (current: FareFilters) => FareFilters) => void;
  /** On while a plan is being saved, so its ride can't be hidden part way. */
  disabled: boolean;
  formatMoney: (amount: number) => string;
};

function FilterControls({ choices, active, onChange, disabled, formatMoney, large = false }: Props & {
  /** Bigger targets and text, for the panel on phones. */
  large?: boolean;
}) {
  const fareId = useId();
  const chipClass = large ? "min-h-11 px-4 text-sm" : undefined;
  const labelClass = cn("font-medium text-muted-foreground", large ? "text-sm" : "text-xs");
  // A filter that is on is always shown, even if it now hides every ride, so
  // it can be switched off.
  const providers = [...new Set([...choices.providers, ...active.providers])].sort();
  const limits = [...new Set([...choices.fareLimits, ...(active.maxFare === null ? [] : [active.maxFare])])]
    .sort((a, b) => a - b);

  return (
    <div className={cn("flex", large ? "flex-col gap-5" : "flex-wrap gap-x-3 gap-y-2")}>
      {providers.length > 0 && (
        <div role="group" aria-label="Providers" className="flex flex-wrap items-center gap-2">
          <span aria-hidden="true" className={cn(labelClass, large && "w-full")}>Providers</span>
          {providers.map((provider) => {
            const isOn = active.providers.includes(provider);
            return (
              <Chip
                key={provider}
                selected={isOn}
                className={chipClass}
                buttonProps={{
                  disabled,
                  onClick: () => onChange((current) => ({
                    ...current,
                    providers: current.providers.includes(provider)
                      ? current.providers.filter((name) => name !== provider)
                      : [...current.providers, provider],
                  })),
                }}
              >
                {getProviderName(provider)}
              </Chip>
            );
          })}
        </div>
      )}

      {limits.length > 0 && (
        <div className={cn("flex flex-wrap items-center gap-2", large && "flex-col items-stretch")}>
          <label htmlFor={fareId} className={labelClass}>Highest fare</label>
          <select
            id={fareId}
            value={active.maxFare ?? ""}
            disabled={disabled}
            onChange={(event) => {
              const maxFare = event.target.value ? Number(event.target.value) : null;
              onChange((current) => ({ ...current, maxFare }));
            }}
            className={cn(
              "rounded-full border bg-background px-3 text-foreground outline-none transition-colors hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-45",
              // Under 16px, iPhones zoom in when the field is opened.
              large ? "h-11 text-base" : "h-9 text-xs",
              active.maxFare === null ? "border-input" : "border-primary text-primary",
            )}
          >
            <option value="">Any fare</option>
            {limits.map((limit) => <option key={limit} value={limit}>Up to {formatMoney(limit)}</option>)}
          </select>
        </div>
      )}

      {(choices.highComfort || active.highComfort || choices.hideCautions || active.hideCautions) && (
        <div role="group" aria-label="Other filters" className="flex flex-wrap gap-2">
          {(choices.highComfort || active.highComfort) && (
            <Chip selected={active.highComfort} className={chipClass} buttonProps={{ disabled, onClick: () => onChange((current) => ({ ...current, highComfort: !current.highComfort })) }}>
              Comfort 4 or more
            </Chip>
          )}
          {(choices.hideCautions || active.hideCautions) && (
            <Chip selected={active.hideCautions} className={chipClass} buttonProps={{ disabled, onClick: () => onChange((current) => ({ ...current, hideCautions: !current.hideCautions })) }}>
              No weather caution
            </Chip>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * The fares page's filters: on the page from tablet width up, and in a panel
 * on phones, where they would push the rides off the screen.
 */
export default function FareFilterPanel({ countLabel, shownCount, ...props }: Props & {
  /** "3 of 7 rides" */
  countLabel: string;
  shownCount: number;
}) {
  const { choices, active, onChange, disabled } = props;
  const count = countFilters(active);
  const hasChoices =
    choices.providers.length > 0 || choices.fareLimits.length > 0 || choices.highComfort || choices.hideCautions;

  if (!hasChoices && count === 0) return null;

  return (
    <>
      <div role="group" aria-label="Filters" className="hidden sm:block">
        <FilterControls {...props} />
      </div>

      <div className="sm:hidden">
        <Dialog.Root>
          <Dialog.Trigger disabled={disabled} className={cn(buttonVariants({ variant: "outline", size: "md" }), "h-11")}>
            <SlidersHorizontal className="size-4" aria-hidden />
            Filters{count > 0 && ` (${count})`}
          </Dialog.Trigger>
          <Dialog.Portal>
            <Dialog.Backdrop className="fixed inset-0 z-50 bg-background/80 backdrop-blur-sm" />
            <Dialog.Viewport className="fixed inset-0 z-50 flex items-end justify-center overflow-y-auto overscroll-contain">
              <Dialog.Popup className="w-full outline-none">
                <Panel padding="lg" className="rounded-b-none pb-[calc(1.5rem+env(safe-area-inset-bottom))] shadow-xl">
                  <div className="mb-5 flex items-center justify-between gap-4">
                    <Dialog.Title className="text-lg font-semibold text-foreground">Filters</Dialog.Title>
                    <Dialog.Close
                      aria-label="Close filters"
                      className="flex size-11 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
                    >
                      <X className="size-5" aria-hidden />
                    </Dialog.Close>
                  </div>

                  <FilterControls {...props} large />

                  {/* The count on the page is out of reach while this is open. */}
                  <p role="status" className="mt-5 text-sm text-muted-foreground">{countLabel}</p>
                  <div className="mt-3 flex gap-2">
                    {/* Always here, so pressing it can't lose keyboard focus. */}
                    <button type="button" onClick={() => onChange(() => NO_FILTERS)} className={cn(buttonVariants({ variant: "outline", size: "md" }), "h-11 flex-1")}>
                      Clear filters
                    </button>
                    <Dialog.Close className={cn(buttonVariants({ size: "md" }), "h-11 flex-1")}>
                      {shownCount === 0 ? "Close" : `Show ${shownCount} ride${shownCount === 1 ? "" : "s"}`}
                    </Dialog.Close>
                  </div>
                </Panel>
              </Dialog.Popup>
            </Dialog.Viewport>
          </Dialog.Portal>
        </Dialog.Root>
      </div>
    </>
  );
}
