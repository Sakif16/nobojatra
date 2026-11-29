import {
  MAX_COMFORT,
  type Lead,
  type RankableRide,
  type RankingSummary,
  type RankingWeights,
  type RideRank,
  type RiskBasis,
  type TravelPriority,
} from "@/lib/ranking-core";

/**
 * What the ranking says in words. Every sentence comes from the values that
 * decided the order, so the explanation can't drift from the rule.
 */

type Ranked = RankableRide & RideRank;
type FormatMoney = (amount: number) => string;

// The words the Profile priority uses, so the rule reads like the setting.
const METRICS: TravelPriority[] = ["time", "cost", "comfort"];

function join(parts: string[]) {
  return parts.length < 2 ? parts.join("") : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
}

const sentence = (text: string) => `${text.charAt(0).toUpperCase()}${text.slice(1)}.`;

/** Whole percentages that always add up to 100. */
export function getWeightPercents(weights: RankingWeights): Array<{ metric: TravelPriority; percent: number }> {
  const used = METRICS.filter((metric) => weights[metric] > 0).sort((a, b) => weights[b] - weights[a]);
  const percents = used.map((metric) => ({ metric, percent: Math.round(weights[metric] * 100) }));

  if (percents.length > 0) percents[0].percent += 100 - percents.reduce((sum, { percent }) => sum + percent, 0);
  return percents;
}

const EXCLUDED_TEXT: Record<TravelPriority, Record<string, string>> = {
  time: {
    no_traffic: "No live traffic, so time isn't compared.",
    same: "Every ride has the same travel time, so time isn't compared.",
    unknown: "Some travel times are missing, so time isn't compared.",
  },
  cost: {
    same: "Every ride has the same estimated fare, so cost isn't compared.",
    unknown: "Some fares are missing, so cost isn't compared.",
  },
  comfort: {
    same: "Every ride has the same comfort rating, so comfort isn't compared.",
    unknown: "Some comfort ratings are missing, so comfort isn't compared.",
  },
};

function describeRisk(basis: RiskBasis) {
  if (basis === "weather_and_traffic") return "Weather and traffic risk can lower a score slightly.";
  if (basis === "weather") return "Weather risk can lower a score slightly. Traffic is unknown, so it isn't counted.";
  if (basis === "traffic") return "Traffic risk can lower a score slightly. Weather is unknown, so it isn't counted.";
  return "Weather and traffic are unknown, so risk isn't counted.";
}

/** Why time isn't compared, short enough for its button. Null when it is. */
export function describeTimeExclusion(summary: RankingSummary): string | null {
  const reason = summary.excluded.time;

  if (!reason) return null;
  if (reason === "no_traffic") return "no live traffic";
  return reason === "same" ? "same for every ride" : "some times missing";
}

/**
 * The rule in short: what was compared, what wasn't and why, and the weights
 * used. `shownCount` is set when filters hide some rides.
 */
export function describeRanking(
  summary: RankingSummary,
  { shownCount }: { shownCount?: number } = {},
): string {
  const scope = shownCount === undefined ? [] : [`Comparing only the ${shownCount} rides shown.`];
  const excluded = METRICS.flatMap((metric) => {
    const reason = summary.excluded[metric];
    return reason ? [EXCLUDED_TEXT[metric][reason] ?? ""] : [];
  }).filter(Boolean);

  if (!summary.comparable) {
    return [...scope, ...excluded, "Nothing tells these rides apart, so they aren't ranked. They're listed by estimated fare."].join(" ");
  }

  const shares = join(getWeightPercents(summary.weights).map(({ metric, percent }) => `${percent}% ${metric}`));

  return [...scope, ...excluded, `Ranked ${shares}.`].join(" ");
}

/**
 * The rest of the rule: risk, where comfort ratings come from, and what set
 * the weights. `forThisTrip` is set when the priority was chosen on this page
 * instead of in Profile. Null when nothing was ranked.
 */
export function describeRankingDetails(
  summary: RankingSummary,
  basis: RiskBasis,
  { forThisTrip = false }: { forThisTrip?: boolean } = {},
): string | null {
  if (!summary.comparable) return null;

  return [
    describeRisk(basis),
    ...(summary.weights.comfort > 0 ? ["Comfort is the app's own rating for each type of ride, not reviews."] : []),
    forThisTrip
      ? "The priority you chose sets the weights for this trip only."
      : "Your travel priority in Profile sets the weights.",
  ].join(" ");
}

const fareRangesOverlap = (a: RankableRide, b: RankableRide) =>
  a.fare.low <= b.fare.high && b.fare.low <= a.fare.high;

/** What the first ride has over the second, from the measures that counted. */
function getAdvantages(ride: Ranked, other: Ranked, summary: RankingSummary, formatMoney: FormatMoney) {
  const { weights } = summary;
  const saving = Math.round(other.fare.mid - ride.fare.mid);
  const faster = Math.round(other.adjustedDurationMin - ride.adjustedDurationMin);

  return [
    ...(weights.cost > 0 && saving > 0 ? [`costs about ${formatMoney(saving)} less`] : []),
    ...(weights.time > 0 && faster > 0 ? [`is about ${faster} min faster`] : []),
    ...(weights.comfort > 0 && ride.comfortScore > other.comfortScore
      ? [`has a higher comfort rating (${ride.comfortScore} against ${other.comfortScore})`]
      : []),
  ];
}

/**
 * Compares the top two rides when they are too close to call. Null when there
 * is a clear first choice.
 */
export function describeCloseCall(rides: Ranked[], summary: RankingSummary, formatMoney: FormatMoney): string | null {
  const [first, second] = rides;
  if (!summary.comparable || !first?.closeCall || !second?.closeCall) return null;

  const sides = [
    { ride: first, advantages: getAdvantages(first, second, summary, formatMoney) },
    { ride: second, advantages: getAdvantages(second, first, summary, formatMoney) },
  ].filter(({ advantages }) => advantages.length > 0);
  const tradeOff = sides.map(({ ride, advantages }) => `${ride.displayName} ${join(advantages)}`).join(", while ");
  const others = rides.filter((ride) => ride.closeCall).length - 2;

  return [
    `${first.displayName} and ${second.displayName} score about the same.`,
    ...(tradeOff ? [`${tradeOff}.`] : []),
    ...(others > 0 ? [`${others} more ${others === 1 ? "ride is" : "rides are"} just as close.`] : []),
  ].join(" ");
}

/** A warning when the top two fares are close enough for the real prices to swap. */
export function describeFareOverlap(rides: Ranked[], summary: RankingSummary): string | null {
  const [first, second] = rides;

  return summary.comparable && summary.weights.cost > 0 && first && second && fareRangesOverlap(first, second)
    ? "The top two fare ranges overlap, so the final prices could change the order."
    : null;
}

/**
 * Why a ride is where it is, in its own numbers.
 *
 * Differences name what they are measured against. "The next ride" read as the
 * one listed below, which is often not the one with the next-lowest fare.
 */
export function explainRide(
  ride: Ranked,
  rides: Ranked[],
  summary: RankingSummary,
  formatMoney: FormatMoney,
  { isFiltered = false }: { isFiltered?: boolean } = {},
): string | null {
  if (!summary.comparable) return null;

  // With rides hidden, "the lowest fare" would mean one that may not be.
  const shown = isFiltered ? " shown" : "";
  const others = rides.filter((other) => other !== ride);
  const { weights } = summary;
  const reasons: string[] = [];

  if (weights.cost > 0) {
    const lowest = Math.min(...others.map((other) => other.fare.mid));
    const difference = Math.round(ride.fare.mid - lowest);
    if (difference < 0) reasons.push(`about ${formatMoney(-difference)} less than the next-lowest fare${shown}`);
    else if (difference > 0) reasons.push(`about ${formatMoney(difference)} more than the lowest fare${shown}`);
    else reasons.push(`about the same as the lowest other fare${shown}`);
  }

  if (weights.time > 0) {
    const shortest = Math.min(...others.map((other) => other.adjustedDurationMin));
    const difference = Math.round(ride.adjustedDurationMin - shortest);
    if (difference < 0) reasons.push(`about ${-difference} min faster than the next-fastest ride${shown}`);
    else if (difference > 0) reasons.push(`about ${difference} min slower than the fastest${isFiltered ? " ride shown" : ""}`);
    else reasons.push(`about as fast as the fastest other ride${shown}`);
  }

  if (weights.comfort > 0) reasons.push(`comfort ${ride.comfortScore} out of ${MAX_COMFORT}`);

  // Said only when it would show in a score out of 100.
  const penalty = Math.round(ride.riskPenalty * 100);
  if (penalty > 0) reasons.push(`risk takes off ${penalty} point${penalty === 1 ? "" : "s"}`);

  return reasons.map(sentence).join(" ");
}

const pick = (lead: Lead, clear: string, among: string) =>
  lead === "clear" ? [clear] : lead === "among" ? [among] : [];

/** Up to three points for a ride and two against, with no claim its readings can't support. */
export function describeProsAndCons(
  ride: Ranked & {
    riskBand: "low" | "moderate" | "high";
    riskBasis: RiskBasis;
    weatherRestricted: boolean;
    restrictionReason: string | null;
  },
  { hasWeatherReading, isFiltered = false }: { hasWeatherReading: boolean; isFiltered?: boolean },
): { pros: string[]; cons: string[] } {
  const { leads, riskBand, riskBasis } = ride;
  // These compare a ride with the others, so they say when some are hidden.
  const shown = isFiltered ? " shown" : "";
  const pros = [
    ...pick(leads.cost, `Lowest estimated fare${shown}`, `Among the lowest fares${shown}`),
    ...pick(leads.time, `Shortest estimated time${shown}`, `Among the shortest times${shown}`),
    ...pick(leads.comfort, `Highest comfort rating${shown}`, `Joint-highest comfort rating${shown}`),
  ];
  const cons = pick(ride.dearest, `Highest estimated fare${shown}`, `Among the highest fares${shown}`);

  // Already said if it has the highest rating.
  if (!leads.comfort && ride.comfortScore >= 4) pros.push("High comfort rating");
  // Only a band built from both readings can vouch for the whole trip.
  if (riskBand === "low" && riskBasis === "weather_and_traffic") pros.push("Low weather/traffic score");
  else if (riskBand === "low" && riskBasis === "weather") pros.push("Low weather score");
  // "No caution" is a statement about the weather, so it needs a reading.
  if (hasWeatherReading && !ride.weatherRestricted) pros.push("No weather caution");

  if (ride.weatherRestricted) cons.push(ride.restrictionReason ?? "Weather caution advised");
  if (riskBand === "high") {
    cons.push(
      riskBasis === "weather"
        ? "Elevated weather risk"
        : riskBasis === "traffic"
          ? "Elevated traffic risk"
          : "Elevated traffic/weather risk",
    );
  }
  if (ride.comfortScore <= 2) cons.push("Lower comfort rating");

  return { pros: [...new Set(pros)].slice(0, 3), cons: [...new Set(cons)].slice(0, 2) };
}
