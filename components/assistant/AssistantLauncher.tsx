"use client";

import { Loader2, Route, X } from "lucide-react";
import { useRef, useState, type ComponentType } from "react";
import { useCountry } from "@/components/country/CountryProvider";
import { useServerFeatures } from "@/components/features/FeatureProvider";
import { useAssistantPlanner } from "@/components/map/AssistantPlannerProvider";
import type { ChatSummary } from "@/lib/assistant/types";
import { cn } from "@/lib/utils";
import type AssistantPanel from "./AssistantPanel";

type Panel = ComponentType<Parameters<typeof AssistantPanel>[0]>;

// The chat window is most of the assistant's code, and most visits never open
// it. It is downloaded when someone reaches for the button.
const loadPanel = () => import("./AssistantPanel").then((panel) => panel.default as Panel);

/** The trip assistant's button, on every signed-in page. */
export default function AssistantLauncher() {
  const { assistant, assistantVoice } = useServerFeatures();
  const country = useCountry();
  const { assistantOpen: open, setAssistantOpen: setOpen } = useAssistantPlanner();
  const [Panel, setPanel] = useState<Panel | null>(null);
  const [state, setState] = useState<"idle" | "loading" | "failed">("idle");
  // Counts openings, so each one starts a new chat. A chat that is closed while
  // it is answering carries on until the next opening.
  const [openings, setOpenings] = useState(0);
  const [recent, setRecent] = useState<{ country: string; chats: ChatSummary[] | null }>({ country, chats: null });
  const buttonRef = useRef<HTMLButtonElement>(null);
  if (!assistant) return null;

  const chatsFor = (list: typeof recent) => (list.country === country ? list.chats : null);

  function prepare() {
    // If this fails, pressing the button tries again and says so.
    loadPanel().catch(() => {});
  }

  async function openPanel() {
    setState("loading");
    try {
      const loaded = await loadPanel();
      setPanel(() => loaded);
      setOpenings((count) => count + 1);
      setOpen(true);
      setState("idle");
    } catch {
      setState("failed");
    }
  }

  return (
    <>
      {Panel && openings > 0 && (
        // A new country also replaces the chat and stops its outstanding work,
        // so one country's replies cannot land in another's chat.
        <Panel
          key={`${country}:${openings}`}
          country={country}
          open={open}
          setOpen={setOpen}
          voiceAvailable={assistantVoice}
          chats={chatsFor(recent)}
          setChats={(update) => setRecent((current) => ({ country, chats: update(chatsFor(current)) }))}
          buttonRef={buttonRef}
        />
      )}
      {state === "failed" && !open && (
        <p role="alert" className="fixed right-4 bottom-20 z-[45] max-w-64 rounded-xl border border-border bg-card px-3 py-2 text-sm text-foreground shadow-lg sm:right-5 sm:bottom-22">
          The chat could not be opened. Check your connection and try again.
        </p>
      )}
      <button
        ref={buttonRef}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-busy={state === "loading"}
        aria-label={open ? "Close NoboJatra AI" : "Open NoboJatra AI"}
        title="NoboJatra AI"
        onPointerEnter={prepare}
        onFocus={prepare}
        onClick={() => {
          if (open) setOpen(false);
          else if (state !== "loading") void openPanel();
        }}
        className={cn(
          "fixed right-4 bottom-4 z-[45] flex size-14 items-center justify-center rounded-full bg-primary text-primary-foreground shadow-lg transition-colors hover:bg-primary/90 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none sm:right-5 sm:bottom-5",
          open && "max-sm:hidden",
        )}
      >
        {open ? <X className="size-6" aria-hidden /> : state === "loading" ? <Loader2 className="size-6 motion-safe:animate-spin" aria-hidden /> : (
          <span className="flex flex-col items-center gap-0.5" aria-hidden>
            <Route className="size-6" />
            <span className="text-xs leading-none font-bold">AI</span>
          </span>
        )}
      </button>
    </>
  );
}
