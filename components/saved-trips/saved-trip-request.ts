import type { PlaceResult } from "@/lib/geocode";
import type { SavedTripDetail } from "./types";

export function savedTripRequest(input: {
  name: string;
  origin: PlaceResult;
  destination: PlaceResult;
  passengerCount: number;
  avoidTolls: boolean;
  initialTrip?: SavedTripDetail | null;
}) {
  const { name, origin, destination, passengerCount, avoidTolls, initialTrip } = input;
  return {
    name: name.trim(), origin, destination, passengerCount, avoidTolls,
    stops: initialTrip?.stops ?? [],
    ...(initialTrip ? { expectedUpdatedAt: initialTrip.updatedAt } : {}),
  };
}
