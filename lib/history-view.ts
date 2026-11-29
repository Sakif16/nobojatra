/**
 * Which part of the history page is open, kept in the address so a month can
 * be linked to. The server decides which months can be viewed; this only
 * checks that the value looks like a month.
 */
export type HistoryView = "plans" | "searches" | "monthly";

export type HistoryLocation = {
  view: HistoryView;
  /** Only used by the monthly summary. Null means this month. */
  month: string | null;
};

export function readHistoryLocation(params: Pick<URLSearchParams, "get">): HistoryLocation {
  const view = params.get("view");
  const month = params.get("month") ?? "";

  return {
    view: view === "searches" || view === "monthly" ? view : "plans",
    month: view === "monthly" && /^\d{4}-(0[1-9]|1[0-2])$/.test(month) ? month : null,
  };
}

/** The page's query for a view. Defaults are left out. */
export function writeHistoryLocation({ view, month }: HistoryLocation): string {
  const params = new URLSearchParams();
  if (view !== "plans") params.set("view", view);
  if (view === "monthly" && month) params.set("month", month);

  return params.toString();
}
