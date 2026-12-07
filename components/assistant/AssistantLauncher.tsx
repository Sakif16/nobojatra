"use client";

import { Dialog } from "@base-ui/react/dialog";
import { ArrowLeft, History, Loader2, MapPin, Plus, Route, Send, Square, X } from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { useCountry } from "@/components/country/CountryProvider";
import { useServerFeatures } from "@/components/features/FeatureProvider";
import { useAssistantPlanner, type MappedWeather } from "@/components/map/AssistantPlannerProvider";
import { buttonVariants } from "@/components/ui/button";
import {
  ASSISTANT_LIMITS,
  type AssistantCard,
  type AssistantEvent,
  type ChatDetail,
  type ChatSummary,
  type ResolvedPlace,
  type StoredMessage,
  type Suggestion,
  type TrafficRouteCard,
  type TripCard,
} from "@/lib/assistant/types";
import type { CountryCode } from "@/lib/country-config";
import { cn } from "@/lib/utils";
import { getErrorMessage } from "@/lib/request-error";
import type { VoiceLanguage } from "@/lib/assistant/voice-audio";
import { AccountDetails, PlaceChoice, QuestionChoices, TripResult } from "./AssistantCards";
import AssistantVoiceInput from "./AssistantVoiceInput";
import AssistantWeatherCard from "./AssistantWeatherCard";
import ChatList from "./ChatList";

/**
 * The trip assistant's chat button and panel, on every signed-in page.
 *
 * Chats are stored on the server against the account (30 days), so opening
 * the panel resumes the latest one for the current country, on any device.
 * The panel sends only the new message and the chat id; the server keeps the
 * history. See docs/AI_ASSISTANT_V2_PLAN.md.
 */

type Entry =
  | { id: number; kind: "user"; text: string }
  | { id: number; kind: "assistant"; text: string; streaming?: boolean }
  /** `pricedAt` is set for cards restored from an earlier visit: their prices are a snapshot. */
  | { id: number; kind: "card"; card: AssistantCard; pricedAt: string | null }
  | { id: number; kind: "error"; text: string };

type SendExtras = {
  pick?: { query: string; place: ResolvedPlace };
  focusTrip?: { tripHistoryId: string; routeId: string };
};

const EXAMPLES: Record<CountryCode, [string, string]> = {
  BD: ["Dhanmondi", "Gulshan"],
  UK: ["St Pancras", "Waterloo station"],
  US: ["Times Square", "Central Park"],
};

let nextId = 1;

/** Reads newline-delimited JSON events from a streamed response. */
async function* readEvents(response: Response): AsyncGenerator<AssistantEvent> {
  const reader = response.body?.getReader();
  if (!reader) return;
  const decoder = new TextDecoder();
  let buffer = "";

  try {
    while (true) {
    const { value, done } = await reader.read();
    buffer += decoder.decode(value ?? new Uint8Array(), { stream: !done });
    let newline = buffer.indexOf("\n");
    while (newline !== -1) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line) {
        try {
          yield JSON.parse(line) as AssistantEvent;
        } catch {
          // A partial or garbled line is skipped; the rest of the answer still shows.
        }
      }
      newline = buffer.indexOf("\n");
    }
      if (done) break;
    }
    if (buffer.trim()) yield JSON.parse(buffer) as AssistantEvent;
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** A stored chat, as the entries the panel shows. */
function toEntries(messages: StoredMessage[]): Entry[] {
  return messages.flatMap((message): Entry[] => {
    if (message.role === "user") return [{ id: nextId++, kind: "user", text: message.text }];
    const cards: Entry[] = message.cards.map((card) => ({ id: nextId++, kind: "card", card, pricedAt: message.createdAt }));
    const shownAsQuestion = message.cards.some((card) => (card.kind === "question" || card.kind === "place-choice") && card.question === message.text);
    const text: Entry[] = message.text && !shownAsQuestion
      ? [message.error ? { id: nextId++, kind: "error", text: message.text } : { id: nextId++, kind: "assistant", text: message.text }]
      : [];
    return [...cards, ...text];
  });
}

function lastSuggestions(messages: StoredMessage[]): Suggestion[] {
  const last = messages.at(-1);
  return last?.role === "assistant" && !last.error ? last.suggestions : [];
}

async function readError(response: Response, fallback: string) {
  const data = (await response.json().catch(() => null)) as { message?: string } | null;
  return data?.message ?? fallback;
}

export default function AssistantLauncher() {
  const { assistant, assistantVoice } = useServerFeatures();
  const country = useCountry();
  const { assistantOpen: open, setAssistantOpen: setOpen } = useAssistantPlanner();
  if (!assistant) return null;
  // Country changes replace the panel state and cancel its outstanding work
  // immediately, so one country's replies cannot land in another's chat.
  return <AssistantPanel key={country} country={country} open={open} setOpen={setOpen} voiceAvailable={assistantVoice} />;
}

function AssistantPanel({ country, open, setOpen, voiceAvailable }: {
  country: CountryCode;
  open: boolean;
  setOpen: (open: boolean) => void;
  voiceAvailable: boolean;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const { setTripFocus, setWeatherFocus, setTrafficFocus } = useAssistantPlanner();
  const [view, setView] = useState<"chat" | "list">("chat");
  const [chatId, setChatId] = useState<string | null>(null);
  const [entries, setEntries] = useState<Entry[]>([]);
  const [suggestions, setSuggestions] = useState<Suggestion[]>([]);
  // The country whose latest chat has been loaded; another one means loading.
  const [loadedFor, setLoadedFor] = useState<CountryCode | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [openingChat, setOpeningChat] = useState(false);
  const [chats, setChats] = useState<ChatSummary[] | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [input, setInput] = useState("");
  const [voiceSession, setVoiceSession] = useState(0);
  const [voiceLanguage, setVoiceLanguage] = useState<VoiceLanguage>("auto");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const loadVersion = useRef(0);

  const loading = openingChat || (loadedFor !== country && !loadError);
  const showVoice = voiceAvailable && open && view === "chat" && !busy && !loading && !loadError;

  function showPlannerWeather(card: MappedWeather) {
    setTrafficFocus(null);
    setWeatherFocus((previous) => ({ card, revision: (previous?.revision ?? 0) + 1 }));
  }

  function showPlannerTrip(tripHistoryId: string, routeId: string, preview: TripCard | null) {
    setTrafficFocus(null);
    setTripFocus((previous) => ({ tripHistoryId, routeId, preview, revision: (previous?.revision ?? 0) + 1 }));
  }

  function openTrafficRoute(card: TrafficRouteCard) {
    setWeatherFocus(null);
    setTrafficFocus({ ...card });
    openPlannerMap();
  }

  function openPlannerMap() {
    setOpen(false);
    if (pathname === "/") {
      requestAnimationFrame(() => document.getElementById("planner-map")?.scrollIntoView({ block: "start" }));
    } else {
      router.push("/#planner-map");
    }
  }

  // Resume the latest chat for this country when the panel opens, and again
  // after a country switch.
  useEffect(() => {
    if (!open || loadedFor === country) return;
    let cancelled = false;
    const version = ++loadVersion.current;
    const controller = new AbortController();

    (async () => {
      try {
        const listed = await fetch("/api/assistant/conversations", { signal: controller.signal, cache: "no-store" });
        if (!listed.ok) throw new Error(await readError(listed, "Your chats could not be loaded."));
        const { chats: found } = (await listed.json()) as { chats: ChatSummary[] };
        let detail: ChatDetail | null = null;
        if (found[0]) {
          const response = await fetch(`/api/assistant/conversations/${found[0].id}`, { signal: controller.signal, cache: "no-store" });
          if (!response.ok) throw new Error(await readError(response, "Your chat could not be loaded."));
          detail = ((await response.json()) as { chat: ChatDetail }).chat;
        }
        if (cancelled || version !== loadVersion.current) return;
        setChats(found);
        setChatId(detail?.id ?? null);
        setEntries(detail ? toEntries(detail.messages) : []);
        setSuggestions(detail ? lastSuggestions(detail.messages) : []);
        setLoadError(null);
        setLoadedFor(country);
      } catch (error) {
        if (!cancelled && version === loadVersion.current) setLoadError(getErrorMessage(error, "Your chats could not be loaded."));
      }
    })();

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [open, country, loadedFor, reloadKey]);

  useEffect(() => {
    if (open && view === "chat" && !loading) inputRef.current?.focus();
  }, [open, view, loading]);

  useEffect(() => {
    const list = listRef.current;
    if (list) list.scrollTop = list.scrollHeight;
  }, [entries, status, suggestions]);

  useEffect(() => () => {
    loadVersion.current++;
    const active = abortRef.current;
    abortRef.current = null;
    active?.abort();
  }, []);

  function changeOpen(nextOpen: boolean) {
    if (nextOpen && !busy) setLoadedFor(null);
    setOpen(nextOpen);
  }

  function retryLoad() {
    setLoadError(null);
    setLoadedFor(null);
    setReloadKey((key) => key + 1);
  }

  function startOver() {
    loadVersion.current++;
    setVoiceSession((current) => current + 1);
    const active = abortRef.current;
    abortRef.current = null;
    active?.abort();
    setChatId(null);
    setLoadedFor(country);
    setOpeningChat(false);
    setLoadError(null);
    setInput("");
    setEntries([]);
    setSuggestions([]);
    setView("chat");
    setStatus(null);
    setBusy(false);
  }

  async function showList() {
    const version = ++loadVersion.current;
    setView("list");
    setListError(null);
    setChats(null);
    try {
      const response = await fetch("/api/assistant/conversations");
      if (!response.ok) throw new Error(await readError(response, "Your chats could not be loaded."));
      const data = (await response.json()) as { chats: ChatSummary[] };
      if (version === loadVersion.current) setChats(data.chats);
    } catch (error) {
      if (version === loadVersion.current) setListError(getErrorMessage(error, "Your chats could not be loaded."));
    }
  }

  async function openChat(id: string) {
    const version = ++loadVersion.current;
    const active = abortRef.current;
    abortRef.current = null;
    active?.abort();
    setBusy(false);
    setOpeningChat(true);
    setLoadError(null);
    setView("chat");
    setEntries([]);
    setSuggestions([]);
    setStatus("Loading chat…");
    try {
      const response = await fetch(`/api/assistant/conversations/${id}`);
      if (!response.ok) throw new Error(await readError(response, "That chat could not be loaded."));
      const { chat } = (await response.json()) as { chat: ChatDetail };
      if (version !== loadVersion.current) return;
      setChatId(chat.id);
      setEntries(toEntries(chat.messages));
      setSuggestions(lastSuggestions(chat.messages));
    } catch (error) {
      if (version !== loadVersion.current) return;
      setChatId(null);
      setLoadError(getErrorMessage(error, "That chat could not be loaded."));
    } finally {
      if (version === loadVersion.current) {
        setLoadedFor(country);
        setOpeningChat(false);
        setStatus(null);
      }
    }
  }

  async function removeChat(chat: ChatSummary) {
    try {
      const response = await fetch(`/api/assistant/conversations/${chat.id}`, { method: "DELETE" });
      if (!response.ok && response.status !== 404) throw new Error(await readError(response, "That chat could not be deleted."));
      setChats((current) => current?.filter((item) => item.id !== chat.id) ?? null);
      if (chat.id === chatId) {
        const active = abortRef.current;
        abortRef.current = null;
        active?.abort();
        setBusy(false);
        setStatus(null);
        setChatId(null);
        setEntries([]);
        setSuggestions([]);
      }
    } catch (error) {
      setListError(getErrorMessage(error, "That chat could not be deleted."));
    }
  }

  async function send(text: string, extras: SendExtras = {}) {
    const message = text.trim().slice(0, ASSISTANT_LIMITS.messageChars);
    if (!message || abortRef.current || loading || loadError || view !== "chat") return;

    setEntries((current) => [...current, { id: nextId++, kind: "user", text: message }]);
    setSuggestions([]);
    setInput("");
    setBusy(true);
    setStatus("Thinking…");

    const controller = new AbortController();
    abortRef.current = controller;
    let streamingId: number | null = null;
    const dropStreaming = () => {
      if (streamingId === null) return;
      const id = streamingId;
      streamingId = null;
      setEntries((current) => current.filter((entry) => entry.id !== id));
    };

    try {
      const response = await fetch("/api/assistant", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId: chatId, message, ...extras }),
        signal: controller.signal,
      });

      if (!response.ok) {
        // A chat deleted elsewhere, or from another country: the next message starts a new one.
        if (response.status === 404) setChatId(null);
        throw new Error(await readError(response, "The trip assistant is unavailable right now."));
      }

      let completed = false;
      let question: string | undefined;
      let mapRoute: Extract<AssistantEvent, { type: "open-map" }> | undefined;
      let weather: MappedWeather | undefined;
      let trafficRoute: TrafficRouteCard | undefined;
      const trips: TripCard[] = [];
      for await (const event of readEvents(response)) {
        if (abortRef.current !== controller) break;
        if (event.type === "conversation") {
          setChatId(event.id);
        } else if (event.type === "status") {
          setStatus(event.text);
        } else if (event.type === "delta") {
          if (streamingId === null) {
            const id = nextId++;
            streamingId = id;
            setEntries((current) => [...current, { id, kind: "assistant", text: event.text, streaming: true }]);
          } else {
            const id = streamingId;
            setEntries((current) => current.map((entry) => (entry.id === id && entry.kind === "assistant" ? { ...entry, text: entry.text + event.text } : entry)));
          }
        } else if (event.type === "reset") {
          dropStreaming();
        } else if (event.type === "card") {
          if (event.card.kind === "question" || event.card.kind === "place-choice") question = event.card.question;
          if (event.card.kind === "weather" && event.card.map) weather = { ...event.card, map: event.card.map };
          if (event.card.kind === "traffic-route") trafficRoute = event.card;
          if (event.card.kind === "trip") trips.push(event.card);
          if (event.card.kind === "saved-plan") window.dispatchEvent(new Event("notifications:refresh"));
          setEntries((current) => [...current, { id: nextId++, kind: "card", card: event.card, pricedAt: null }]);
        } else if (event.type === "open-map") {
          mapRoute = event;
        } else if (event.type === "reply") {
          // The cleaned reply replaces what was streamed.
          dropStreaming();
          if (event.text && event.text !== question) setEntries((current) => [...current, { id: nextId++, kind: "assistant", text: event.text }]);
        } else if (event.type === "suggestions") {
          setSuggestions(event.items);
        } else if (event.type === "error") {
          dropStreaming();
          setEntries((current) => [...current, { id: nextId++, kind: "error", text: event.message }]);
        } else if (event.type === "done") {
          completed = true;
        }
      }
      if (!completed && abortRef.current === controller) throw new Error("The connection ended before the answer was complete. Reopen this chat from Recent to check what was saved.");
      if (completed && abortRef.current === controller && !controller.signal.aborted) {
        if (mapRoute) {
          const { tripHistoryId, routeId } = mapRoute;
          showPlannerTrip(tripHistoryId, routeId, trips.findLast((trip) => trip.tripHistoryId === tripHistoryId && trip.routeId === routeId) ?? null);
          if (!weather) setWeatherFocus(null);
          if (weather) showPlannerWeather(weather);
          setOpen(false);
          const query = new URLSearchParams({ tripHistoryId, routeId, showFares: "1" });
          router.push(`/?${query}#planner-map`);
        } else if (trafficRoute) {
          openTrafficRoute(trafficRoute);
        } else if (weather) {
          showPlannerWeather(weather);
          openPlannerMap();
        }
      }
    } catch (error) {
      if (abortRef.current !== controller) return;
      dropStreaming();
      if (controller.signal.aborted) {
        if (abortRef.current === controller) {
          setEntries((current) => [...current, { id: nextId++, kind: "error", text: "Stopped." }]);
        }
      } else {
        setEntries((current) => [...current, { id: nextId++, kind: "error", text: getErrorMessage(error, "Something went wrong.") }]);
      }
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
        setBusy(false);
        setStatus(null);
      }
    }
  }

  function stop() {
    abortRef.current?.abort();
  }

  /** A place picked from chips: the server remembers it for this chat, then the trip is asked for again. */
  function pickPlace(query: string, place: ResolvedPlace) {
    void send(`For "${query}", use ${place.label.split(",")[0]}.`, { pick: { query, place } });
  }

  function applySuggestion(item: Suggestion) {
    if (item.fill) {
      setInput(item.message);
      inputRef.current?.focus();
      return;
    }
    void send(item.message);
  }

  const [from, to] = EXAMPLES[country];
  const examples = [
    "When is my next scheduled trip?",
    "What are my saved Home and Work addresses?",
    `Will it rain in ${from} tomorrow?`,
    `Find a ride from ${from} to ${to}`,
  ];

  return (
    <Dialog.Root open={open} onOpenChange={changeOpen} modal={false} disablePointerDismissal>
      <Dialog.Portal>
        <Dialog.Popup
          initialFocus={() => view === "chat" && !loading && !loadError ? inputRef.current : true}
          finalFocus={buttonRef}
          inert={!open}
          className={cn(
            "fixed inset-x-0 bottom-0 z-[45] flex h-[85dvh] origin-bottom flex-col rounded-t-2xl border border-border bg-card shadow-2xl outline-none sm:inset-x-auto sm:right-5 sm:bottom-24 sm:h-[min(620px,calc(100dvh-8rem))] sm:w-[400px] sm:origin-bottom-right sm:rounded-2xl",
            "motion-safe:transition-[opacity,translate,scale] motion-safe:duration-200 motion-safe:ease-out",
            "motion-safe:data-[starting-style]:translate-y-5 motion-safe:data-[starting-style]:opacity-0 motion-safe:sm:data-[starting-style]:scale-[0.98]",
            "motion-safe:data-[ending-style]:translate-y-5 motion-safe:data-[ending-style]:opacity-0 motion-safe:sm:data-[ending-style]:scale-[0.98]",
          )}
        >
          <header className="flex items-center gap-1 border-b border-border px-3 py-1.5 sm:py-2.5">
            {view === "list" ? (
              <button type="button" onClick={() => setView("chat")} aria-label="Back to the chat" className="inline-flex size-11 shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:bg-muted hover:text-foreground">
                <ArrowLeft className="size-4" aria-hidden />
              </button>
            ) : (
              <Route className="ml-1 size-4 text-primary" aria-hidden />
            )}
            <Dialog.Title className="ml-1 min-w-0 flex-1 text-sm font-semibold text-foreground">{view === "list" ? "Recent chats" : "NoboJatra AI"}</Dialog.Title>
            {view === "chat" && (
              <button type="button" aria-label="Recent chats" disabled={loading || busy} onClick={() => void showList()} className="flex min-h-11 min-w-11 items-center justify-center gap-1 rounded-lg px-2 text-xs text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50">
                <History className="size-4" aria-hidden /> <span className="hidden sm:inline">Recent</span>
              </button>
            )}
            <button type="button" aria-label="New chat" onClick={startOver} className="flex min-h-11 min-w-11 items-center justify-center gap-1 rounded-lg px-2 text-xs text-muted-foreground hover:bg-muted hover:text-foreground">
              <Plus className="size-4" aria-hidden /> <span className="hidden sm:inline">New chat</span>
            </button>
            <Dialog.Close aria-label="Close NoboJatra AI" className="inline-flex size-11 shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:bg-muted hover:text-foreground">
              <X className="size-5" aria-hidden />
            </Dialog.Close>
          </header>

          {view === "list" ? (
            <div className="flex-1 overflow-y-auto px-3 py-3">
              <ChatList chats={chats} error={listError} currentId={chatId} onOpen={(id) => void openChat(id)} onDelete={(chat) => void removeChat(chat)} onRetry={() => void showList()} />
            </div>
          ) : (
            <div ref={listRef} className="flex-1 space-y-3 overflow-y-auto px-4 py-3" aria-live="polite">
              {loadError && (
                <div role="alert" className="space-y-2 rounded-xl bg-destructive/10 px-3 py-2 text-sm text-destructive">
                  <p>{loadError}</p>
                  <button type="button" onClick={retryLoad} className="font-medium underline">Try again</button>
                </div>
              )}
              {loading && (
                <div className="space-y-2" aria-hidden="true">
                  <div className="ml-auto h-8 w-2/3 rounded-2xl bg-muted motion-safe:animate-pulse" />
                  <div className="h-24 rounded-xl bg-muted motion-safe:animate-pulse" />
                </div>
              )}
              {!loading && !loadError && entries.length === 0 && !status && (
                <div className="space-y-3">
                  <p className="text-sm text-muted-foreground">Ask about your profile, trips, weather or traffic.</p>
                  <div className="flex flex-col items-start gap-2">
                    {examples.map((example) => (
                      <button key={example} type="button" onClick={() => void send(example)} className="rounded-full border border-border px-3 py-1.5 text-left text-xs text-foreground hover:bg-muted">
                        {example}
                      </button>
                    ))}
                  </div>
                </div>
              )}
              {!loading && !loadError && entries.map((entry) => {
                if (entry.kind === "user") {
                  return <p key={entry.id} className="ml-auto w-fit max-w-[85%] rounded-2xl rounded-br-sm bg-primary/15 px-3 py-2 text-sm whitespace-pre-wrap text-foreground">{entry.text}</p>;
                }
                if (entry.kind === "assistant") {
                  return <p key={entry.id} className="max-w-[90%] text-sm whitespace-pre-wrap text-foreground">{entry.text}{entry.streaming && <span className="ml-0.5 inline-block h-3.5 w-1.5 translate-y-0.5 bg-foreground/60 motion-safe:animate-pulse" aria-hidden />}</p>;
                }
                if (entry.kind === "error") {
                  return <p key={entry.id} role={entry.text === "Stopped." ? undefined : "alert"} className={cn("rounded-xl px-3 py-2 text-sm", entry.text === "Stopped." ? "bg-muted text-muted-foreground" : "bg-destructive/10 text-destructive")}>{entry.text}</p>;
                }
                if (entry.card.kind === "place-choice") {
                  return <PlaceChoice key={entry.id} card={entry.card} onPick={pickPlace} onWrite={() => inputRef.current?.focus()} disabled={busy || (entry.card.question !== undefined && entry.id !== entries.at(-1)?.id)} />;
                }
                if (entry.card.kind === "account-details") {
                  return <AccountDetails key={entry.id} card={entry.card} />;
                }
                if (entry.card.kind === "weather") {
                  const { map, ...card } = entry.card;
                  return <AssistantWeatherCard key={entry.id} card={entry.card} onShowOnMap={map ? () => {
                    showPlannerWeather({ ...card, map });
                    openPlannerMap();
                  } : undefined} />;
                }
                if (entry.card.kind === "traffic-route") {
                  const card = entry.card;
                  return <button key={entry.id} type="button" onClick={() => openTrafficRoute(card)} className={cn(buttonVariants({ variant: "outline" }), "min-h-11 self-start")}>
                    <MapPin aria-hidden="true" /> Show traffic route
                  </button>;
                }
                if (entry.card.kind === "question") {
                  return (
                    <QuestionChoices
                      key={entry.id}
                      card={entry.card}
                      onAnswer={(answer) => { inputRef.current?.focus(); void send(answer); }}
                      onWrite={() => inputRef.current?.focus()}
                      disabled={busy || entry.id !== entries.at(-1)?.id}
                    />
                  );
                }
                if (entry.card.kind === "saved-plan") {
                  const query = new URLSearchParams({ tripHistoryId: entry.card.tripHistoryId });
                  return (
                    <Link key={entry.id} href={`/trip-summary?${query}`} onClick={() => setOpen(false)} className={buttonVariants({ size: "sm", variant: "outline", className: "self-start" })}>
                      View saved plan
                    </Link>
                  );
                }
                const card = entry.card;
                const focusTrip = { tripHistoryId: card.tripHistoryId, routeId: card.routeId };
                return (
                  <TripResult
                    key={entry.id}
                    card={card}
                    pricedAt={entry.pricedAt}
                    onRoute={(number) => void send(`Show the fares for route ${number}.`, { focusTrip })}
                    onRefresh={() => void send("Refresh the fares for this trip.", { focusTrip })}
                    onCompare={() => void send("Compare this trip's options for price, comfort, speed and distance.", { focusTrip })}
                    onPick={pickPlace}
                    onNavigate={() => setOpen(false)}
                    onOpenPlanner={() => { showPlannerTrip(card.tripHistoryId, card.routeId, entry.pricedAt ? null : card); setWeatherFocus(null); }}
                    disabled={busy}
                  />
                );
              })}
              {!busy && suggestions.length > 0 && (
                <div role="group" aria-label="Suggested next steps" className="flex flex-wrap gap-1.5">
                  {suggestions.map((item) => (
                    <button key={item.label} type="button" onClick={() => applySuggestion(item)} className="rounded-full border border-primary/40 px-3 py-1 text-xs text-primary hover:bg-primary/10">
                      {item.label}
                    </button>
                  ))}
                </div>
              )}
              {status && (
                <p role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
                  <Loader2 className="size-3.5 motion-safe:animate-spin" aria-hidden /> {status}
                </p>
              )}
            </div>
          )}

          <form
            className="border-t border-border p-3"
            onSubmit={(event) => { event.preventDefault(); if (busy) stop(); else void send(input); }}
          >
            <div className={cn("grid items-end gap-x-2", showVoice ? "grid-cols-[minmax(0,1fr)_auto_auto]" : "grid-cols-[minmax(0,1fr)_auto]")}>
              <label htmlFor="assistant-input" className="sr-only">Message NoboJatra AI</label>
              <textarea
                id="assistant-input"
                ref={inputRef}
                rows={1}
                value={input}
                maxLength={ASSISTANT_LIMITS.messageChars}
                disabled={loading || !!loadError}
                onChange={(event) => setInput(event.target.value)}
                onFocus={() => setView("chat")}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    if (!busy) void send(input);
                  }
                }}
                placeholder="Ask NoboJatra AI…"
                className="col-start-1 row-start-1 max-h-28 min-h-11 resize-none rounded-xl border border-input bg-background/60 px-3 py-2.5 text-base text-foreground outline-none placeholder:text-muted-foreground focus:border-ring disabled:opacity-60 sm:text-sm"
              />
              {showVoice && (
                <AssistantVoiceInput
                  key={voiceSession}
                  language={voiceLanguage}
                  onLanguageChange={setVoiceLanguage}
                  onTranscript={(text) => {
                    setInput((current) => [current.trimEnd(), text].filter(Boolean).join(" ").slice(0, ASSISTANT_LIMITS.messageChars));
                    inputRef.current?.focus();
                  }}
                />
              )}
              {busy ? (
                <button type="submit" aria-label="Stop" title="Stop" className="col-start-2 row-start-1 flex size-11 items-center justify-center rounded-xl border border-border bg-muted text-foreground hover:bg-muted/70">
                  <Square className="size-3.5 fill-current" aria-hidden />
                </button>
              ) : (
                <button type="submit" disabled={!input.trim() || loading || !!loadError} aria-label="Send" className={cn("row-start-1 flex size-11 items-center justify-center rounded-xl bg-primary text-primary-foreground hover:bg-primary/90 disabled:opacity-50", showVoice ? "col-start-3" : "col-start-2")}>
                  <Send className="size-4" aria-hidden />
                </button>
              )}
            </div>
            <p className="mt-2 text-[10px] text-muted-foreground">Chats are saved for 30 days. {voiceAvailable ? "Ollama Cloud or Groq processes messages. Groq transcribes recordings." : "Ollama Cloud processes messages."} Fares are estimates.</p>
          </form>
        </Dialog.Popup>
      </Dialog.Portal>

      <Dialog.Trigger
        ref={buttonRef}
        aria-label={open ? "Close NoboJatra AI" : "Open NoboJatra AI"}
        title="NoboJatra AI"
        className={cn(
          "fixed right-4 bottom-4 z-[45] flex size-14 items-center justify-center rounded-full bg-primary text-primary-foreground shadow-lg transition-colors hover:bg-primary/90 focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none sm:right-5 sm:bottom-5",
          open && "max-sm:hidden",
        )}
      >
        {open ? <X className="size-6" aria-hidden /> : (
          <span className="flex flex-col items-center gap-0.5" aria-hidden>
            <Route className="size-6" />
            <span className="text-[10px] leading-none font-bold">AI</span>
          </span>
        )}
      </Dialog.Trigger>
    </Dialog.Root>
  );
}
