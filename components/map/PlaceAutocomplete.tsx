"use client";

import { useEffect, useId, useRef, useState } from "react";
import { MapPin } from "lucide-react";
import { useCountry } from "@/components/country/CountryProvider";
import { getRecentPlaces, PLACE_SEARCH_FALLBACK, searchPlaces, type PlaceResult } from "@/lib/geocode";
import { toRequestFailure } from "@/lib/request-error";
import { cn } from "@/lib/utils";

// A saved shortcut ("Home", "Work", or a custom label) with its resolved
// place, exactly as stored on UserProfile.savedPlaces
export type SavedPlaceOption = {
  label: string;
  place: PlaceResult;
};

type Props = {
  id?: string;
  // The field's accessible name ("Origin", "Stop 2"). The placeholder is not
  // a name: it disappears once the user types and is not reliably announced.
  label: string;
  placeholder: string;
  value: string;
  onChange: (label: string) => void;
  onSelect: (place: PlaceResult) => void;
  className?: string;
  icon?: React.ReactNode;
  // Optional — when provided and the field is empty, these render as
  // one-tap shortcuts instead of the usual "type to search" empty state
  savedPlaces?: SavedPlaceOption[];
  // "field" is the standalone bordered input. "inline" sits inside a row that
  // already draws the box (a stop, a saved place): no border or fill of its
  // own, but it keeps a focus ring — callers used to strip the border, which
  // was the only focus style, so focus vanished in those rows.
  appearance?: "field" | "inline";
};

export default function PlaceAutocomplete({
  id,
  label,
  placeholder,
  value,
  onChange,
  onSelect,
  className,
  icon,
  savedPlaces,
  appearance = "field",
}: Props) {
  // Read from context rather than taken as a prop — this component has eight
  // call sites and none of the intermediate components care about the country.
  const country = useCountry();
  const [results, setResults] = useState<PlaceResult[]>([]);
  const [open, setOpen] = useState(false);
  const [focused, setFocused] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The search that found nothing. Only shown while it is still what's typed.
  const [noMatchFor, setNoMatchFor] = useState<string | null>(null);
  // The text the user last typed here, or null once they pick a place. Only
  // that text is searched. A value set from outside — a picked suggestion's
  // full address, a restored trip, a saved place, a swap, a photo match — is
  // already a chosen place: searching it re-opened the list the user had
  // just closed, and every prefilled field searched on page load.
  const [typedValue, setTypedValue] = useState<string | null>(null);
  // The option the arrow keys have reached, by key, so a new set of options
  // starts with nothing highlighted. Focus stays in the input (the ARIA
  // combobox pattern); this only moves aria-activedescendant and the highlight.
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const baseId = useId();
  const listboxId = `${baseId}-listbox`;
  const savedHeadingId = `${baseId}-saved`;
  const optionId = (index: number) => `${baseId}-option-${index}`;

  const hasSavedPlaces = Boolean(savedPlaces && savedPlaces.length > 0);
  // Saved shortcuts only make sense as an empty-state — once the user has
  // typed anything, the normal search results below take over.
  const showSavedList = focused && value.trim().length === 0 && hasSavedPlaces;

  useEffect(() => {
    if (debounceRef.current) clearTimeout(debounceRef.current);

    // Searched only while the field has focus and holds what was typed in it,
    // so a list never opens on a field the user is not using.
    if (value.trim().length < 2 || !focused || value !== typedValue) {
      debounceRef.current = setTimeout(() => {
        setResults([]);
        setError(null);
        setNoMatchFor(null);
        setLoading(false);
        setOpen(focused && value.trim().length === 0 && hasSavedPlaces);
      }, 0);
      return () => {
        if (debounceRef.current) clearTimeout(debounceRef.current);
      };
    }

    // The debounce stops a request per keystroke, but not a slow answer for
    // "Dhan" landing after the one for "Dhanmondi". Each run of this effect
    // owns one request and aborts it when the query or country moves on, so
    // only the latest query can fill the list.
    const request = new AbortController();

    debounceRef.current = setTimeout(async () => {
      setLoading(true);
      setError(null);
      setNoMatchFor(null);
      try {
        const places = await searchPlaces(value, country, request.signal);
        if (request.signal.aborted) return;
        setResults(places);
        setNoMatchFor(places.length === 0 ? value : null);
        setOpen(true);
      } catch (err) {
        if (request.signal.aborted) return;
        setResults([]);
        setError(toRequestFailure(err, PLACE_SEARCH_FALLBACK).message);
        setOpen(true);
      } finally {
        // A replaced request leaves the spinner to the one that replaced it.
        if (!request.signal.aborted) setLoading(false);
      }
      // Nothing to wait for when the answer is already here.
    }, getRecentPlaces(value, country) ? 0 : 300);

    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
      request.abort();
    };
    // `country` is a dependency so switching country re-runs the search that
    // is already on screen against the new one, rather than leaving stale
    // suggestions the user could pick and then fail validation with.
  }, [value, typedValue, hasSavedPlaces, focused, country]);

  const noMatches = !loading && !error && noMatchFor !== null && noMatchFor === value;

  // What the listbox offers right now: the saved shortcuts on an empty field,
  // otherwise the search results once they have settled.
  const options: { key: string; place: PlaceResult; title?: string }[] = showSavedList
    ? savedPlaces!.map((saved) => ({ key: saved.label, place: saved.place, title: saved.label }))
    : !loading && !error
      ? results.map((place, i) => ({ key: place.id ?? `${place.lat}-${place.lng}-${i}`, place }))
      : [];
  const popupVisible = open && (showSavedList || results.length > 0 || loading || Boolean(error) || noMatches);
  const listOpen = popupVisible && options.length > 0;
  const activeOption = listOpen ? options.findIndex((option) => option.key === activeKey) : -1;

  function choose(place: PlaceResult) {
    setTypedValue(null);
    onSelect(place);
    setOpen(false);
    setActiveKey(null);
  }

  function handleKeyDown(event: React.KeyboardEvent<HTMLInputElement>) {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (options.length === 0) return;
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      const next =
        activeOption < 0
          ? step === 1 ? 0 : options.length - 1
          : (activeOption + step + options.length) % options.length;
      setOpen(true);
      setActiveKey(options[next].key);
      return;
    }
    if (event.key === "Enter" && activeOption >= 0) {
      // Also keeps Enter from submitting a surrounding form mid-choice.
      event.preventDefault();
      choose(options[activeOption].place);
      return;
    }
    if (event.key === "Escape" && popupVisible) {
      // Closes the list only, not a dialog this field sits in.
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      setActiveKey(null);
    }
  }

  return (
    <div className={cn("relative", appearance === "inline" ? "-mx-2" : "w-full")}>
      {icon ? (
        <span className="pointer-events-none absolute top-1/2 left-4 -translate-y-1/2 text-muted-foreground">
          {icon}
        </span>
      ) : null}
      <input
        ref={inputRef}
        id={id}
        type="text"
        role="combobox"
        aria-label={label}
        aria-autocomplete="list"
        aria-expanded={listOpen}
        aria-controls={listOpen ? listboxId : undefined}
        aria-activedescendant={activeOption >= 0 ? optionId(activeOption) : undefined}
        autoComplete="off"
        placeholder={placeholder}
        value={value}
        onKeyDown={handleKeyDown}
        onBlur={() => {
          // Options keep focus in the input when pressed (see the popup's
          // onMouseDown), so a blur means the user has left the field.
          setOpen(false);
          setFocused(false);
          setActiveKey(null);
        }}
        onChange={(e) => {
          setTypedValue(e.target.value);
          onChange(e.target.value);
        }}
        onFocus={() => {
          // Clicking into an already-empty field doesn't change `value`, so
          // this can't rely on the effect above re-running — it needs its
          // own check for the same two cases.
          setFocused(true);
          if (value.trim().length === 0 && hasSavedPlaces) {
            setOpen(true);
            return;
          }
          if (results.length > 0) setOpen(true);
        }}
        onClick={() => {
          setFocused(true);
          if (value.trim().length === 0 && hasSavedPlaces) {
            setOpen(true);
          }
        }}
        className={cn(
          // 16px on phones: iOS zooms the page into any field under 16px.
          "w-full text-base text-foreground transition outline-none placeholder:text-muted-foreground sm:text-sm",
          appearance === "inline"
            ? "rounded-lg bg-transparent px-2 py-1.5 focus:bg-background/60 focus:ring-2 focus:ring-ring/60"
            : "rounded-xl border border-input bg-secondary/60 px-4 py-3 focus:border-ring focus:bg-secondary focus:ring-2 focus:ring-ring/30",
          icon && "pl-11",
          className
        )}
      />
      {popupVisible && (
        <div
          // Pressing inside the list must not blur the input, or it would
          // close before the click lands.
          onMouseDown={(event) => event.preventDefault()}
          className="absolute z-20 mt-1 w-full overflow-hidden rounded-xl border border-border bg-popover shadow-lg"
        >
          {showSavedList && (
            <div id={savedHeadingId} className="border-b border-border px-4 py-2 text-xs font-medium tracking-wide text-muted-foreground uppercase">
              Saved places
            </div>
          )}
          {!showSavedList && loading && (
            <div role="status" className="px-4 py-3 text-sm text-muted-foreground">
              Searching…
            </div>
          )}
          {!showSavedList && !loading && error && (
            <div role="alert" className="px-4 py-3 text-sm text-destructive-text">{error}</div>
          )}
          {!showSavedList && noMatches && (
            <div role="status" className="px-4 py-3 text-sm break-words text-muted-foreground">
              No places found for “{value.trim()}”. Try a nearby area or a different spelling.
            </div>
          )}
          {listOpen && (
            <ul
              id={listboxId}
              role="listbox"
              aria-label={showSavedList ? undefined : `Suggestions for ${label}`}
              aria-labelledby={showSavedList ? savedHeadingId : undefined}
            >
              {options.map((option, i) => (
                <li
                  key={option.key}
                  id={optionId(i)}
                  role="option"
                  aria-selected={i === activeOption}
                  onClick={() => {
                    choose(option.place);
                    // A tap or click is done with the field, as it was when
                    // these were buttons: on a phone this closes the keyboard.
                    inputRef.current?.blur();
                  }}
                  onMouseMove={() => {
                    if (i !== activeOption) setActiveKey(option.key);
                  }}
                  className={cn(
                    "cursor-pointer px-4 py-2.5 text-left text-sm text-popover-foreground transition-colors",
                    i === activeOption && "bg-muted",
                    option.title ? "flex items-center gap-2.5" : "truncate"
                  )}
                >
                  {option.title ? (
                    <>
                      <MapPin size={14} aria-hidden="true" className="flex-shrink-0 text-muted-foreground" />
                      <div className="min-w-0 flex-1">
                        <div className="font-medium">{option.title}</div>
                        <div className="truncate text-xs text-muted-foreground">{option.place.label}</div>
                      </div>
                    </>
                  ) : (
                    option.place.label
                  )}
                </li>
              ))}
            </ul>
          )}
          {/* Tells screen-reader users the list appeared and how to reach it;
              the highlight above only helps those who can see it. */}
          {listOpen && (
            <div role="status" className="sr-only">
              {options.length === 1 ? "1 suggestion" : `${options.length} suggestions`}. Use the up and down arrows to choose.
            </div>
          )}
        </div>
      )}
    </div>
  );
}
