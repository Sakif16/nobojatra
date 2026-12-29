"use client";

import { Loader2, Mic, Square } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { VOICE_CONTENT_TYPE, VOICE_MAX_SECONDS, type VoiceLanguage } from "@/lib/assistant/voice-audio";
import { startVoiceRecording, type VoiceRecording } from "@/lib/assistant/voice-recording";
import { requestJson, RequestError } from "@/lib/request-error";
import { cn } from "@/lib/utils";

type Phase = "idle" | "permission" | "recording" | "transcribing";

type ActiveRecording = {
  controller: AbortController;
  language: VoiceLanguage;
  recording?: VoiceRecording;
  timer?: ReturnType<typeof setTimeout>;
};

function release(active: ActiveRecording | null) {
  if (!active) return;
  clearTimeout(active.timer);
  active.controller.abort();
}

function recordingError(error: unknown) {
  if (error instanceof RequestError) return error.failure.message;
  if (error instanceof DOMException) {
    if (error.name === "NotAllowedError") return "Microphone access was blocked. Allow it in your browser and try again.";
    if (error.name === "NotFoundError") return "No microphone was found. Connect one or type your message.";
    if (error.name === "NotSupportedError") return "Microphone recording is unavailable. Try opening the app over HTTPS or using another browser.";
  }
  return "The recording could not be read. Please try again.";
}

export default function AssistantVoiceInput({ language, onLanguageChange, onTranscript }: {
  language: VoiceLanguage;
  onLanguageChange: (language: VoiceLanguage) => void;
  onTranscript: (text: string) => void;
}) {
  const [phase, setPhase] = useState<Phase>("idle");
  const [error, setError] = useState<string | null>(null);
  const activeRef = useRef<ActiveRecording | null>(null);

  useEffect(() => () => {
    const active = activeRef.current;
    activeRef.current = null;
    release(active);
  }, []);

  function cancel() {
    const active = activeRef.current;
    activeRef.current = null;
    release(active);
    setPhase("idle");
  }

  async function transcribe(active: ActiveRecording) {
    if (activeRef.current !== active || !active.recording) return;
    clearTimeout(active.timer);
    const recording = active.recording;
    active.recording = undefined;
    setPhase("transcribing");
    try {
      const audio = await recording.stop();
      const { text } = await requestJson<{ text: string }>("/api/assistant/transcribe", {
        method: "POST",
        headers: { "Content-Type": VOICE_CONTENT_TYPE, "X-Voice-Language": active.language },
        body: audio,
        signal: active.controller.signal,
        fallback: "The recording could not be transcribed. Please try again.",
      });
      if (activeRef.current === active) onTranscript(text);
    } catch (cause) {
      if (activeRef.current === active) setError(recordingError(cause));
    } finally {
      if (activeRef.current === active) cancel();
    }
  }

  async function record() {
    if (activeRef.current) return;
    const active: ActiveRecording = { controller: new AbortController(), language };
    activeRef.current = active;
    setError(null);
    setPhase("permission");
    try {
      active.recording = await startVoiceRecording(active.controller.signal);
      if (activeRef.current !== active) return;
      setPhase("recording");
      active.timer = setTimeout(() => { void transcribe(active); }, VOICE_MAX_SECONDS * 1000);
    } catch (cause) {
      if (activeRef.current === active) {
        setError(recordingError(cause));
        cancel();
      }
    }
  }

  const recording = phase === "recording";
  const micLabel = recording ? "Stop recording" : "Record voice message";
  return (
    <>
      <button
        type="button"
        aria-label={micLabel}
        title={micLabel}
        disabled={phase === "permission" || phase === "transcribing"}
        onClick={() => {
          const active = activeRef.current;
          if (recording && active) void transcribe(active);
          else void record();
        }}
        className={cn(
          "col-start-2 row-start-1 flex size-11 items-center justify-center rounded-xl border border-border bg-background/60 text-foreground hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50",
          recording && "border-primary/50 bg-primary/10 text-primary",
        )}
      >
        {recording ? <Square className="size-3.5 fill-current" aria-hidden /> : <Mic className="size-4" aria-hidden />}
      </button>
      {phase !== "idle" && (
        <div className="col-span-full row-start-2 mt-2 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs">
          <span role="status" className="inline-flex items-center gap-1.5 text-muted-foreground">
            {phase === "transcribing" && <Loader2 className="size-3.5 motion-safe:animate-spin" aria-hidden />}
            {phase === "permission" ? "Waiting for microphone access…" : recording ? `Recording · ${VOICE_MAX_SECONDS}s max` : "Transcribing…"}
          </span>
          {recording && (
            <select
              aria-label="Voice language"
              value={language}
              className="min-h-11 rounded-md border border-input bg-background px-2 text-foreground focus-visible:outline-2 focus-visible:outline-ring"
              onChange={(event) => {
                const selected = event.target.value as VoiceLanguage;
                onLanguageChange(selected);
                if (activeRef.current) activeRef.current.language = selected;
              }}
            >
              <option value="auto">Auto (English or বাংলা)</option>
              <option value="bn" lang="bn">বাংলা</option>
              <option value="en">English</option>
            </select>
          )}
          <button type="button" onClick={cancel} className="min-h-11 px-2 text-foreground underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-ring">
            {recording ? "Discard" : "Cancel"}
          </button>
        </div>
      )}
      {error && <p role="alert" className="col-span-full row-start-2 mt-2 text-xs text-destructive-text">{error}</p>}
    </>
  );
}
