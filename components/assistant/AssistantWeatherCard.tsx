import { Cloud, CloudFog, CloudLightning, CloudRain, CloudSnow, CloudSun, MapPin, Sun, X } from "lucide-react";
import { useState } from "react";
import type { WeatherCard } from "@/lib/assistant/types";

const labels = {
  en: {
    locale: "en-GB", current: "Current weather", forecast: "Forecast", feelsLike: "Feels like",
    humidity: "Humidity", wind: "Wind", visibility: "Visibility", precipitation: "Precipitation",
    chance: "Chance of precipitation", none: "None", km: "km", m: "m", kmh: "km/h", mmh: "mm/h",
    time: "Forecast time", map: "Show on map", clear: "Clear weather from map",
  },
  bn: {
    locale: "bn-BD", current: "বর্তমান আবহাওয়া", forecast: "আবহাওয়ার পূর্বাভাস", feelsLike: "অনুভূত তাপমাত্রা",
    humidity: "আর্দ্রতা", wind: "বাতাসের গতি", visibility: "দৃশ্যমানতা", precipitation: "বৃষ্টিপাত",
    chance: "বৃষ্টিপাতের সম্ভাবনা", none: "নেই", km: "কিমি", m: "মি", kmh: "কিমি/ঘণ্টা", mmh: "মিমি/ঘণ্টা",
    time: "পূর্বাভাসের সময়", map: "মানচিত্রে দেখুন", clear: "মানচিত্র থেকে আবহাওয়া সরান",
  },
};

const banglaConditions = new Map([
  ["clear sky", "পরিষ্কার আকাশ"], ["few clouds", "সামান্য মেঘ"], ["scattered clouds", "ছড়ানো মেঘ"],
  ["broken clouds", "আংশিক মেঘলা"], ["overcast clouds", "মেঘাচ্ছন্ন"], ["mist", "হালকা কুয়াশা"],
  ["fog", "কুয়াশা"], ["haze", "ধোঁয়াশা"], ["smoke", "ধোঁয়া"],
  ["light rain", "হালকা বৃষ্টি"], ["moderate rain", "মাঝারি বৃষ্টি"], ["heavy intensity rain", "ভারী বৃষ্টি"],
  ["drizzle", "গুঁড়ি গুঁড়ি বৃষ্টি"], ["thunderstorm", "বজ্রঝড়"], ["snow", "তুষারপাত"],
]);

function WeatherIcon({ condition }: { condition: string }) {
  const props = { "aria-hidden": true, className: "size-5" };
  if (/thunderstorm/.test(condition)) return <CloudLightning {...props} />;
  if (/snow|sleet/.test(condition)) return <CloudSnow {...props} />;
  if (/rain|drizzle/.test(condition)) return <CloudRain {...props} />;
  if (/fog|mist|haze|smoke/.test(condition)) return <CloudFog {...props} />;
  if (condition === "clear sky") return <Sun {...props} />;
  if (/few clouds|scattered clouds/.test(condition)) return <CloudSun {...props} />;
  return <Cloud {...props} />;
}

export default function AssistantWeatherCard({ card, embedded, onShowOnMap, onDismiss }: {
  card: WeatherCard;
  embedded?: boolean;
  onShowOnMap?: () => void;
  onDismiss?: () => void;
}) {
  const { location, language, timeZone } = card;
  const [selectedTime, setSelectedTime] = useState(card.reading.at);
  const hasTimeChoices = Boolean(card.followingReadings?.length);
  const reading = card.followingReadings?.find(({ at }) => at === selectedTime) ?? card.reading;
  const copy = labels[language];
  const { format: number } = new Intl.NumberFormat(copy.locale, { maximumFractionDigits: 2 });
  const { format: percent } = new Intl.NumberFormat(copy.locale, { style: "percent" });
  const dateTime = new Intl.DateTimeFormat(copy.locale, {
    timeZone, month: "short", day: "numeric", hour: "numeric", minute: "2-digit", hour12: true,
  });
  const time = dateTime.format(new Date(reading.at));
  const heading = copy[reading.kind];
  const [place, ...addressParts] = location.split(",");
  const address = addressParts.join(",").trim();
  const conditionKey = reading.conditions?.toLowerCase() ?? "";
  const condition = language === "bn" ? banglaConditions.get(conditionKey) ?? reading.conditions : reading.conditions;
  const visibility = reading.visibilityMeters;
  const metrics = [
    { label: copy.humidity, value: reading.humidityPercent == null ? null : percent(reading.humidityPercent / 100) },
    { label: copy.wind, value: `${number(reading.windKmh)} ${copy.kmh}` },
    { label: copy.visibility, value: visibility == null ? null : visibility < 1000 ? `${number(visibility)} ${copy.m}` : `${number(visibility / 1000)} ${copy.km}` },
    reading.precipitationChancePercent == null
      ? { label: copy.precipitation, value: reading.precipitationMmPerHour === 0 ? copy.none : `${number(reading.precipitationMmPerHour)} ${copy.mmh}` }
      : { label: copy.chance, value: percent(reading.precipitationChancePercent / 100) },
  ].filter(({ value }) => value !== null);

  return (
    <section lang={language} aria-label={heading} className={embedded ? "min-w-0 text-foreground" : "min-w-0 rounded-xl border border-border bg-background/55 px-3.5 py-3 text-foreground"}>
      <header>
        <div className="flex items-start justify-between gap-2">
          <h3 className="min-w-0 text-base font-semibold wrap-break-word">{place.trim()}</h3>
          {onDismiss && <button type="button" aria-label={copy.clear} title={copy.clear} onClick={onDismiss} className="-mt-1 -mr-1 rounded-md p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"><X size={16} aria-hidden="true" /></button>}
        </div>
        {address && <p className="line-clamp-2 text-xs leading-relaxed text-muted-foreground" title={address}>{address}</p>}
        <p className="mt-1 flex flex-wrap items-center gap-x-1.5 text-xs leading-relaxed text-muted-foreground">
          {heading}
          {!hasTimeChoices && <><span aria-hidden="true">·</span> <time dateTime={reading.at}>{time}</time></>}
        </p>
      </header>
      {hasTimeChoices && (
        <label className="mt-2 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
          {copy.time}
          <select value={selectedTime} onChange={(event) => setSelectedTime(event.target.value)} className="min-h-8 rounded-md border border-input bg-background px-2 text-foreground focus-visible:outline-2 focus-visible:outline-ring">
            {[card.reading, ...(card.followingReadings ?? [])].map(({ at }) => <option key={at} value={at}>{dateTime.format(new Date(at))}</option>)}
          </select>
        </label>
      )}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 py-3">
        <div className="flex shrink-0 items-center gap-2.5">
          <span className="flex size-10 items-center justify-center rounded-lg bg-primary/10 text-primary">
            <WeatherIcon condition={conditionKey} />
          </span>
          <strong className="text-2xl leading-tight font-semibold tabular-nums">{number(reading.temperatureCelsius)}°C</strong>
        </div>
        <div className="min-w-0 text-sm leading-relaxed">
          {condition && <p className="font-medium first-letter:uppercase">{condition}</p>}
          {reading.feelsLikeCelsius != null && <p className="text-xs text-muted-foreground">{copy.feelsLike} {number(reading.feelsLikeCelsius)}°C</p>}
        </div>
      </div>
      <dl className="grid grid-cols-2 gap-x-3 gap-y-2 border-t border-border pt-2.5">
        {metrics.map(({ label, value }) => (
          <div key={label} className="min-w-0">
            <dt className="text-xs leading-relaxed wrap-break-word text-muted-foreground">{label}</dt>
            <dd className="text-sm font-medium wrap-break-word tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
      <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-xs">
        <a href="https://openweathermap.org/" target="_blank" rel="noreferrer" className="rounded text-muted-foreground underline decoration-border underline-offset-2 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring">OpenWeather</a>
        {onShowOnMap && (
          <button type="button" onClick={onShowOnMap} className="inline-flex min-h-8 items-center gap-1 rounded-md px-2 text-primary hover:bg-primary/10 focus-visible:outline-2 focus-visible:outline-ring">
            <MapPin size={14} aria-hidden="true" /> {copy.map}
          </button>
        )}
      </div>
    </section>
  );
}
