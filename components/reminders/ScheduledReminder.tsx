"use client";

import { Bell } from "lucide-react";
import { useId, useState } from "react";
import { buttonVariants } from "@/components/ui/button";
import ReminderForm, { ReminderSummary, type ReminderTarget } from "./ReminderForm";

/** A scheduled trip's Remind me button, and the form it opens. */
export default function ScheduledReminder(target: Omit<ReminderTarget, "kind">) {
  const [open, setOpen] = useState(false);
  const formId = useId();

  return (
    <div className="mt-4 space-y-3 border-t border-border pt-4">
      <div className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          aria-label={`Remind me: ${target.tripName}`}
          aria-expanded={open}
          aria-controls={open ? formId : undefined}
          onClick={() => setOpen((current) => !current)}
          className={buttonVariants({ variant: "outline", size: "md" })}
        >
          <Bell aria-hidden="true" className="size-4" />
          Remind me
        </button>
        <span className="text-xs text-muted-foreground">
          <ReminderSummary kind="scheduled" targetId={target.targetId} timeZone={target.timeZone} />
        </span>
      </div>
      {open && <ReminderForm id={formId} kind="scheduled" {...target} />}
    </div>
  );
}
