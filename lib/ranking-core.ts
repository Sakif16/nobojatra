/**
 * How rides are ranked, with nothing server-only, so the fares page and the
 * assistant follow one set of rules. lib/route-scoring prepares each ride's
 * time and risk, and passes them here.
 *
 * The rules:
 *
 *   - A measure counts only if it can tell these rides apart. Its weight is
 *     shared among the others. Time used to carry 70% of the default score
 *     even where every ride had the same time, as they all do in Bangladesh.
 *   - Scores are proportional. They used to be stretched from worst to best,
 *     so fares of 300 and 302 scored 1 and 0.
 *   - Small differences are reported as small: see CLOSE_CALL_MARGIN and
 *     CLEAR_GAP.
 */

export type TravelPriority = "time" | "cost" | "comfort";
export type RankingWeights = Record<TravelPriority, number>;
export type BestForTag = "Speed" | "Budget" | "Comfort";

/** Which readings a risk was worked out from. */
export type RiskBasis = "weather_and_traffic" | "weather" | "traffic" | "none";

/** Why a measure was left out of the score. */
export type ExcludedReason =
  /** Every ride has the same value. */
  | "same"
  /** Times need a live traffic reading; without one they are all one estimate. */
  | "no_traffic"
  /** At least one ride has no usable value. */
  | "unknown";

/**
 * Scores this close are a close call, not a win. Fares are estimates with a
 * band either side, so a smaller lead is well inside what they can tell apart.
 */
export const CLOSE_CALL_MARGIN = 0.03;

/** A lead smaller than this share is too small to call the lowest or shortest. */
export const CLEAR_GAP = 0.03;

/** The most that weather and traffic risk can take off a score. */
export const MAX_RISK_PENALTY = 0.1;
const PENALTY_PER_RISK_POINT = 0.03;

export const MAX_COMFORT = 5;

const PRIORITIES: TravelPriority[] = ["time", "cost", "comfort"];

const PRIORITY_WEIGHTS: Record<TravelPriority, RankingWeights> = {
  time: { time: 0.7, cost: 0.15, comfort: 0.15 },
  cost: { time: 0.15, cost: 0.7, comfort: 0.15 },
  comfort: { time: 0.15, cost: 0.15, comfort: 0.7 },
};

const BEST_FOR: Record<TravelPriority, BestForTag> = {
  time: "Speed",
  cost: "Budget",
  comfort: "Comfort",
};

/** What ranking needs to know about a ride. */
export type RankableRide = {
  provider: string;
  vehicleType: string;
  displayName: string;
  comfortScore: number;
  fare: { low: number; mid: number; high: number };
  adjustedDurationMin: number;
  /** What risk takes off the score, from getRiskPenalty. */
  riskPenalty: number;
};

/** Where a ride stands on one measure: ahead alone, level at the front, or neither. */
export type Lead = "clear" | "among" | null;

export type RideRank = {
  /** Between 0 and 1. Only means something against the other rides ranked. */
  score: number;
  bestFor: BestForTag | null;
  leads: Record<TravelPriority, Lead>;
  /** Clearly the dearest, or one of several that are. */
  dearest: Lead;
  /** Its score is too close to the top score to say which is better. */
  closeCall: boolean;
};

export type RankingSummary = {
  /** False when nothing tells the rides apart. They are then in fare order, unranked. */
  comparable: boolean;
  /** The weights actually used, which add up to 1, or are all 0 if not comparable. */
  weights: RankingWeights;
  excluded: Partial<Record<TravelPriority, ExcludedReason>>;
};

export type Ranking<T extends RankableRide> = {
  /** Best first. */
  rides: Array<T & RideRank>;
  /** Rides that can't be ranked, because they have no usable fare. */
  unranked: T[];
  summary: RankingSummary;
};

export function normalizePriority(priority: unknown): TravelPriority {
  return PRIORITIES.includes(priority as TravelPriority) ? (priority as TravelPriority) : "time";
}

/** The weights for a priority when every measure can be compared. */
export function getPriorityWeights(priority: unknown): RankingWeights {
  return { ...PRIORITY_WEIGHTS[normalizePriority(priority)] };
}

export function getRiskPenalty(riskPoints: number): number {
  return Number.isFinite(riskPoints)
    ? Math.min(MAX_RISK_PENALTY, Math.max(0, riskPoints * PENALTY_PER_RISK_POINT))
    : 0;
}

const isUsable = (value: number) => Number.isFinite(value) && value > 0;

/** Keeps floating-point noise from deciding an order or a limit. */
const round = (value: number) => Math.round(value * 1e6) / 1e6;

/**
 * Where each value stands among the lowest. One value is clearly lowest only
 * if the next is at least CLEAR_GAP above it. Otherwise, those within
 * CLEAR_GAP are among the lowest, as long as something isn't: when they are
 * all that close, none of them stands out.
 */
export function findLowest(values: number[]): Lead[] {
  return findLeads(values, (value, best) => (value - best) / best);
}

function findHighest(values: number[]): Lead[] {
  return findLeads(values.map((value) => -value), (value, best) => (value - best) / Math.abs(value));
}

function findLeads(values: number[], gap: (value: number, best: number) => number): Lead[] {
  if (values.length < 2 || !values.every((value) => Number.isFinite(value) && value !== 0)) {
    return values.map(() => null);
  }

  const best = Math.min(...values);
  const near = values.map((value) => round(gap(value, best)) < CLEAR_GAP);
  const count = near.filter(Boolean).length;

  if (count === values.length) return values.map(() => null);
  return near.map((isNear) => (isNear ? (count === 1 ? "clear" : "among") : null));
}

/** Comfort ratings are whole steps, so equal means equal and any step is a real one. */
export function findMostComfortable(values: number[]): Lead[] {
  const best = Math.max(...values);
  const count = values.filter((value) => value === best).length;

  if (values.length < 2 || !values.every(Number.isFinite) || count === values.length) return values.map(() => null);
  return values.map((value) => (value === best ? (count === 1 ? "clear" : "among") : null));
}

function getExcluded(rides: RankableRide[], hasTrafficReading: boolean) {
  const excluded: RankingSummary["excluded"] = {};
  const check = (metric: TravelPriority, values: number[]) => {
    if (!values.every(isUsable)) excluded[metric] = "unknown";
    else if (new Set(values).size < 2) excluded[metric] = "same";
  };

  check("cost", rides.map((ride) => ride.fare.mid));
  check("comfort", rides.map((ride) => ride.comfortScore));
  if (hasTrafficReading) check("time", rides.map((ride) => ride.adjustedDurationMin));
  else excluded.time = "no_traffic";

  return excluded;
}

/** Shares the weight of the measures left out among those that are left. */
function getWeights(priority: TravelPriority, excluded: RankingSummary["excluded"]): RankingWeights {
  const base = PRIORITY_WEIGHTS[priority];
  const total = PRIORITIES.reduce((sum, metric) => sum + (excluded[metric] ? 0 : base[metric]), 0);
  const weigh = (metric: TravelPriority) => (excluded[metric] || total === 0 ? 0 : base[metric] / total);

  return { time: weigh("time"), cost: weigh("cost"), comfort: weigh("comfort") };
}

const compareText = (first: string, second: string) => (first < second ? -1 : first > second ? 1 : 0);

/** A fixed order for rides that are otherwise level, whatever order they came in. */
function compareIdentity(first: RankableRide, second: RankableRide) {
  return (
    compareText(first.provider, second.provider) ||
    compareText(first.vehicleType, second.vehicleType) ||
    compareText(first.displayName, second.displayName)
  );
}

/**
 * Ranks rides that can be used for a trip. Leave out any without enough
 * seats, or that the weather rules out, before calling this.
 */
export function rankRides<T extends RankableRide>(
  options: T[],
  { priority: requested, hasTrafficReading }: { priority: unknown; hasTrafficReading: boolean },
): Ranking<T> {
  const priority = normalizePriority(requested);
  const rides = options.filter((ride) => isUsable(ride.fare.mid));
  const unranked = options.filter((ride) => !isUsable(ride.fare.mid)).sort(compareIdentity);
  const excluded = getExcluded(rides, hasTrafficReading);
  const weights = getWeights(priority, excluded);
  const comparable = rides.length > 1 && PRIORITIES.some((metric) => weights[metric] > 0);

  if (!comparable) {
    const none = { time: null, cost: null, comfort: null };
    return {
      rides: [...rides]
        .sort((a, b) => a.fare.mid - b.fare.mid || a.riskPenalty - b.riskPenalty || compareIdentity(a, b))
        .map((ride) => ({ ...ride, score: 0, bestFor: null, leads: { ...none }, dearest: null, closeCall: false })),
      unranked,
      summary: { comparable, weights: { time: 0, cost: 0, comfort: 0 }, excluded },
    };
  }

  const lowestFare = Math.min(...rides.map((ride) => ride.fare.mid));
  const shortest = Math.min(...rides.map((ride) => ride.adjustedDurationMin));
  const none: Lead[] = rides.map(() => null);
  const costLeads = excluded.cost ? none : findLowest(rides.map((ride) => ride.fare.mid));
  const dearest = excluded.cost ? none : findHighest(rides.map((ride) => ride.fare.mid));
  const timeLeads = excluded.time ? none : findLowest(rides.map((ride) => ride.adjustedDurationMin));
  const comfortLeads = excluded.comfort ? none : findMostComfortable(rides.map((ride) => ride.comfortScore));

  const scored = rides.map((ride, index) => {
    const scores: RankingWeights = {
      cost: excluded.cost ? 0 : lowestFare / ride.fare.mid,
      time: excluded.time ? 0 : shortest / ride.adjustedDurationMin,
      comfort: excluded.comfort ? 0 : Math.min(1, ride.comfortScore / MAX_COMFORT),
    };
    const penalty = Math.min(MAX_RISK_PENALTY, Math.max(0, ride.riskPenalty));
    const total = PRIORITIES.reduce((sum, metric) => sum + weights[metric] * scores[metric], 0);
    const leads = { time: timeLeads[index], cost: costLeads[index], comfort: comfortLeads[index] };
    // The priority first, then whatever else it is clearly ahead on.
    const best = [priority, ...PRIORITIES].find((metric) => leads[metric] === "clear");

    return {
      ...ride,
      score: round(Math.max(0, total - penalty)),
      bestFor: best ? BEST_FOR[best] : null,
      leads,
      dearest: dearest[index],
    };
  });

  const compareBy: Record<TravelPriority, (a: T, b: T) => number> = {
    time: (a, b) => (excluded.time ? 0 : a.adjustedDurationMin - b.adjustedDurationMin),
    cost: (a, b) => a.fare.mid - b.fare.mid,
    comfort: (a, b) => (excluded.comfort ? 0 : b.comfortScore - a.comfortScore),
  };
  const tieBreaks = [priority, ...PRIORITIES.filter((metric) => metric !== priority)];

  scored.sort((a, b) => {
    if (a.score !== b.score) return b.score - a.score;

    for (const metric of tieBreaks) {
      const difference = compareBy[metric](a, b);
      if (difference !== 0) return difference;
    }
    return a.riskPenalty - b.riskPenalty || compareIdentity(a, b);
  });

  const top = scored[0].score;
  const isClose = scored.map((ride) => round(top - ride.score) <= CLOSE_CALL_MARGIN);
  const anyClose = isClose.filter(Boolean).length > 1;

  return {
    rides: scored.map((ride, index) => ({ ...ride, closeCall: anyClose && isClose[index] })),
    unranked,
    summary: { comparable, weights, excluded },
  };
}
