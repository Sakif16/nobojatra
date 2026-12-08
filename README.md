# NoboJatra

## Intro
A travel-planning web app for comparing routes, estimating fares, checking live conditions, and saving repeat journeys — all in one place.

---

## Description
NoboJatra is a full-stack travel planning application built for everyday commuters who want a simpler way to choose the best route for their trip. Users can search from one place to another, compare route options, review traffic and weather conditions, estimate fares for different transport modes, and revisit saved trips whenever needed.

The app combines route comparison, fare estimation, map visualization, and trip history into a single experience that helps users make faster and more informed travel decisions.

---

## Website-
Live at: https://nobojatra-re.onrender.com/

---

### What you can do:
- Sign up and sign in with email and password
- Search for trips between locations with route suggestions
- Compare multiple route options based on travel time and practicality
- View route details on a map and inspect trip segments
- Estimate fares across supported transport providers and vehicle types
- Check weather-aware fare restrictions and route conditions
- Save frequently used locations and repeat journeys
- Manage scheduled trips and trip history
- View upcoming trips and travel summaries on the dashboard
- Explore live camera feeds for route monitoring
- Review ranked options that score each vehicle on time, fare, comfort and risk

---

## Tech Stack
- **Next.js** (App Router)
- **TypeScript**
- **Tailwind CSS**
- **BetterAuth** (authentication & session management)
- **MongoDB** (database)
- **Mongoose** (schemas & models)
- **OpenRouteService / HeiGIT** (routing data and place suggestions)
- **OpenWeatherMap** (weather-aware fare logic)
- **TomTom** (live traffic delays and traffic map overlay)
- **Nominatim / OpenStreetMap** (one-off place lookups and map tiles)
- **Leaflet** (maps)
- **Mailjet** (password reset and verification emails)

---

## Local Setup

### Requirements
- Node.js 24 (used for the demo and the native TypeScript rate-seeding script)
- pnpm 11.18.0 (the version pinned in `package.json`)
- A MongoDB database (for example, a free MongoDB Atlas cluster)

### 1) Install dependencies
```bash
pnpm install
```

### 2) Create your `.env`
Copy `.env.example` to `.env` and fill in the four required values. Each optional feature is commented out in the file; uncomment one to switch it on.

```bash
cp .env.example .env
```

The app checks these when it starts. If a required variable is missing it stops with one message naming every one that is missing. Each optional feature that is off is logged at server startup, with what it costs. Checks run when serving requests; build-time configuration is not proof that the deployment is configured. A value still reading `your_…` counts as unset.

| Variable | Required | What it's for, and what happens without it |
|---|---|---|
| `MONGODB_URI` | Yes | MongoDB connection string. The app will not start without it |
| `BETTER_AUTH_SECRET` | Yes | Random string of at least 32 characters used to sign sessions (for example `openssl rand -base64 32`). The app will not start without it |
| `BETTER_AUTH_URL` | Yes | The app's URL, for example `http://localhost:3000`. The app will not start without it |
| `ORS_API_KEY` | Yes | OpenRouteService (HeiGIT) key for route search and place suggestions. The app will not start without it |
| `OPENWEATHER_API_KEY` | Optional | Weather on fares and rankings. Without it, fares carry no weather adjustment and the screens say weather is not set up |
| `TOMTOM_API_KEY` | Optional | Live traffic and the map's traffic overlay. Without it, times and fares use no traffic data and the screens say traffic is not set up |
| `PATHAO_FARE_API` | Optional | Pathao's own fare estimates. Without it, fares come from the seeded rate card and are labelled as rate-card estimates |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Optional | Turns on the "Continue with Google" button. See [Google sign-in](#google-sign-in). Without them the button is hidden |
| `MAILJET_API_KEY`, `MAILJET_SECRET_KEY` | Optional | Sending password reset and verification emails through Mailjet. Without them, the reset page says reset is not set up |
| `MAIL_FROM` | Optional | Sender address, verified in Mailjet. All three variables together also make sign-in require a verified email |
| `OLLAMA_API_KEY` | Optional | Primary chat provider for the trip assistant. Chats are saved to the account for 30 days. `OLLAMA_CHAT_MODEL` defaults to `glm-5.3-flash`, `OLLAMA_BASE_URL` to `https://ollama.com/api`, and `OLLAMA_THINK` to off. `DEMO_BUDGET_OLLAMA` caps model calls at 400 per UTC day by default |
| `GROQ_API_KEY` | Optional | Enables Whisper Large v3 for English and Bangla voice input. Also serves Groq chat in a single-key setup. The app caps transcription through `DEMO_BUDGET_GROQ` (200 calls per UTC day). |
| `GROQ_API_KEY_2` | Optional | Dedicated Groq chat key when Ollama is unconfigured or out of credits. `GROQ_CHAT_MODEL` defaults to `qwen/qwen3.8-27b`. The app caps Groq chat through `DEMO_BUDGET_GROQ_CHAT` (100 calls per UTC day). |
| `NEXT_PUBLIC_TM_MODEL_URL` | Optional | Image model used by photo search. Without it, photo search is disabled and the planner explains why. Read at build time, so rebuild after changing it |
| `MONGODB_DB` | Optional | Database for app and auth data. Defaults to `nobojatra`. Changing it on an existing database hides every existing account |
| `NOMINATIM_USER_AGENT` | Optional | Identifies the app to Nominatim, used for one-off place lookups. Defaults to the app name and this repository's URL. Set it only to add a contact email |
| `NOMINATIM_BASE_URL` | Optional | Nominatim server for one-off place lookups. Defaults to the public OpenStreetMap one. Search suggestions do not use it |
| `OPENWEATHER_BASE_URL` | Optional | OpenWeatherMap API URL. Defaults to the standard one |
| `DEMO_BUDGET_<PROVIDER>` | Optional | Daily cap on calls to one provider, for example `DEMO_BUDGET_NOMINATIM=500`. Providers: `NOMINATIM`, `OPENROUTESERVICE`, `HEIGIT_GEOCODING`, `TOMTOM_ROUTING`, `TOMTOM_TILES`, `OPENWEATHER`, `WEATHER_NOTES` (reminder weather notes, which also count towards `OPENWEATHER`), `PATHAO`. Defaults are in `lib/provider-budget.ts` |
| `NEXT_PUBLIC_MAPBOX_TOKEN` | Optional | Public token for the Mapbox Streets basemap. Set it before building. The default basemap uses standard OpenStreetMap tiles |

Never commit `.env` or put a real key in the code. A secret scan runs on every pull request and on every push to `main`.

### Google sign-in

1. In [Google Cloud Console](https://console.cloud.google.com/) open **APIs & Services → OAuth consent screen** and set one up (External, with your app name and email).
2. Open **Credentials → Create credentials → OAuth client ID**, choose **Web application**, and add these **Authorized redirect URIs**:
   - `http://localhost:3000/api/auth/callback/google`
   - `https://nobojatra.onrender.com/api/auth/callback/google`
3. Copy the client ID and secret into `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`, locally and in the host's environment settings. `BETTER_AUTH_URL` must be the exact URL users visit.
4. While the consent screen is in **Testing**, only the test users you list there can sign in. Publish it to let anyone in.

A Google sign-in joins an existing password account with the same email only if that account's email is already verified. Accounts created through Google have no password, so deleting one is confirmed by signing in again within 15 minutes.

### 3) Seed the fare rates
```bash
pnpm seed:rates
```
Run this once for each database. Until it has run, the fare and ranking pages have no vehicles to price. See [Seeded rates](#seeded-rates) for what it writes.

The script also migrates older rates to country-scoped indexes and backfills legacy rows to Bangladesh. Use a dedicated demo database. It loads `.env` directly; unlike Next.js, it does not load `.env.local`.

### 4) Start the app
```bash
pnpm dev
```
Then open http://localhost:3000.

### 5) Create an account
There is no built-in account. Follow [Demo account](#demo-account) to make one.

### Checks
```bash
pnpm exec tsc --noEmit   # type-check
pnpm lint
pnpm test                # no network or database needed
pnpm build
```

---

## Demo Setup
Use this configuration to reproduce the demo. These instructions describe the supported setup; they do not verify the deployed host’s environment.

- **Host:** one Node web service, built with `pnpm install --frozen-lockfile && pnpm build` and started with `pnpm start`.
- **Database:** one MongoDB Atlas cluster, database `nobojatra`, seeded once with `pnpm seed:rates`.
- **Environment:** the four required variables, with `BETTER_AUTH_URL` set to the public URL, plus `OPENWEATHER_API_KEY`, `TOMTOM_API_KEY`, `PATHAO_FARE_API`, `MAILJET_API_KEY`, `MAILJET_SECRET_KEY`, `MAIL_FROM`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` and `NEXT_PUBLIC_TM_MODEL_URL`. Set `TZ=UTC` on the host.
- **One instance only.** Per-account rate limits are counted in the server's memory, so a second instance would give every account a second allowance.

Read the startup log after each deploy: it lists every optional feature that is off.

### Provider fallbacks
Server-side routing, place search, traffic, weather and live fare requests have a daily call budget, counted in the database so a restart does not reset it. When a budget is spent, that feature reports itself unavailable until the next day (UTC).

| Service | Used for | When it is unset, fails, or runs out of budget |
|---|---|---|
| OpenRouteService | Routes, distance and time | Required. When alternatives exceed the provider’s distance limit or take over 10 seconds, routing retries for one route, which counts as another call; other provider errors are shown. If routing fails entirely, the planner shows an error and nothing further can be planned |
| HeiGIT geocoding | Suggestions while typing a place. Two calls a search, with repeats cached for 10 minutes | Search shows an error |
| Nominatim (OpenStreetMap) | The assistant’s place lookups and naming the current location, at most one request a second. Its public server forbids autocomplete, so never use it for suggestions | The assistant says place search is unavailable. Reverse geocoding falls back to a generic label, so map pins and current-location coordinates remain usable |
| TomTom | Traffic delay and the traffic overlay | Times and fares use no traffic data, and the screens say so. Always the case in Bangladesh, where TomTom has no traffic data |
| OpenWeatherMap | Current weather for trips leaving now; a forecast for scheduled trips | Fares carry no weather adjustment and no vehicle is held back for weather. The screens say so |
| Pathao fare service | Pathao estimates | Pathao fares come from the rate card and are labelled "Rate-card estimate" |
| Mailjet | Password reset and verification emails | The reset page says reset is not set up. Signed-in users are unaffected |
| Teachable Machine model | Photo search | Photo search is disabled with a message; place search still works |
| Live cams app | The embedded camera page | The camera page shows an empty frame. Nothing else depends on it |

### Seeded rates
`pnpm seed:rates` writes 16 vehicle rates: 7 for Bangladesh (Pathao, Uber, CNG) in BDT, 5 for the United States (Uber, Lyft) in USD and 4 for the United Kingdom (Uber, Bolt) in GBP.

- **The figures are approximations, not published tariffs.** The app shows every fare as a range and labels it an estimate.
- To change a rate, edit the `RATES` list in `scripts/seed-vehicle-rates.mts` and run the command again. It updates rows in place, so it is safe to repeat.
- A rate is only ever priced against trips in its own country. Nothing converts between currencies.

### Demo account
The app ships with no account and no sample trips, so each demo starts from a new sign-up.

1. Open `/signup` and register with any email address and a password of at least 8 characters that includes a number. The address is not verified, so it does not need to be real.
2. **Keep the password.** Reset emails are only sent when Mailjet is configured with a verified sender, so without it a forgotten demo password cannot be recovered.
3. Open **Profile** and choose the country to demo. Bangladesh offers rate-card estimates and, if configured and reachable, Pathao's own estimates. Traffic is unavailable there; UK and US traffic requires TomTom configuration and coverage.
4. Plan a trip, pick a route, open its fares and save the plan. That fills the dashboard, trip history and notifications.
5. When finished, delete the account from **Profile**. This removes its trips, saved trips, saved places and notifications.

---

## Demo operations

See [demo security and data operations](docs/demo-operations.md) for password and attempt limits, session/cookie settings, host proxy verification, protected backup/export commands, account cleanup, and request-ID failure logs.

## Contributions
Contributions are welcome!

### You can contribute by:
- Reporting bugs or issues
- Suggesting new features or improvements
- Refactoring code for better performance or readability
- Improving the UI or making it more responsive
- Enhancing documentation and onboarding

### How to contribute:

### 1) Fork the repository

### 2) Clone your fork
```bash
git clone https://github.com/YOUR_USERNAME/nobojatra.git
```

### 3) Create a new branch
```bash
git checkout -b feature-name
```

### 4) Make your changes and commit
```bash
git commit -m "Add: your feature description"
```

### 5) Push to your fork
```bash
git push origin feature-name
```

### 6) Open a Pull Request on GitHub

---

## ⚠️ Known Limitations
- **A saved plan is not a booking.** The app never requests a ride from any provider.
- **Fares are estimates.** They come from a seeded rate card of approximate figures. Only Pathao has live pricing, and only when its service is configured and reachable.
- **Every route is a car route.** Distance and time come from one driving route, whichever vehicle is chosen.
- **No live traffic in Bangladesh.** TomTom has no traffic data there, so Dhaka trips use no traffic delay and have no traffic overlay. Traffic works in the cities TomTom covers, such as London.
- **Trips can be scheduled up to 5 days ahead.** A scheduled trip shows a forecast, which informs but never changes a fare or holds a vehicle back.
- **Place search uses the public OpenStreetMap server**, whose usage policy does not allow search-as-you-type. It is acceptable for a small demo and could be blocked under real traffic. A wider launch needs its own search provider.
- **Emails can land in spam** unless the sender address is on a domain with authenticated sending. A Gmail sender is the most likely to be filtered.
- **Email addresses are not verified.** The profile shows the status but offers no way to verify.
- **Photo search recognises a fixed set of Dhaka landmarks** and nothing outside it.
- **The camera page embeds a separate third-party app.** NoboJatra does not control its content or uptime.
- **Limits:** 6 stops and 8 passengers per trip, 20 saved trips per country, and the most recent 100 saved plans in trip history.
- **Rate limits assume one server instance.** They are counted in memory and reset when the server restarts.
- The first visit after a quiet spell can be slow if the host puts idle services to sleep.

---

## Future Development
- Better route comparison filters and smarter ranking logic
- More detailed trip analytics and monthly travel summaries
- Trip reminders and alerts for saved trips
- Expanded live traffic and camera integrations
- Additional fare providers and region coverage
- Better loading, empty, and error states across the app
- Mobile-first polish and more accessible interaction design
- Exporting trip history and fare summaries for users

### Fun fact
The app was named after Bangladesh's only naval submarine unit "BNS Nobojatra"
