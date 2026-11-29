"use client";

import { useEffect, useRef, useState } from "react";
import { MapPin } from "lucide-react";
import { useCountry } from "@/components/country/CountryProvider";
import { PLACE_SEARCH_FALLBACK, searchPlaces, type PlaceResult } from "@/lib/geocode";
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
  placeholder: string;
  value: string;
  onChange: (label: string) => void;
  onSelect: (place: PlaceResult) => void;
  className?: string;
  icon?: React.ReactNode;
  // Optional — when provided and the field is empty, these render as
  // one-tap shortcuts instead of the usual "type to search" empty state
  savedPlaces?: SavedPlaceOption[];
};

export default function PlaceAutocomplete({
  id,
  placeholder,
  value,
  onChange,
  onSelect,
  className,
  icon,
  savedPlaces,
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
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);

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
    }, 300);

    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
      request.abort();
    };
    // `country` is a dependency so switching country re-runs the search that
    // is already on screen against the new one, rather than leaving stale
    // suggestions the user could pick and then fail validation with.
  }, [value, typedValue, hasSavedPlaces, focused, country]);

  useEffect(() => {
    function handleClickOutside(e: MouseEvent) {
      if (
        containerRef.current &&
        !containerRef.current.contains(e.target as Node)
      ) {
        setOpen(false);
        setFocused(false);
      }
    }
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, []);

  const noMatches = !loading && !error && noMatchFor !== null && noMatchFor === value;

  return (
    <div ref={containerRef} className="relative w-full">
      {icon ? (
        <span className="pointer-events-none absolute top-1/2 left-4 -translate-y-1/2 text-muted-foreground">
          {icon}
        </span>
      ) : null}
      <input
        id={id}
        type="text"
        placeholder={placeholder}
        value={value}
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
          "w-full rounded-xl border border-input bg-secondary/60 px-4 py-3 text-sm text-foreground transition-colors outline-none placeholder:text-muted-foreground focus:border-ring focus:bg-secondary",
          icon && "pl-11",
          className
        )}
      />
      {open && (showSavedList || results.length > 0 || loading || error || noMatches) && (
        <div className="absolute z-20 mt-1 w-full overflow-hidden rounded-xl border border-border bg-popover shadow-lg">
          {showSavedList ? (
            <>
              <div className="border-b border-border px-4 py-2 text-xs font-medium tracking-wide text-muted-foreground uppercase">
                Saved places
              </div>
              {savedPlaces!.map((saved) => (
                <button
                  key={saved.label}
                  type="button"
                  onClick={() => {
                    setTypedValue(null);
                    onSelect(saved.place);
                    setOpen(false);
                    setFocused(false);
                  }}
                  className="flex w-full items-center gap-2.5 px-4 py-2.5 text-left text-sm transition-colors hover:bg-muted"
                >
                  <MapPin size={14} className="flex-shrink-0 text-muted-foreground" />
                  <div className="min-w-0 flex-1">
                    <div className="font-medium text-popover-foreground">{saved.label}</div>
                    <div className="truncate text-xs text-muted-foreground">
                      {saved.place.label}
                    </div>
                  </div>
                </button>
              ))}
            </>
          ) : (
            <>
              {loading && (
                <div role="status" className="px-4 py-3 text-sm text-muted-foreground">
                  Searching…
                </div>
              )}
              {!loading && error && (
                <div role="alert" className="px-4 py-3 text-sm text-destructive">{error}</div>
              )}
              {noMatches && (
                <div role="status" className="px-4 py-3 text-sm break-words text-muted-foreground">
                  No places found for “{value.trim()}”. Try a nearby area or a different spelling.
                </div>
              )}
              {!loading &&
                !error &&
                results.map((place, i) => (
                  <button
                    key={place.id ?? `${place.lat}-${place.lng}-${i}`}
                    type="button"
                    onClick={() => {
                      setTypedValue(null);
                      onSelect(place);
                      setOpen(false);
                      setFocused(false);
                    }}
                    className="block w-full truncate px-4 py-2.5 text-left text-sm text-popover-foreground transition-colors hover:bg-muted"
                  >
                    {place.label}
                  </button>
                ))}
            </>
          )}
        </div>
      )}
    </div>
  );
}
