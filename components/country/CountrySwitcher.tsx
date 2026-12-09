"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { useCountry } from "./CountryProvider";
import SelectField from "@/components/ui/select-field";
import { COUNTRY_CONFIG, COUNTRY_OPTIONS, isCountryCode } from "@/lib/country-config";

const FLAGS = { BD: "🇧🇩", US: "🇺🇸", UK: "🇬🇧" } as const;

/**
 * Switches the active country from the dashboard header.
 *
 * Writes the profile and then calls router.refresh() rather than holding local
 * state: the layout re-renders on the server, the new country flows back down
 * through CountryProvider, and every consumer updates together. Keeping a local
 * copy would risk the planner and the fare panel disagreeing about which
 * country is active while a request was in flight.
 *
 * A failed write is surfaced inline and leaves the select showing what is
 * actually stored, so the UI never claims a change that did not happen.
 */
export default function CountrySwitcher({ className }: { className?: string }) {
  const country = useCountry();
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleChange(next: string) {
    if (!isCountryCode(next) || next === country) return;

    setSaving(true);
    setError(null);

    try {
      const res = await fetch("/api/profile", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ country: next }),
      });

      const payload = (await res.json().catch(() => null)) as {
        success?: boolean;
        message?: string;
      } | null;

      if (!res.ok || !payload?.success) {
        setError(payload?.message ?? "Could not change country.");
        return;
      }

      startTransition(() => router.refresh());
    } catch {
      setError("Could not change country.");
    } finally {
      setSaving(false);
    }
  }

  const busy = saving || isPending;

  return (
    <div className={className}>
      <SelectField
        aria-label="Country"
        variant="pill"
        leading={FLAGS[country]}
        value={country}
        disabled={busy}
        onChange={(event) => handleChange(event.target.value)}
      >
        {COUNTRY_OPTIONS.map((code) => (
          <option key={code} value={code}>{code} · {COUNTRY_CONFIG[code].label}</option>
        ))}
      </SelectField>
      {error ? (
        <p role="alert" className="mt-1 text-xs text-destructive-text">
          {error}
        </p>
      ) : null}
    </div>
  );
}
