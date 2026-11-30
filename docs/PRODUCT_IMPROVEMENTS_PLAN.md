# Product improvements: implementation plan

Covers the five requests below. A sixth, exports, was dropped on 2026-11-29
(D3).

| | Request | Step |
|---|---|---|
| A | Better route comparison filters and smarter ranking | 2 |
| B | More detailed trip analytics and monthly summaries | 3 |
| C | Reminders and alerts for saved trips | 4 |
| D | Better loading, empty and error states | 1 |
| E | Mobile-first polish and accessibility | 5, plus a checklist for every step |

Written 2026-11-29 against `main` at `98e7102`. **Status: steps 1,
2 (2a, 2b and 2c) and 3 are built and tested. 4a is built, but importing its
files into calendar apps hasn't been tested. 4b and 4d are built and tested.
4c is on hold, and step 5 hasn't been started.**

## Summary

- **Do the steps in order.** Step 1 builds the shared error and retry parts
  that later steps use. Step 4 (reminders) is the riskiest, so its simplest,
  most reliable part comes first.
- **No new provider or runtime package is needed** for steps 1–3, or for
  calendar and in-app reminders (4a, 4b). Step 5 adds one development-only
  testing tool.
- **4c is on hold.** It needs something outside the app to run reminders
  while it's closed, and D4 puts that off. 4d was first tied to 4c, but was
  built without it on 2026-11-30.
- **Each step is its own branch and pull request**, can go live on its own,
  and passes `pnpm test`, `pnpm lint`, `pnpm exec tsc --noEmit` and
  `pnpm build`.
- **Before writing Next.js code**, read the relevant guide in
  `node_modules/next/dist/docs/`, as [AGENTS.md](../AGENTS.md) says.

| Step | What | Size | Depends on |
|---|---|---|---|
| 1 | Loading, empty and error states | Medium | – |
| 2a | Ranking rules | Medium | – |
| 2b | Ride filters and a priority switch | Medium | 2a |
| 2c | Route comparison and avoiding tolls | Medium | – |
| 3 | Monthly summary | Large | 1 |
| 4a | Add to calendar | Small | – |
| 4b | In-app reminders | Large | 1 |
| 4c | Running reminders while the app is closed, with optional email. **On hold** | Medium | 4b and a hosting choice |
| 4d | Weather note on reminders | Small | 4b |
| 5 | Mobile and accessibility pass | Medium | 1–3, 4a and 4b, for the final check |

## Decisions

Agreed on 2026-11-29.

| | Question | Decision |
|---|---|---|
| D1 | When travel times can't be compared, how should "Time" rank rides? | Drop time, and share its weight between the others. "Time" becomes 50% cost and 50% comfort, and the screen says so |
| D2 | Should the monthly summary describe plans or journeys taken? | **Planned trips only.** The app doesn't know whether a trip happened |
| D3 | Which export formats? | **None.** Exports were dropped: no CSV, printable summary or PDF. "Add to calendar" (4a) stays, because it's a reminder |
| D4 | Should reminders be sent when the app is closed? | **Not for now.** Build 4a and 4b. 4c stays on hold until there is a hosting choice |
| D5 | Should there be alerts for weather, traffic or fares? | **Only a weather note on reminders (4d).** No traffic or fare alerts. Changed on 2026-11-30: build it **without** 4c's scheduler. Notification checks still never call a provider |
| D6 | How should phone navigation work? | Keep the top bar, show that it scrolls, and scroll the current link into view |

## What the review found

These findings come from reading the code, running the real scoring code, and
sending a few real route requests.

1. **"Time" often can't separate rides.** Without a traffic reading, every ride
   gets the same time
   ([route-scoring.ts](../lib/route-scoring.ts)). Bangladesh never has live
   traffic, yet time is 70% of the default score, so every ride gets that 70%.
   With made-up sample fares of 120, 250, 380 and 520, the four rides scored
   0.850, 0.801, 0.852 and 0.850. The winner led by 0.002.
2. **Tiny differences can decide the ranking.** Each measure is stretched from
   0 to 1 across whatever rides are listed. With "Cost" selected, two
   otherwise equal rides at 300 and 302 scored 1.000 and 0.300.
3. **Avoiding tolls works; avoiding motorways doesn't work reliably.** Tested
   on OpenRouteService's new address, with alternative routes on:
   - **New Jersey, avoid tolls:** tolls fell from 76–83% of the distance to 0%
     on all three routes.
   - **London to Reading, avoid motorways:** the first route stayed at 59.8 km
     and 50 minutes. With a single route it was 59.9 km and 51 minutes.
   - **Toll share:** the service can report how much of each route has tolls.
   - **Not tested:** whether avoiding ferries works, and how complete
     Bangladesh's toll data is.
4. **Alerts existed before and were removed on purpose** on 11 October 2026:
   - Nothing reliably ran them, so they depended on someone having the app
     open, or an outside caller that was never set up.
   - Checking the notification badge could trigger costly provider calls, and
     simultaneous runs could repeat them.
   - Alerts could miss important changes, and fare alerts compared figures
     that didn't match.

   Step 4 is designed to avoid each of these.
5. **Saved trips have no departure time** ([SavedTrip.ts](../models/SavedTrip.ts)),
   so a reminder needs its own days and time.
6. **Every scheduled search counts as an upcoming trip**, even an abandoned
   one ([trip-history.ts](../lib/trip-history.ts), `getScheduledTrips`).
   Reminders must therefore be turned on for each trip.
7. **History figures use the date a search was made**, not the departure date.
   A trip searched on 30 November for 1 December counts as November.
   They also cover at most the latest 100 plans.
8. **Several error states are misleading or a dead end.** Step 1 lists them.

## Rules for every step

- **Be honest about the data.** Fares and times are estimates. A saved plan is
  not a trip taken, or money spent. Never add up different currencies.
- **Don't add provider calls without a reason.** Filters and summaries
  use data the app already has. New calls count against a daily budget in
  [provider-budget.ts](../lib/provider-budget.ts).
- **Keep data private.** Each read and write checks the owner. New user data is
  deleted with the account through
  [account-cleanup.ts](../lib/account-cleanup.ts), with a test. Logs never
  include places, emails or message text.
- **Check time zones.** Use [trip-time.ts](../lib/trip-time.ts) and the trip's
  own time zone, never the server's or browser's. Test Dhaka, and the clock
  changes in London and New York.
- **Keep old records working.** New fields are optional and have defaults, so
  no database migration is needed.
- **Phone and accessibility checklist.** It works at 360px and 400px without
  sideways scrolling and by keyboard alone. Focus is visible, and status isn't
  shown by colour alone. Controls have names, results are announced, and the
  chat button covers nothing.

---

## Step 1: Loading, empty and error states (request D)

**Status (2026-11-29): built and tested.** All the problems below are fixed.
`pnpm test` (258 tests, 16 of them new), lint, typecheck and the build pass.
All 81 checks also pass in headless Chromium, using simulated failures and
throwaway accounts that were deleted afterwards.

- **Also fixed:**
  - Screens no longer show the browser's own errors, such as "Failed to fetch".
    This includes route search, saving trips, the assistant and photo search.
  - History no longer says "0 saved plans" when loading fails.
  - When fares fail to load, the map no longer says the trip has none.
  - The chat button no longer covers the footer's estimates note.
- **Added `lib/use-load.ts`:** this shared hook ties each result to its
  request. Trip summary, fares, History and saved trips use it.
- **Browser checks:** `scripts/browser-check/harness.mjs` explains how to run
  them. It refuses to run on anything except localhost.
- **Not tested:** real phones, a screen reader, or a real network failure.
  Simulated failures in the assistant and photo search weren't run in the
  browser.

### What was wrong

| Where | Problem |
|---|---|
| Trip summary ([TripSummary.tsx](../components/TripSummary.tsx)) | **Every failure says "Trip not found"**, even a lost connection or a server error |
| Fares ([FareResults.tsx](../components/FareResults.tsx)) | Says "Please try again" with no button |
| History ([TripHistoryList.tsx](../components/TripHistoryList.tsx)) | No retry. After a failed filter change, **the previous filter's totals stay above the error** |
| Saved trips ([SavedTripsManager.tsx](../components/saved-trips/SavedTripsManager.tsx)) | No retry. Loading errors and action errors share one state |
| Place search ([PlaceAutocomplete.tsx](../components/map/PlaceAutocomplete.tsx), [geocode.ts](../lib/geocode.ts)) | Shows nothing when there are no matches. Replaces the server's message, such as "reached today's limit", with "Unable to load suggestions." |
| Notifications ([NotificationCenter.tsx](../components/notifications/NotificationCenter.tsx)) | Plain loading text and no retry |
| Everywhere | No message when the device is offline |

### Build

- **`lib/request-error.ts`:** turns a failed request into `{ kind, message,
  canRetry, retryAfter, requestId }`. It builds on
  [read-json.ts](../lib/read-json.ts).

  | Kind | Cause | What the person sees |
  |---|---|---|
  | `offline` | No connection | "You're offline…", with a retry |
  | `signed_out` | 401 | A link to sign in |
  | `not_found` | 404 | A way back, with no retry |
  | `limited` | 429 | The server's message. Retry is available after `Retry-After`, if given. A spent daily budget has no retry |
  | `unavailable` | 5xx or timeout | A retry, plus the request ID when there is one |
  | `invalid` | Other 4xx | The server's message |

  Only show messages the app wrote, never a provider's own error text.
- **`components/ui/load-error.tsx`:** uses `EmptyState` with `role="alert"`,
  a **Try again** button and a way back. Focus stays put on a retry, and moves
  to the new content only when the button disappears.
- **Apply them to each row above:**
  - Retries show the skeleton and ignore answers to older requests.
  - Loading errors and action errors have separate states, so a failed delete
    leaves the list on screen.
  - History hides old totals while loading and after an error.
  - Place search shows "No places found for '…'. Try a nearby area or a
    different spelling."
- **Offline message:** a small `role="status"` bar that clears when the
  connection returns. It never repeats a save automatically.
- **Empty states:** each one says what belongs there and links to the next
  step. Filtered lists offer **Clear filters** instead.
- **Page errors:** keep the existing `error.tsx` and its `retry()`, which this
  Next.js version recommends. Change a loading screen only if its shape is
  wrong.
- **Reusable browser checks:** add `scripts/browser-check/`. Earlier check
  scripts were kept in temporary folders and lost. Include only the shared
  browser and throwaway-account code, with cleanup that always runs. Read
  settings from the environment, refuse to run on anything except localhost,
  and keep it out of CI.

### Tests and done when

- Unit tests cover each error kind, invalid JSON, `Retry-After`, and never
  showing provider text.
- Browser checks use blocked or simulated responses for offline, 401, 404,
  429 and 500 on each screen. Retry works after the fault clears.
- Trip summary says "not found" **only** for a real 404.

---

## Step 2: Comparison and ranking (request A)

### 2a. Ranking rules

**Status (2026-11-29): built and tested.** `pnpm test` (279 tests, 21 of them
new), lint, typecheck and the build pass. All 34 checks pass in headless
Chromium, using real fares in all three countries and simulated close calls.

- **The 0.03 limit is kept.** Using the seeded rate cards, 546 combinations of
  trip, traffic, group size and priority were compared. Close calls were 29%
  of those in Bangladesh, 16% in the US and 0% in the UK. All 52 had
  overlapping fare ranges or a comfort trade-off. A limit of 0.05 would make
  51% of the US results close calls.
- **Real example:** from Dhanmondi to Gulshan 1 with "Time" selected, Uber Moto
  (৳111, score 0.700) and Uber Premier (৳317, 0.675) were a close call. Fares
  can change, so this is only an example.
- **Wording:** fare differences are compared with "the next-lowest fare", not
  "the next ride", which could be mistaken for the next ride in the list.
- **Words:** `lib/ranking-text.ts` writes every explanation from the values
  used to rank the rides.
- **Assistant:** it uses the same order and the same 3% rule. It shows close
  calls, and is told not to call one of those rides the best.
- **Missing fares:** a ride without a usable fare isn't ranked.
- **Not tested live:** travel time affecting the ranking. Every live traffic
  reading was "low", so all rides had the same time. Unit tests cover this. No
  message was sent to the assistant's AI model.
- **Traffic can come and go:** TomTom refused one US request as too busy (429)
  just after answering another. The page then correctly said that time wasn't
  compared, so the order can change between visits.

Move the scoring maths from [route-scoring.ts](../lib/route-scoring.ts) to
**`lib/ranking-core.ts`**, which has no server-only code. The fares page and
assistant then use one set of rules. `route-scoring.ts` keeps its current
exports, so it still prepares times and risks on the server.

1. **Leave out measures that can't be compared.** Time counts only with a live
   traffic reading and at least two different times. Cost and comfort need at
   least two different values. The remaining weights are scaled up to 100%.
   If nothing differs, list rides by fare, with no ranking or "best" label.
2. **Score by proportion, not position.**

   | Measure | Score |
   |---|---|
   | Cost | lowest fare ÷ this fare |
   | Time | shortest time ÷ this time |
   | Comfort | comfort rating ÷ 5 |

   A fare of 302 against 300 scores 0.993, not 0. Treat a missing, zero or
   negative fare or time as unusable, so it can't cause a division error.
3. **Say when it's close.** Within 0.03, show "Close call" and the main
   trade-off instead of suggesting a clear winner. Test the threshold with the
   examples below before settling on it.
4. **Only claim real differences.** "Lowest estimated fare" needs a gap of at
   least 3%. Otherwise use "Among the lowest fares". Apply the same rule to
   time. Where fare ranges overlap, explain that the final price may reverse
   the order.
5. **Keep risk small.** It needs a real weather or traffic reading and can
   lower a score by at most 0.10. Existing rules still block unsafe rides, and
   rides without enough seats, before scoring.
6. **Explain the result using the numbers:** for example, "130 less than
   the next-lowest fare. Comfort 2 out of 5." Show the weights actually used: "No live
   traffic, so time isn't compared. Ranked 50% cost, 50% comfort."

**Effect on the sample fares above.** With "Time" selected, no traffic and good
weather, the order changes from Car, Bike, Premier, CNG to **Bike (0.70),
Premier (0.62), Car (0.56), CNG (0.44)**. D1 accepts this
change, so some people will see a different first choice. Comfort ratings are fixed
values from the seeded rate cards, not reviews, so call them the app's comfort
rating.

**Tests:** all three priorities, with and without traffic and weather;
one ride; identical rides; differences of 1, 2, 3 and 10%; results either side
of 0.03; and invalid values. The order must not depend on the input order.
Update [ranking-explanations.test.mjs](../tests/ranking-explanations.test.mjs)
only where a rule is meant to change. Also check that the assistant and fares
page give the same top ride before filters are applied.

### 2b. Ride filters and priority

**Status (2026-11-29): built and tested.** `pnpm test` (294 tests, 15 of them
new), lint, typecheck and the build pass. All 47 new checks pass in headless
Chromium, and so do the 81 from step 1 and the 34 from 2a. **Changing filters,
the order or the priority made no `/api/fares` requests**, on the page or in
the phone panel.

- **Same ranking as the server:** `lib/fare-ranking.ts` ranks the shown rides
  again in the browser, using the rules from 2a. With nothing hidden, tests
  confirm that it gives exactly the server's result.
- **"Shown" labels:** when filters hide rides, labels say they only compare the
  rides shown, such as "Lowest estimated fare shown". Otherwise, a ride could
  be called the lowest when a hidden one costs less.
- **Page address:** it's replaced, not added to the browser's history, so Back
  leaves the page instead of undoing one filter at a time. Each change starts
  from the latest address, so two quick clicks both count.
- **Filters with no effect** are ignored and not counted. One that hides every
  ride stays on screen so it can be turned off.
- **While saving:** filters, order and priority are turned off.
- **Fare limits:** these are rounded, and each one keeps a different number of
  rides.
- **Ranking explanation:** the rides compared, weights and any fare overlap
  stay on screen. The notes on risk, comfort ratings and what sets the weights
  are under "How this works". Before that change, the controls and text pushed
  every ride off the first screen at 1440×900.
- **Simulated:** weather cautions and failed saves. The real weather had no
  cautions. Filters were tested live only with a Bangladesh trip.
- **Not tested:** real phones or a screen reader.

All of this happens in the browser, with **no new fare, weather or traffic
calls**:

- **Filters:**
  - provider
  - highest fare, compared with the **top** of the estimate
  - comfort of 4 or more
  - hide rides with a weather caution, only if there is a weather reading
- **Priority:** Time, Cost or Comfort, **for this trip only**. The Profile
  setting stays the same. If time can't be compared, its button says why.
- **Ranking:** recalculated for the rides shown and labelled "Best of the 3
  shown". The server's order is the starting point.
- **Feedback:** show "3 of 7 rides" and **Clear filters**. Announce the count
  politely. Don't show filters that can't change the list.
- **Selected ride:** if a filter hides it, deselect it and say so, so a hidden
  ride can't be saved. The save endpoint keeps its own checks.
- **Page address:** keep valid choices in the URL, so refresh and Back work.
  Ignore unknown values. Don't put places in the URL.
- **Layout:** chips on desktop. On phones, a **Filters (2)** button opens an
  accessible panel using the installed Base UI dialog.

Put the filter logic in `lib/fare-filters.ts`.

**Done when:** tests cover filter combinations, URL values, limits, hiding the
selected ride, and an empty result. A browser check confirms that changing
filters makes no `/api/fares` request.

### 2c. Route comparison and avoiding tolls

**Status (2026-11-29): built and tested.** `pnpm test` (315 tests, 21 of them
new), lint, typecheck and the build pass. All 43 new checks pass in headless
Chromium on the final code, using real searches in all three countries. So do
10 more for slow searches. The checks from step 1 (81), 2a (34) and 2b (47)
passed just before the retry below was extended to every search.

The sorting check failed once during testing, although the order it printed
was correct. The likely cause is that it compared each row's full text, which
changes when the selected route's traffic label loads. This wasn't reproduced,
so it isn't confirmed. The check now compares each route's number, distance and
time, and it has passed every time since.

**Not in the original plan, but needed:**

- **Long detours:** when tolls can't reasonably be avoided, the service returns
  a very long route instead of an error. Staten Island to Brooklyn goes from
  10.8 km to **527 km**, through Albany. The planner now warns when a route
  that avoids tolls is at least 3 times the straight-line distance and at
  least 10 km longer. This needs no extra request. Stops count towards the
  straight-line distance.
- **Slow alternatives:** for that trip, one route took 2.8 seconds, but
  alternatives hadn't arrived after 60. People would have seen "Routing
  service is temporarily unavailable" instead of the warning. See the retry
  below.
- **Plan again:** these cards search as soon as they're used, so they keep the
  most recent choice. Otherwise, they could switch someone back to toll roads.
- **One route:** the page now says "Only one route is shown for this trip",
  because some searches only ask for one.

**Toll data:**

- The service found no tolls on a Grand Island trip that may use toll bridges.
  The app says "No tolls found", never "No tolls", and notes that the data may
  be incomplete and leaves out congestion and clean-air charges.
- A toll share is saved only if it covers the whole route. A toll route and a
  similar toll-free route are both kept.
- "We couldn't find a route without tolls" and missing toll data were
  simulated. Neither came up in the real searches.

**Retry for slow searches (approved 2026-11-29 for every search):** long trips
could already time out without toll options. A 76 km New Jersey search took
14–17 seconds with alternatives, but the app stopped at 12. One route took 0.9
seconds. Other searches of 57–64 km took 2–9 seconds.

- Every search that asks for alternatives now waits 10 seconds for them
  (it was 12). If time runs out, even partway through the reply, it asks again
  for one route and keeps the same toll options.
- The second request counts towards the daily limit, and isn't sent if that
  limit has been reached. Other errors don't trigger it, and neither do
  searches that already ask for one route.
- The 76 km trip now takes 11.4 seconds instead of failing. Shorter trips in
  Bangladesh and the UK still showed alternatives in under 5 seconds.
- **Trade-off:** a search whose alternatives take 10–12 seconds used to show
  them, but now shows one route. If the second request is slow too, the error
  can take up to about 22 seconds, instead of 12.

**Not tested:** real phones, a screen reader, or avoiding ferries. The fares
page says when a route has tolls, but doesn't repeat the detour warning.

- **Compare routes:** when there is more than one, sort by **Suggested**,
  **Fastest** or **Shortest**. Show each route's difference from the suggested
  one, such as "2.0 km longer, 1 min more". This uses data already loaded.
  Keep route IDs and their labels the same when sorting. Multi-stop trips have
  only one route, so they don't show these controls.
- **Don't rank routes by traffic.** It's loaded only for the selected route,
  and loading it for all of them would multiply TomTom calls.
- **Avoid tolls, UK and US only:** add an `avoidTolls` true/false value:

  | Where | Change |
  |---|---|
  | [RouteFinderForm.tsx](../components/map/RouteFinderForm.tsx) | A labelled checkbox |
  | [trip-input.ts](../lib/trip-input.ts), [routing.ts](../lib/routing.ts) | Validate and send the value. The server ignores it for Bangladesh |
  | [route-service.ts](../lib/route-service.ts) | Send `options.avoid_features: ["tollways"]`. Request `extra_info: ["tollways"]` for UK and US routes. Keep both when retrying without alternatives |
  | [Routes endpoint](../app/api/trip-input/routes/route.ts) | **Add it to the cache key.** Otherwise someone could get a toll route from the cache |
  | [TripHistory.ts](../models/TripHistory.ts), [planner-restore.ts](../lib/planner-restore.ts) | Save and restore the choice and each route's toll share. Both are optional |
  | [SavedTrip.ts](../models/SavedTrip.ts) and its form, validation and planner link | Keep the choice, so using or editing a saved trip doesn't change it |

- **Be clear about tolls:** show "Includes tolls" or "No tolls found" only when
  the service returns toll data. If tolls remain, say "We couldn't find a
  route without tolls." Explain that fares may not include tolls and that a
  driver may take another route.
- **Leave out avoiding motorways.** It failed the test above. Test ferries
  before offering that option.

**Done when:** tests cover the request, the retry, cache separation, all three
countries, old records, saved trips, and missing toll data. Live checks use a
toll trip, a toll-free trip, a trip with a stop, and a trip over 100 km.

---

## Step 3: Monthly summary (request B)

**Status (2026-11-29): built and tested.** `pnpm test` (342 tests, 27 of them
new), lint, typecheck and the build pass. All 69 new checks pass in headless
Chromium, using 17 plans and one search added under a throwaway account. Step
1's 81 checks, which cover this page, also pass. The checks for 2a, 2b and 2c
weren't rerun, because this step doesn't change the planner or fares pages.

**Different from the original plan:**

- **Finding plans by date:** the plan relied on trips being scheduled at most 5
  days ahead, but the limit was **7 days** until 2026-10-11. Today's records
  are all within 5 days (the longest gap is 14 hours), but a fixed limit could
  miss trips if it changes again. The query now finds a plan if either its
  search date or its departure is in the period, with a day's margin either
  side, and then checks the exact day.
- **One shared query:** the list and the summary both use `findSavedPlans` in
  `lib/saved-plans.ts`, so they can't disagree about which plans are included.
  The list also reads up to 1,000 plans before checking dates, and then shows
  up to 100.
- **No new index:** the database used the existing `{ userId, createdAt }`
  index and read only the test account's 18 records. This wasn't measured on an
  account with hundreds of plans.

**Worth knowing:**

- A trip leaving next month is in the saved plans list now, but isn't in the
  summary until that month starts. Only this month and the previous 5 can be
  viewed.
- In the list, a trip leaving straight away usually shows two similar times:
  its date, and when it was saved.
- The 1,000-plan limit covers the whole period (about 7 months), not one month.
- If the endpoint fails unexpectedly, its 500 response comes from the shared
  error handler, which doesn't set `Cache-Control`.

**Not tested:** other browsers, real phones, and a real screen reader. Names
and roles were checked in the browser's accessibility tree. More than 1,000
plans was tested with a fake database and a simulated page response, not with
that many real records.

Add **Monthly summary** next to Saved plans and Route searches on the history
page. Use the heading "Your planned trips" and say **"Based on saved plans and
estimated fares, not trips taken or money spent"** (D2).

### One date rule

Add `getTripDate(record)`: **the departure time if scheduled, otherwise when
the plan was searched for**, in the trip's time zone. Use it for saved-plan
filters, sorting and dates, and for summaries, so they agree. Keep
"saved on" as a separate detail. Route searches keep using their search date.

A trip can leave days after its search, and the limit on how many has changed.
Queries therefore match on either the search date or the scheduled departure,
with a one-day time zone margin, and then check the exact date. **Filter before
applying the list's 100-row limit.** The old code applied the limit first, so
just changing the date rule could have left out matching plans.

### What it shows

| Section | Details |
|---|---|
| Overview | Saved plans, total distance, planned time including waits, and average distance |
| Estimated fares | **Separately for each currency:** total low–high range, average midpoint, and number of plans included |
| Rides | Plans by provider and vehicle, with a count and share |
| Patterns | Most common start–end pairs (at least two plans), busiest weekday and time of day |
| Month by month | Plans per month for up to 6 months, plus fares for one selected currency |
| Compared with last month | Count and distance. For the current month, compare the **same number of days**, up to the shorter month. Show a percentage only when last month had at least 3 plans; otherwise show both numbers |

- **Missing values:** leave them out of totals, never count them as zero, and
  show coverage, such as "Distance available for 8 of 9 plans".
- **Repeated plans:** say that two saved plans for the same journey count
  twice. Don't guess which are duplicates.
- **Charts:** use simple HTML and CSS bars, with the values shown as text and
  a table alternative. Don't rely on colour, and don't add a chart package.

### Build

- **`lib/trip-insights.ts`:** a pure `buildMonthlySummary(rows, month, now)`
  function for the calculations, plus a separate database loader. Calculate in
  app code so old or invalid time zones use the same fallback as elsewhere.
- **Limits:** load only the fields needed, never route lines. Read up to 1,000
  plans, plus one to detect more. Above that, **show no totals**. Say that the
  period is too large instead of showing partial results. If this happens in
  practice, replace the limit with tested database totals.
- **`GET /api/trip-input/insights?month=YYYY-MM`:** for signed-in users. Check
  the month, allow the current month and previous 5, and return
  `Cache-Control: private, no-store`. Load it only when the view opens.
- **Indexes:** the existing `{ userId, createdAt }` index covers the main
  query. Check the query plan before adding another.
- **UI:** `components/activity/MonthlySummary.tsx`, with a month picker and the
  step 1 states. Put the month in the URL, so a month can be linked to.

### Tests and done when

- **Dates:** month ends, leap years, the 30 November to 1 December example,
  late-night Dhaka trips, UK and US clock changes, and invalid time zones.
- **Totals:** mixed currencies, missing values, no plans, one plan, months of
  different lengths, and exactly 1,000 and 1,001 plans.
- **Privacy:** one user can't get another user's summary.
- For the same filters, the plan list and summary agree wherever neither limit
  is reached.

---

## Step 4: Reminders (request C)

**Principles:** people turn on each reminder themselves. Reminders are based on
time, and **can't be sent twice as in-app notifications**. Polling never calls
an outside provider. The app never promises delivery it can't provide.

### 4a. Add to calendar

**Status (2026-11-29): built. Importing into Google Calendar and Apple Calendar
hasn't been tested, so this isn't done yet.** `pnpm test` (361 tests, 19 of
them new), lint, typecheck and the build pass. All 49 new checks pass in
headless Chromium, which downloaded real files and checked their contents. Step
1's 81 checks, which cover Saved trips, also pass.

**How it works:**

- **Scheduled trips** are written as exact UTC times. **Weekly trips** use local
  time, with the zone's clock changes included in the file.
- **Clock changes are checked, not assumed.** Each rule (US, UK or no changes)
  is used only if it matches the server's own time zone data for this year and
  the next 10. If none matches, the app refuses to make a weekly file. Tests
  compare all 31 supported zones with the real clocks until the end of 2036.
- **Links to the app** use `BETTER_AUTH_URL`, never the request's `Host` header.
  If it isn't set, the file has no link.
- **Failures are shown on the page.** The page checks the file before
  downloading it, because a browser doesn't tell a page when a download fails.
  This means two requests for each file.

**Worth knowing:**

- Each saved trip has one event ID. Adding it again with different days or a
  different time may replace the first event or add a second one, depending on
  the calendar app. The page says so.
- Weekly events have no end date. People delete them in their calendar.
- Calendar apps decide what to do when a weekly time is skipped by a clock
  change, such as 01:30 in the UK on the last Sunday in March.
- A trip leaving in less than 30 minutes can still be added, but its alert time
  has already passed.
- Signing in from a calendar link doesn't return to that trip, because the
  app's sign-in doesn't remember the page someone was trying to open.

**Not tested:** importing into any calendar app, real phones (including the app
added to a home screen), other browsers, and a real screen reader. The files
also haven't been checked with a separate calendar parser. The tests use their
own reader, which shares no code with the code that writes the files but was
written alongside it.

This comes first because **it works when NoboJatra is asleep or closed**, with
no scheduler or email. The person's calendar app handles the reminder.

- **Scheduled trips:** an **Add to calendar** button downloads an `.ics` file
  with the trip, the departure time, an alert 30 minutes before, and a link to
  the app. Use a time span only if there is a travel estimate.
- **Saved trips:** the person chooses days and a time, and gets a weekly event.
  Use a proper time zone definition, so clock changes are handled correctly. A
  fixed UTC time would move by an hour. If that can't be generated and tested
  reliably, limit 4a to one-off trips rather than creating wrong times.
- **Explain the limits:** changing or deleting the trip in NoboJatra doesn't
  change the calendar event. Some calendar apps ignore the suggested alert
  time.
- **`lib/calendar.ts`:** keep event IDs the same for each trip, escape text,
  wrap long lines by UTF-8 bytes, and use CRLF line endings. Wrapping must not
  split a Bangla character. The signed-in endpoint checks the owner and returns
  `private, no-store`.

**Done when:** tests cover Dhaka, both UK and US clock changes, Bangla text,
special characters, and other users' trips. Import the file into Google
Calendar and Apple Calendar.

### 4b. In-app reminders

**Status (2026-11-29): built and tested.** `pnpm test` (394 tests, 33 of them
new), lint, typecheck and the build pass. All 67 new checks pass in headless
Chromium with the real database. The checks for step 1 (81) and 4a (49), which
cover the same screens, also pass. The checks for 2a–2c and step 3 weren't
rerun, because this step doesn't change those pages.

- **No duplicates:** two open tabs that checked at the same moment each showed
  the same single notification. Twelve checks at once, repeated five times,
  added one notification each time.
- **Do the tests catch mistakes?** Safety measures and rules were removed or
  broken one at a time, 32 in all. At first, 4 weren't noticed, so tests were
  added. All 32 are now caught. The most important gap was a very slow check
  moving a reminder back to an earlier date.

**Different from the original plan:**

- **The notification key includes the lead time:**
  `reminder:<id>:<departure time>:<lead minutes>`. With the planned key,
  someone reminded an hour before who then chose 15 minutes would never have
  got the second reminder.
- **A notification can be taken back.** If the reminder is edited or deleted
  while it's being sent, the check removes the notification it just added.
  Deleting an account removes its reminders **before** its notifications, so
  one being sent can't leave a notification behind.
- **Reminders whose trip is gone are deleted, not disabled.** The controls are
  on the trip, so nobody could have deleted a disabled one.
- **Failed reminders go to the back of the queue,** so they can't use up every
  check's limit of 5.
- **The first check shows a pop-up too.** The count response now includes
  `delivered`. Before, opening the app to a reminder due right then would only
  have changed the number on the bell.
- **Opening the bell closes any pop-ups,** because they covered the panel.

**Worth knowing:**

- The new `tripreminders` collection and its indexes are created when the app
  uses them. Local testing has already created them in the shared database. No
  existing records were changed. The `{ enabled, nextRunAt }` index is for 4c,
  and nothing uses it yet.
- Each notification check now makes one more database query. With nothing due,
  it used the index and read no records.
- Checks run when a page opens, when its tab gets focus, and once a minute
  while it's visible. A reminder can therefore be up to a minute late. Pop-ups
  close after 5.5 seconds, but the notification stays in the bell.
- "Reminder finished" means that it was sent, or that the trip left first.
- Snoozing still lasts an hour, so a reminder can come back after the trip has
  left. The notification includes the departure time.
- If several requests reach the limit of 20 at the same moment, all of them may
  be refused. The limit still holds, and trying again works.
- If someone changes a saved trip's start to another time zone at the exact
  moment its reminder is created, the reminder can keep the old zone. It
  corrects itself when it next runs, but one reminder could be missed.

**Not tested:** real phones, other browsers, a real screen reader, or more than
one server at a time. The browser checks were triggered by opening a page,
focusing a tab, or calling the endpoint, not by waiting for the one-minute
timer. Clock changes and time zone changes were tested only in code. So was
making no provider calls: those tests block network requests and check which
code is imported.

**New model: `models/TripReminder.ts`**

```ts
{
  userId: string,
  kind: "scheduled" | "saved",
  targetId: ObjectId,            // TripHistory or SavedTrip
  leadMinutes: 15 | 30 | 60 | 120,
  weekly: { days: number[], time: "HH:mm", timeZone: string } | null,
  enabled: boolean,
  nextDepartureAt: Date | null,
  nextRunAt: Date | null,        // departure time minus leadMinutes
  revision: number,              // increases with every edit
  leaseToken: string | null,
  leaseUntil: Date | null,
  completedAt: Date | null,
  createdAt, updatedAt,
}
```

- **Indexes:** a unique `{ userId, kind, targetId }`; `{ enabled, nextRunAt }`;
  `{ userId, enabled, nextRunAt }`; and automatic deletion 30 days after
  `completedAt`. Weekly reminders never set `completedAt`. Allow up to 20
  active reminders per person.
- **Endpoints:** `GET` and `POST /api/reminders`, and `PATCH` and `DELETE
  /api/reminders/[id]`. The server checks that the person owns the target,
  takes the time zone from the trip, and works out the next run. The browser
  never sends these values.
- **Too late to remind:** if a scheduled trip leaves before its reminder would
  run, refuse and offer a shorter lead time that still works. Weekly reminders
  move to the next date.
- **Clock changes:** if a local time is skipped, use the first valid minute
  after the gap. If it happens twice, use the first. Show the next reminder
  time before saving.
- **Where to set it:** a **Remind me** control on scheduled and saved trips,
  with days and time for saved trips. It shows the next reminder, with options
  to edit, pause or delete it. Say **"Shown in NoboJatra when it's open"**
  until email is available.
- **When things change:** deleting a saved trip deletes its reminder. Changing
  its start recalculates the time zone and next run. A retry-safe cleanup also
  disables reminders whose trip no longer exists. Deleting an account removes
  all its reminders. A country switch doesn't pause them, but the notification
  says which country the trip is in.

**Delivery (`lib/reminders.ts`):**

1. When the existing notification check runs (each minute while the app is
   open), **one indexed query** looks for that user's due reminders. It makes
   no provider calls. Process at most 5 per check, and don't let a reminder
   error break the notification count.
2. Claim each reminder with one atomic update, a short lease and a random
   token. If the server stops, another check can claim it once the lease ends.
3. Check again that the trip exists, the reminder is enabled, and its revision
   hasn't changed. If the departure time has passed, **don't send a late
   reminder**. Finish a one-off, or move a weekly one to its next date.
   Otherwise, use the real time left, such as "Leave in 12 minutes", not "30
   minutes".
4. Create the notification with the key `reminder:<id>:<departure time>`. The
   existing unique index on `Alert` stops duplicates, including after a crash.
   (The lead time was added to the key: see above.)
5. Move to the next date, **only if the lease token and revision still match**.
   A late worker can't undo an edit or overwrite a newer claim.

Add optional `kind` and `targetId` fields to [Alert.ts](../models/Alert.ts).
Build links on the server from this fixed list of kinds, never from a stored
URL. Keep dismiss and snooze as they are. Show the absolute departure time too,
because "12 minutes" goes out of date.

**Done when:**

- Tests cover simultaneous checks, crashes before and after the notification
  is created, expired leases, and edits or deletion during a check.
- They also cover late reminders, weekly dates, clock changes, limits,
  ownership, and account deletion.
- Tests confirm that a notification check makes **zero** provider calls.
- In a live check, two open tabs show one notification for the reminder.

### 4c. Running reminders while the app is closed (on hold)

**Don't build this yet (D4).** It has two parts: a scheduler and optional
email. The notes below are for when D4 is revisited. The
scheduler can be approved without email.

An open browser can't run reminders while the app is closed, so something
outside it must call the app every few minutes. The free options have
important limits:

| Option | Fit |
|---|---|
| **No scheduler: 4a and 4b only** | **Chosen for now (D4).** Free, and the calendar works while the app is closed |
| cron-job.org, every 5 minutes | Can run every minute and send a secret in a header. A sleeping Render app takes about a minute to start, so the first call may time out. **Regular calls would keep a free Render service awake: up to 744 hours in a 31-day month.** Render's 750 free hours are shared by the workspace. Running out **suspends all its free web services** until the next month. The docs mention two Render addresses, so check how many services share those hours |
| GitHub Actions schedule | Runs at most every 5 minutes, may be late, and can be turned off after 60 days without repository activity. **Not suitable for 15- or 30-minute reminders** |
| Paid Render service or cron job | The most predictable option. Check the current price, and whether a cron job alone meets the timing needs, before deciding |

These limits were checked on 2026-11-29. Confirm the GitHub details, the
cron-job.org timeout and any Render price before choosing. Some of those
details came from third-party sites.

**If approved:**

- **`POST /api/reminders/run`:** requires `REMINDER_RUN_SECRET` of at least 32
  random characters in an `Authorization: Bearer` header, never in the URL.
  Compare SHA-256 hashes in constant time. Return `503` if it isn't set, or
  `401` if it's wrong. Accept no user IDs and return counts only. Allow one
  batch at a time, up to 25 reminders or 20 seconds. The app's rate limiter is
  per process, so use a database lock to prevent overlapping runs.
- **Email is off by default** for each reminder, requires a verified address,
  and is available only when Mailjet and the scheduler are both set up. Every
  email has a link for turning off reminder emails. The signed link opens a
  confirmation page, and only a `POST` changes the setting, because mail
  scanners often open links automatically.
- **Daily limit:** Mailjet's free plan allows **200 emails a day and 6,000 a
  month, shared with verification and password-reset emails**. Limit reminder
  emails to 100 a day. Those limits are 3,100 reminder emails in a 31-day
  month, so also check total Mailjet use, or set a lower limit, to protect
  account emails. Make the daily limit **fail closed**: if its counter can't be
  read, don't send. Today's provider budget allows calls if its counter fails.
- **Avoiding duplicates:** record each email in a `ReminderDelivery` record
  with a unique key before sending. After a timeout, it isn't possible to know
  whether Mailjet accepted the email, so **don't retry automatically**. A
  missed email is better than a duplicate, and the in-app notification still
  appears. Tell people that email isn't guaranteed. Delete these records after
  30 days and with the account.
- **Email after the notification:** an email error must not repeat or undo the
  in-app notification.
- **Monitoring:** log only counts, delay and failure types. Document how to
  change the secret, pause sending, and spot a stopped scheduler. A healthy
  scheduler doesn't prove that emails arrive.

**Done when:** tests cover authentication, overlapping runs, the 20-second
limit, the email limit and its failure, crashes around sending, unsubscribe
links, and unverified addresses. A 48-hour trial with the app closed must
measure delivery times and Render hours **before** people are offered this
option. Send test emails only to an address the owner approves.

### 4d. Weather note

**Status (2026-11-30): built and tested, without 4c.** `pnpm test` (411 tests,
17 of them new), lint, typecheck and the build pass. All 34 new checks pass in
headless Chromium, using a fake weather service on the same computer. One real
OpenWeather check also worked: it counted once towards each limit, and the
weather was calm, so there was no note. The checks for step 1 (81) and 4b (67)
pass too. The checks for 2a–2c, step 3 and 4a weren't rerun.

28 rules were broken on purpose, one at a time. At first, 4 weren't noticed, so
the tests were improved. All 28 are now caught.

**How it works without a scheduler:**

1. The notification check sends the reminder as before. If its weather note is
   on, the check only marks the notification. **It never calls a provider.** A
   test follows everything the check imports to make sure it can't.
2. The open page shows the reminder, then makes a separate request:
   `POST /api/alerts/[id]/weather`. Nothing waits for the answer, so the
   weather can't delay a reminder.
3. The server marks the weather check as used in one update **before** making
   it. Two tabs, repeated requests or a crash can't cause a second one. If it
   fails, there's no note and no retry.

**Rules:**

- **Off by default** for each reminder. There's no check once the trip has
  left, or if the notification was dismissed or the trip deleted.
- **Up to 100 checks a day for the whole app** (`DEMO_BUDGET_WEATHER_NOTES`).
  Each call to OpenWeather also counts towards its limit of 800. If a check
  can't be counted towards the 100, it isn't made. Other features' limits work
  as before.
- **It isn't always a forecast.** Up to 90 minutes before departure, it uses a
  current reading, like the rest of the app, and says when it was taken.
  Otherwise, it uses the nearest forecast and says that it can change.
- **It mentions only** rain over 2 mm an hour ("heavy" over 7.5), wind over 30
  km/h ("very strong" over 45), and visibility under 2 km ("very low" under 1
  km). Readings add snow to rain, so at 3°C or below it says "rain or snow".
- **No note doesn't mean good weather.** The check may have failed or reached
  its limit. The form says so. Storms, flooding and road closures aren't
  checked.

**Worth knowing:**

- Like the reminder, the note appears only while NoboJatra is open.
- It covers the trip's start only, not the route or destination.
- Pop-ups still close after 5.5 seconds, so a slow note may only be seen in the
  bell. If two tabs are open, one may not show the note until its list reloads.
- A reading can be reused for 10 minutes, and a forecast for 30. A reused one
  still counts towards the 100, but not the 800.
- The daily counters are shared with the live site if it uses the same
  database. Local testing added a few to that day's counts, including calls to
  the fake service, which never reached OpenWeather.

**Not tested:** a note from real bad weather, real phones, other browsers, a
real screen reader, or more than one server at a time. Snow, the daily limits
and counter failures were tested only in code.

**Still not planned:**

- **No traffic alerts:** Bangladesh has no live traffic data, and constant
  checks would be costly elsewhere. **No fare alerts:** estimates can change
  because of their source, weather or time, not just the price.

---

## Step 5: Mobile and accessibility (request E)

Every step follows the checklist above. This step fixes existing problems and
then checks the whole app.

| Problem found | Change |
|---|---|
| Place suggestions can't be used with the arrow keys, and aren't marked up as a list for screen readers | Build the standard combobox pattern: labelled input, `listbox` and `option` roles, arrow keys, Enter, Escape and Tab. Announce the number of results. Don't choose a place while text is being composed, which matters for Bangla keyboards |
| No "Skip to main content" link | Add one as the first focusable item. Give each page's main area the same focusable target |
| Some touch targets are small: passenger and camera buttons are 32px, and chips are 36px | Aim for 44px on touch screens, with enough space between them. WCAG 2.2 AA requires 24px, with exceptions |
| Many fields use 14px text, which makes iPhone Safari zoom in | Use at least 16px in text fields, selects and date fields on phones. Don't disable zoom |
| Ride pros and cons, and some notification text, are 10–11px | Use at least 12px, and check with 200% text size |
| Phone navigation scrolls sideways without showing that it does | Add an edge fade and scroll the current link into view, respecting reduced motion (D6) |
| A finger on the map may stop the page from scrolling | Test on real phones first. If confirmed, add a clear way to turn map movement on. It must also work by keyboard and assistive technology |
| The chat panel hasn't been tested on a real phone | Check scrolling, the on-screen keyboard, safe areas and returning focus. Keep the chat button away from actions and credits |

**Also check:** place-field labels, heading order, dialogs, colour contrast,
focus indicators, 200% zoom, a 320px layout, landscape, reduced motion, long
Bangla text, and status shown by colour. The app already stops animation for
reduced-motion users, so don't replace that.

### Tests and done when

- **Automatic:** test keyboard behaviour. Add `axe-core` **as a development
  dependency only** and run it in the local browser checks, with no serious or
  critical issues. Review any exception individually, and don't hide whole
  rules. Automatic checks can't prove that the app is accessible.
- **Keyboard only:** plan a trip, filter rides, save a plan, view a monthly
  summary, and set and delete a reminder.
- **Screen reader:** do the same with VoiceOver on iPhone or Mac, and TalkBack
  on Android if available.
- **Real phones:** an iPhone with Safari and an Android phone with Chrome.
  Record what was tested. Headless browser results don't count as phone tests.

---

## Testing and release

For each step:

1. Write the tests and run all four checks.
2. Run browser checks at 360, 400, 768 and 1440px. Use throwaway accounts on
   localhost, turn email off for that server, and always delete the accounts
   and their data. Simulate provider failures instead of causing real ones.
3. Use only a few real provider requests, and record how many.
4. Review ownership checks, data deletion, logs and the README. Add new
   settings to `.env.example` without real values.
5. After deployment, check that feature on the live site. A successful merge
   doesn't prove that the new code is live.

**If something goes wrong:** steps 1–3 can be undone by reverting their pull
request. New fields are optional, so older code can ignore them. For reminders,
stop the scheduler first, then turn off sending before reverting. Keep the
account-deletion code while any reminder data remains. Don't drop data or
indexes as part of a rollback.

## Risks

| Risk | How the plan handles it |
|---|---|
| People are surprised by a new top ride | D1, "Close call", the weights shown on screen, and before-and-after tests |
| Planned fares are mistaken for spending | Clear wording, separate currencies, and no "paid" labels |
| Totals leave out rows without saying so | Over the limit, show a message, never partial results |
| A route with tolls comes from the cache when tolls should be avoided | The choice is part of the cache key, with a test |
| Reminders are missed, late or repeated | Calendar files first, unique notification keys, leases, edit checks, and clear wording |
| Regular scheduler calls use up the free Render hours | No scheduler until D4 is revisited, then a 48-hour trial |
| Reminder emails use up the password-reset allowance | A separate daily limit that fails closed, and a check on total Mailjet use |
| Mobile changes cause problems elsewhere | Small, shared changes, checks at four widths, and real phones |

## Not included

- Booking, payments, receipts or tracking actual spending
- Avoiding motorways, comparing traffic on every route, or learning a person's
  preferences automatically
- Browser push notifications, SMS, or ongoing weather, traffic and fare alerts
- An "I took this trip" button, deleting or merging plans, or emailed monthly
  reports
- Exporting or printing trip history and fare summaries, including CSV, PDF and
  spreadsheets
- A new navigation design, or assistant access to these features
- Hotels, restaurants, flights and the full trip builder, which need their own
  plan

## Sources checked on 2026-11-29

- [Render: Deploy for Free](https://render.com/docs/free): sleeping services,
  start-up time and free hours (search summary)
- [cron-job.org FAQ](https://cron-job.org/faq/): how often jobs can run and
  custom headers (search summary). The 30-second timeout comes from a
  third-party listing and isn't confirmed
- [GitHub: events that trigger workflows](https://docs.github.com/en/enterprise-server@2.22/actions/learn-github-actions/events-that-trigger-workflows):
  possible delays (search summary of an older Enterprise Server page). The
  5-minute minimum and 60-day rule came from secondary sources, so check them
  in GitHub's current docs
- [Mailjet pricing](https://www.mailjet.com/pricing/): daily and monthly limits
  (search summary)
- [OpenRouteService routing options](https://giscience.github.io/openrouteservice/api-reference/endpoints/directions/routing-options):
  `avoid_features` (search summary), plus the real requests described above
- This app's installed Next.js guide to `error.tsx`
- This repository's history: `484bd32`, which removed alerts, and the deleted
  `FIX_PLAN.md` and `PROJECT_ASSESSMENT_AND_EXPANSION_ROADMAP.md`
