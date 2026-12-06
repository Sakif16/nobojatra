"use client";

import { createContext, useContext, useState, type Dispatch, type ReactNode, type SetStateAction } from "react";
import type { TripCard, WeatherCard } from "@/lib/assistant/types";

export type MappedWeather = WeatherCard & { map: NonNullable<WeatherCard["map"]> };
export type WeatherFocus = { card: MappedWeather; revision: number };
type TripFocus = {
  tripHistoryId: string;
  routeId: string;
  preview: TripCard | null;
  revision: number;
};

const AssistantPlannerContext = createContext<{
  assistantOpen: boolean;
  setAssistantOpen: Dispatch<SetStateAction<boolean>>;
  tripFocus: TripFocus | null;
  setTripFocus: Dispatch<SetStateAction<TripFocus | null>>;
  weatherFocus: WeatherFocus | null;
  setWeatherFocus: Dispatch<SetStateAction<WeatherFocus | null>>;
}>({ assistantOpen: false, setAssistantOpen: () => {}, tripFocus: null, setTripFocus: () => {}, weatherFocus: null, setWeatherFocus: () => {} });

export function AssistantPlannerProvider({ children, scope }: { children: ReactNode; scope: string }) {
  const [activeScope, setActiveScope] = useState(scope);
  const [assistantOpen, setAssistantOpen] = useState(false);
  const [tripFocus, setTripFocus] = useState<TripFocus | null>(null);
  const [weatherFocus, setWeatherFocus] = useState<WeatherFocus | null>(null);
  if (activeScope !== scope) {
    setActiveScope(scope);
    setTripFocus(null);
    setWeatherFocus(null);
  }
  return (
    <AssistantPlannerContext.Provider value={{ assistantOpen, setAssistantOpen, tripFocus, setTripFocus, weatherFocus, setWeatherFocus }}>
      {children}
    </AssistantPlannerContext.Provider>
  );
}

export function useAssistantPlanner() {
  return useContext(AssistantPlannerContext);
}
