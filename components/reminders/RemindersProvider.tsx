"use client";

import { useRouter } from "next/navigation";
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { REMINDERS_REFRESH_EVENT, type ReminderKind, type ReminderView } from "@/lib/reminder-schedule";
import { requestJson, type RequestFailure } from "@/lib/request-error";
import { useLoad } from "@/lib/use-load";

export type RemindersResponse = { reminders?: ReminderView[] };

const LOAD_FALLBACK = "Could not load your reminders. Please try again.";
const NO_REMINDERS: ReminderView[] = [];

type Reminders = {
  /** False until they have loaded. Until then, it isn't known if a trip has one. */
  ready: boolean;
  failure: RequestFailure | null;
  reload: () => void;
  getReminder: (kind: ReminderKind, targetId: string) => ReminderView | null;
  /** Shows a change the server has made. Null removes it. */
  setReminder: (kind: ReminderKind, targetId: string, reminder: ReminderView | null) => void;
};

const RemindersContext = createContext<Reminders | null>(null);

export function useReminders() {
  const reminders = useContext(RemindersContext);
  if (!reminders) throw new Error("useReminders needs a RemindersProvider.");
  return reminders;
}

/** A page's reminders, loaded once for every trip on it. `initial` is them, if the page has them. */
export default function RemindersProvider({ initial, children }: { initial?: RemindersResponse; children: ReactNode }) {
  const router = useRouter();
  const [version, setVersion] = useState(0);
  const { failure, latest } = useLoad(
    String(version),
    (signal) => requestJson<RemindersResponse>("/api/reminders", { signal, cache: "no-store", fallback: LOAD_FALLBACK }),
    LOAD_FALLBACK,
    { initial },
  );
  // The list as changed here since it was loaded. It belongs to that load, so
  // loading again starts from what the server has.
  const [changed, setChanged] = useState<{ from: RemindersResponse; reminders: ReminderView[] } | null>(null);
  const reminders = (changed && changed.from === latest ? changed.reminders : latest?.reminders) ?? NO_REMINDERS;

  const reload = useCallback(() => setVersion((current) => current + 1), []);

  useEffect(() => {
    window.addEventListener(REMINDERS_REFRESH_EVENT, reload);
    return () => window.removeEventListener(REMINDERS_REFRESH_EVENT, reload);
  }, [reload]);

  const value = useMemo<Reminders>(() => ({
    ready: latest !== null,
    // Once there is a list, it stays if loading it again fails.
    failure: latest ? null : failure,
    reload,
    getReminder: (kind, targetId) =>
      reminders.find((reminder) => reminder.kind === kind && reminder.targetId === targetId) ?? null,
    setReminder: (kind, targetId, reminder) => {
      // Pages kept from before this change would show the old reminder.
      router.refresh();
      if (!latest) return;
      setChanged((previous) => {
        const current = previous?.from === latest ? previous.reminders : (latest.reminders ?? NO_REMINDERS);
        const others = current.filter((item) => item.kind !== kind || item.targetId !== targetId);
        return { from: latest, reminders: reminder ? [reminder, ...others] : others };
      });
    },
  }), [failure, latest, reload, reminders, router]);

  return <RemindersContext.Provider value={value}>{children}</RemindersContext.Provider>;
}
