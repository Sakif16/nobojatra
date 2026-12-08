import type { OllamaTool } from "@/lib/assistant/ollama";
import { normalizePlaceQuery } from "@/lib/assistant/places";
import { PLAN_PARAMETERS, validatePlanArgs } from "@/lib/assistant/plan-arguments";
import type { ToolContext, ToolOutcome } from "@/lib/assistant/tools";
import type { ResolvedPlace } from "@/lib/assistant/types";
import { isInsideServiceArea } from "@/lib/trip-input";

const MAX_OPTIONS = 4;
const MAX_OPTION_CHARS = 300;
const MAX_QUESTION_CHARS = 240;

export const ASK_QUESTION_TOOL: OllamaTool = {
  type: "function",
  function: {
    name: "ask_question",
    description: "Ask one necessary question with clickable answers. Include place_area and place_role for a broad trip location.",
    parameters: {
      type: "object",
      properties: {
        question: { type: "string", maxLength: MAX_QUESTION_CHARS, description: "Question in the user's language." },
        place_area: { type: "string", maxLength: 60, description: "Area already named by the user. Omit for non-geographic or saved place choices." },
        place_role: { type: "string", enum: ["origin", "destination", "stop"], description: "Required with place_area." },
        plan: {
          ...PLAN_PARAMETERS,
          description: "Full itinerary and settings. Put place_area in the unresolved endpoint or stop.",
        },
        options: {
          type: "array",
          items: { type: "string", maxLength: MAX_OPTION_CHARS },
          minItems: 2,
          maxItems: MAX_OPTIONS,
          description: "Distinct answers. For place_area, suggest real places within it. Skip Other.",
        },
      },
      required: ["question", "options"],
    },
  },
};

function inlineText(value: unknown, max: number) {
  if (typeof value !== "string") return "";
  const text = value.replace(/\s+/g, " ").trim();
  return text.length <= max ? text : "";
}

function questionOptions(rawOptions: unknown, maxChars = MAX_OPTION_CHARS) {
  if (!Array.isArray(rawOptions)) return [];
  const options: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawOptions) {
    const option = inlineText(raw, maxChars);
    const key = option.toLowerCase();
    if (!option || seen.has(key)) continue;
    seen.add(key);
    options.push(option);
    if (options.length >= MAX_OPTIONS) break;
  }
  return options;
}

export function askQuestion(
  context: Pick<ToolContext, "emit">,
  rawQuestion: unknown,
  rawOptions: unknown,
  details: object = {},
): ToolOutcome | null {
  const question = inlineText(rawQuestion, MAX_QUESTION_CHARS);
  const options = questionOptions(rawOptions);
  if (!question || options.length < 2) return null;

  context.emit({ type: "card", card: { kind: "question", question, options } });
  return { content: JSON.stringify({ status: "needs_user_choice", ...details }), stop: { reply: question } };
}

function containsPlaceName(label: string, name: string) {
  const words = (value: string) => ` ${normalizePlaceQuery(value).replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim()} `;
  return words(label).includes(words(name));
}

/** Turn suggested names into actual places before making them selectable. */
export async function askPlaceQuestion(context: ToolContext, args: Record<string, unknown>): Promise<ToolOutcome | null> {
  const area = inlineText(args.place_area, 60);
  const role = args.place_role;
  if (!area || (role !== "origin" && role !== "destination" && role !== "stop")) return null;
  const asked = inlineText(args.question, MAX_QUESTION_CHARS);
  const question = asked.endsWith("?") ? asked : context.replyLanguage === "bn"
    ? `“${area}”-এর কোন জায়গাটি বোঝাচ্ছেন?`
    : `Which place in ${area} do you mean?`;

  const options: ResolvedPlace[] = [];
  for (const name of questionOptions(args.options, 60)) {
    const candidate = name.split(",")[0].trim();
    if (!candidate || normalizePlaceQuery(candidate) === normalizePlaceQuery(area) || `${candidate}, ${area}`.length > 120) continue;
    context.signal?.throwIfAborted();
    const result = await context.deps.searchPlaces(`${candidate}, ${area}`, context.country);
    if (!result.ok) break;
    const match = result.results.find((place) =>
      containsPlaceName(place.label.split(",")[0], candidate) && containsPlaceName(place.label, area) && isInsideServiceArea(place, context.country)
    );
    if (match && !options.some((place) => place.label === match.label || (place.lat === match.lat && place.lng === match.lng))) {
      options.push({ label: match.label, lat: match.lat, lng: match.lng });
    }
  }

  if (options.length) {
    const input = args.plan;
    const checked = input && typeof input === "object" && !Array.isArray(input)
      ? validatePlanArgs(input as Record<string, unknown>)
      : null;
    const plan = checked?.ok ? checked.value : undefined;
    const places = plan ? (role === "stop" ? plan.stops : [plan[role]]) : [];
    context.emit({ type: "card", card: {
      kind: "place-choice", question, role, query: area, options,
      ...(places.some((place) => normalizePlaceQuery(place) === normalizePlaceQuery(area)) ? { plan } : {}),
    } });
  }
  return { content: JSON.stringify({ status: "needs_user_choice", place: area }), stop: { reply: question } };
}
