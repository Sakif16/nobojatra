import {
  rankRides,
  type RankingSummary,
  type RideRank,
  type RiskBasis,
  type TravelPriority,
} from "@/lib/ranking-core";
import { describeProsAndCons } from "@/lib/ranking-text";

/** A ride's place in the "Best overall" order, as /api/fares sends it. */
export type FareRanking = RideRank & {
  rank: number;
  adjustedDurationMin: number;
  riskBand: "low" | "moderate" | "high";
  riskBasis: RiskBasis;
  riskPenalty: number;
  pros: string[];
  cons: string[];
};

type RankedFare = {
  provider: string;
  vehicleType: string;
  displayName: string;
  comfortScore: number;
  weatherRestricted?: boolean;
  restrictionReason?: string | null;
  fare: { low: number; mid: number; high: number };
  /** Null when the server couldn't rank it. It then can't be ranked here either. */
  ranking?: FareRanking | null;
};

/**
 * Ranks the rides being shown, for a priority, from what the server already
 * worked out. Times and risks don't depend on which rides are shown, so only
 * the comparison is done again, with the same rules.
 *
 * `isFiltered` says that some rides are hidden, so that nothing is described
 * as the lowest or best of all of them.
 */
export function rankShownFares<T extends RankedFare>(
  shown: T[],
  {
    priority,
    hasTrafficReading,
    hasWeatherReading,
    isFiltered,
  }: {
    priority: TravelPriority;
    hasTrafficReading: boolean;
    hasWeatherReading: boolean;
    isFiltered: boolean;
  },
): { options: Array<T & { ranking: FareRanking | null }>; ranked: Array<T & FareRanking>; summary: RankingSummary } {
  const { rides, summary } = rankRides(
    shown.flatMap((option) => {
      if (!option.ranking) return [];
      const { adjustedDurationMin, riskBand, riskBasis, riskPenalty } = option.ranking;

      return [{
        ...option,
        weatherRestricted: option.weatherRestricted ?? false,
        restrictionReason: option.restrictionReason ?? null,
        adjustedDurationMin,
        riskBand,
        riskBasis,
        riskPenalty,
      }];
    }),
    { priority, hasTrafficReading },
  );

  const places = new Map<string, FareRanking>();
  const ranked = (summary.comparable ? rides : []).map((ride, index) => {
    const ranking: FareRanking = {
      rank: index + 1,
      score: ride.score,
      bestFor: ride.bestFor,
      leads: ride.leads,
      dearest: ride.dearest,
      closeCall: ride.closeCall,
      adjustedDurationMin: ride.adjustedDurationMin,
      riskBand: ride.riskBand,
      riskBasis: ride.riskBasis,
      riskPenalty: ride.riskPenalty,
      ...describeProsAndCons(ride, { hasWeatherReading, isFiltered }),
    };
    places.set(`${ride.provider}-${ride.vehicleType}`, ranking);
    return { ...ride, ...ranking };
  });

  return {
    options: shown.map((option) => ({
      ...option,
      ranking: places.get(`${option.provider}-${option.vehicleType}`) ?? null,
    })),
    ranked,
    summary,
  };
}
