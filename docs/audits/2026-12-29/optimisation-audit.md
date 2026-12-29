# Optimisation audit: whole app (2026-12-29)

What makes NoboJatra slower, heavier or more wasteful than it needs to be,
feature by feature.

**Audited:** branch `fixes` at `4e87bae`.

**Update, same day:** request timing, the quick fixes, faster saving, faster tabs,
the package updates, the small fixes, the assistant and voice work, and a tidy-up
of unused code are done on the branch `perf-timing-quick-fixes`, not yet committed.
That is 81 of the 102 items. Of the rest, 2 need you to check something and 19
are best left alone. Those entries are marked **Done** and still describe the problem as it
was found. See
[What has been done](#what-has-been-done).

## Short answer

Yes, the app can feel close to seamless, except for a new route search, which
depends on the routing provider. Most of the waiting has four causes:

1. **The free host goes to sleep.** The first visit after a quiet spell took 80
   seconds.
2. **Too many database trips, one after another.** Each took about 47 ms from
   the test computer, and most actions make 4 to 10.
3. **The same work is done twice.** Trips are validated twice, prices are fetched
   again on saving, and the assistant re-checks who you are at every step.
4. **Nothing is remembered between tabs.** Going back to a tab you just left
   loads it from scratch.

The size of the JavaScript is not the main problem.

### Do these first

| # | Change | Gain | Size | Risk | ID | Status |
|---|---|---|---|---|---|---|
| 1 | Stop the host sleeping | 80 s first visit goes away | S | Costs money | H1 | Declined |
| 2 | Read session and user in one database trip | About 47 ms on every signed-in request | S | Low | A1 | Done |
| 3 | Connect to the database at start-up | With #2, first home page 1,600 → 677 ms | S | Low | H2 | Done |
| 4 | Stop validating a search twice | With #2, repeat search 333 → 182 ms | S | Low | RS1 | Done |
| 5 | Remember visited tabs for 30 seconds | Return visit 315 → 14 ms | M | Medium: lists can be out of date | N1 | Done |
| 6 | Run fare lookups side by side | With #2, 898 → 768 ms | S | Low | F1 | Done |
| 7 | Don't load map lines where they aren't shown | Largest trip 624 → 42 ms | S | Low | TS1 | Done |
| 8 | Let photo search recover from a failed load | Fixes a bug: retry never works | S | Low | PH1 | Done |
| 9 | Do less before replying when saving a plan | 400 → 166 ms | M | Medium | S1–S4 | Done |
| 10 | Update packages | 31 known advisories → 0 | M | Medium | K1 | Done |

## How to read this

**Evidence**

- **Measured**: timed or counted on the real app or its database.
- **Tested**: changed in a separate copy and compared with the original.
- **Read**: found by reading the code. The problem is real, but its effect is an
  estimate or unknown.

**Size**: S is a small change in one or two files. M touches several files or
needs careful testing. L is a redesign or a data migration.

**Priority**: P1 is clearly felt or a bug. P2 is worthwhile. P3 is small, or only
matters with many more users.

**Three cautions about the numbers**

- Database times are from this computer to Atlas in Mumbai. The time from Render
  was not measured, so the live gain may be smaller or larger.
- Most tested timings are single or few runs. Treat them as a direction, not a
  promise.
- "Trips" to the database are counted from the code. "Session check" means two
  trips: one for the session, one for the user.

---

## 1. Hosting and start-up

| ID | Priority | Problem | Fix | Size | Evidence |
|---|---|---|---|---|---|
| H1 | P1 | **Decided: staying on free hosting.** The free Render service sleeps after 15 minutes without visitors. The first request then took 80 s. | Move to the always-on Starter plan ($7 a month). A free alternative is a regular ping, but the 750 free hours are shared by every service in the workspace, so they can't keep three services awake. | S | Measured once |
| H2 | P1 | **Done.** The database is first contacted when the first visitor arrives (`lib/mongodb.ts`, `lib/auth.ts:30`). | Start both connections in `instrumentation.ts` without waiting for them. | S | Tested |
| H3 | P2 | **Done.** The Pathao price service and live cams also run on Render and can sleep. Pathao has a 6 s limit (`lib/fare-providers.ts:19`), so the first price after a quiet spell probably falls back to the local rate card. | Wake it when the planner opens, without waiting for it. | S | Read |
| H4 | P2 | It isn't known whether the Render service is near the Mumbai database. Distance is added to every trip. | Check the region in Render. If it's far away, moving it helps every feature at once. | S | Not checked |
| H5 | P3 | **Done.** Two separate database clients are kept open: one for sign-in, one for everything else. | Share one connection pool. | M | Read |
| H6 | P3 | Caches and rate limits live in the server's memory, so they are lost on each restart and not shared if you ever run two servers. | Fine for one server. Move them to a shared store only if you scale out. | L | Read |

Every page is built per request because of the security policy
(`app/layout.tsx`, `proxy.ts`). That is deliberate and worth keeping.

## 2. Sign-in, sign-up, Google sign-in and password reset

| ID | Priority | Problem | Fix | Size | Evidence |
|---|---|---|---|---|---|
| A1 | P1 | **Done.** Every signed-in page and API call reads the session, then the user, one after the other: about 94 ms. | Turn on database joins in `lib/auth.ts`, which makes it one trip. The setting's name changes in Better Auth 1.7. | S | Tested |
| A2 | P2 | **Done.** "Forgot password" waits for the email provider, for up to 10 s (`lib/auth.ts:67`). The verification email already doesn't wait. | Send it in the background too, which also gives the same response time whether or not an account exists. Check first how Better Auth handles this itself. | S | Read |
| A3 | P3 | **Checked, kept.** After sign-in and sign-up the page is refreshed and then changed (`router.refresh()`, then `router.push("/")`), which may render twice. | Test whether the refresh is needed. | S | Read |
| A4 | P3 | **Done.** Sign-in pages load the map's stylesheet, because it is imported for the whole app (`app/layout.tsx`). | Import it with the map. | S | Read |

Sign-in pages are otherwise light: 44–47 KB of their own JavaScript. The session
cookie cache is off on purpose, so signing out takes effect at once.

## 3. Navigation, header and page shell

| ID | Priority | Problem | Fix | Size | Evidence |
|---|---|---|---|---|---|
| N1 | P1 | **Done.** Returning to a tab reloads it: about 315 ms each time. | Set `staleTimes.dynamic` to 30 seconds. **Not on its own:** in the test, a newly scheduled trip was missing from its list until it expired. Refresh the affected lists after each change. | M | Tested |
| N2 | P2 | The first visit to each tab stays at about 315 ms, even with N1. | A1 helps slightly. Fetching the likely next tab early would help, at the cost of more database reads. | M | Tested |
| N3 | P2 | **Done.** The whole assistant (chat, cards, voice) is in the JavaScript of every signed-in page (`app/(main)/layout.tsx`). | Load only the button, and the rest on first open. | M | Read |
| N4 | P2 | **Done.** The site icon `app/icon.png` is 263 KB. | Compress it. An icon this size should be a small fraction of that. | S | Measured |
| N5 | P3 | **Done.** `public/brand-icon.png` (1.3 MB) isn't used in the app, tests or docs. | Delete it, once you've confirmed nothing outside the repo links to it. | S | Measured |
| N6 | P3 | **Done.** `/dashboard` and `/ranked-options` only redirect. `/best-options` redirects twice. | Point `/best-options` straight to the fares page if you want. No visible gain. | S | Read |

## 4. Home and route search

| ID | Priority | Problem | Fix | Size | Evidence |
|---|---|---|---|---|---|
| RS1 | P1 | **Done.** A search calls `/validate`, waits, then calls `/routes`, which validates again (`components/map/MapDashboardSection.tsx:350` and `:383`). | Use one request and return the validation errors from it. | S | Tested |
| RS2 | P1 | A new search takes about 1.1–1.3 s, mostly the routing provider. | The app can't speed this up. Show progress clearly, and avoid repeat calls (RS3, RS4). | – | Measured |
| RS3 | P2 | **Done.** Two identical searches at the same moment both call the provider. | Share the request in progress, as live traffic already does. | S | Read |
| RS4 | P2 | **Done.** Routes are remembered for only 2 minutes (`app/api/trip-input/routes/route.ts:23`). Road routes rarely change that fast. | Try 10–30 minutes. Traffic is loaded separately. | S | Read |
| RS5 | P2 | The routes are ready, but the reply waits for the trip to be saved (about 35 KB on average). | Hard to skip, since the page needs the saved trip's ID. Creating the ID first would allow it, but a failed save must then be handled. Shrinking the record (D1) is safer. | M | Read |
| RS6 | P3 | **Done.** Schedule limits are recalculated on every keystroke in the form (`RouteFinderForm.tsx:209`). | Calculate them only when the time or country changes. | S | Read |
| RS7 | P3 | **Done.** The route endpoint has its own copy of the rate limiter, and an `if`/`else` whose two branches are identical. | Use `lib/rate-limit.ts` and remove the branch. | S | Read |

**Plan again cards:** the home page reads up to 300 recent searches to build
these. It took 49 ms, runs alongside other queries, and needs no change now.

The 10-second wait for alternative routes, followed by a single-route retry, is a
decision you already approved, so it is not listed as a problem.

## 5. Choosing between routes

| ID | Priority | Problem | Fix | Size | Evidence |
|---|---|---|---|---|---|
| R1 | P2 | **Done.** Picking another route reads the full trip, saves it, and sends the whole route line back (`lib/trip-history.ts:411`). The page uses only one yes/no value from the reply. | Return only that value. | S | Read |
| R2 | P3 | **Done.** Restoring a past search loads the selected route's line, which isn't used (`lib/planner-restore.ts:69`). | Leave it out of the query. | S | Read |

## 6. Place search and saved places

| ID | Priority | Problem | Fix | Size | Evidence |
|---|---|---|---|---|---|
| L1 | P2 | Each new search does a session check and a budget write before contacting the provider: three trips, about 140 ms, on top of the 300 ms typing pause. | A1 removes one. X1 removes another. | S | Read |
| L2 | P2 | **Done.** Deleting a letter asks the server again for something just shown. | Keep recent results in the browser for a few minutes. | S | Read |
| L3 | P3 | **Done.** Two people typing the same place at once cause two provider searches, each counted as 2 calls. | Share the request in progress. | S | Read |
| L4 | P3 | **Done.** When you keep typing, the browser drops the old request but the server still finishes it and uses allowance. | Pass the cancel signal to the provider call. | S | Read |

## 7. Use my location

| ID | Priority | Problem | Fix | Size | Evidence |
|---|---|---|---|---|---|
| C1 | P2 | **Done.** The start field stays empty until the address name arrives, though the coordinates are known (`RouteFinderForm.tsx:215`). The lookup can queue for up to 8 s when the address service is busy. | Fill in "Current location" at once, then replace the name. Don't overwrite it if the user has since changed the field. | S | Read |
| C2 | P3 | Address lookups are limited to one per 1.1 s for the whole server (`lib/nominatim.ts:19`). | That is the provider's rule. Remember recent results by rounded coordinates if it becomes a bottleneck. | S | Read |

## 8. Search by photo

| ID | Priority | Problem | Fix | Size | Evidence |
|---|---|---|---|---|---|
| PH1 | P1 | **Done.** **Bug.** If the model fails to load once, the failure is kept (`lib/image-classifier.ts:38`). Every retry fails until the page is reloaded. | Clear the stored attempt when it fails. | S | Read |
| PH2 | P2 | **Done.** The 280 KB image library and the model start loading only after a photo is chosen. The comment in the code says it happens when the window opens. | Start loading when the window opens. | S | Measured size |
| PH3 | P3 | The library stays in memory after the window closes. | Leave it, unless low-memory phones have trouble. | – | Read |

## 9. Map

| ID | Priority | Problem | Fix | Size | Evidence |
|---|---|---|---|---|---|
| M1 | P2 | Every map tile goes through five colour filters plus an SVG filter to make it dark (`app/globals.css:382`). This may make dragging jerky on cheap phones. | Test on a real low-end phone first. If it's slow, use a free dark tile set or drop the SVG filter. | M | Read |
| M2 | P3 | Each traffic section of a route is drawn with three lines. | Leave it unless M1's test shows a problem. | – | Read |

The map code (54 KB) already loads only where a map is shown.

## 10. Live traffic and the traffic layer (US and UK only)

| ID | Priority | Problem | Fix | Size | Evidence |
|---|---|---|---|---|---|
| T1 | P2 | **Done.** Each traffic tile does a session check and a budget write first: about 140 ms per tile, with many tiles per view. All of them update the same database record. | Count tiles in memory and save the total every few seconds. | M | Read |
| T2 | P2 | **Done.** Tiles are remembered per browser but not on the server, so each user uses allowance for the same tile. | Keep tiles on the server for 60 s, if the provider's terms allow it. | M | Read |
| T3 | P3 | Traffic for other routes is loaded one by one, with four trips each. | It runs in the background on purpose. A1 and X1 are enough. | – | Read |

Dhaka has no live traffic from this provider, so none of this affects Bangladesh.

## 11. Weather and place weather

| ID | Priority | Problem | Fix | Size | Evidence |
|---|---|---|---|---|---|
| W1 | P2 | **Done.** Simultaneous requests for the same place each call the provider (`lib/weather.ts:390` and `:472`). The daily allowance is only 800. | Share the request in progress. | S | Read |
| W2 | P3 | **Done.** The weather caches have no size limit. Old entries go only when they expire. | Add a limit, as traffic has. | S | Read |

## 12. Fares, filters and "Best overall" order

| ID | Priority | Problem | Fix | Size | Evidence |
|---|---|---|---|---|---|
| F1 | P1 | **Done.** Conditions, vehicle rates and Pathao prices are fetched in sequence (`app/api/fares/route.ts:96–105`). | Start the vehicle rates alongside the conditions. | S | Tested |
| F2 | P2 | **Done.** The 16 vehicle rates rarely change but are read from the database each time, here, on saving and in history. | Remember them for 5–10 minutes. New rates would then take that long to appear. | S | Read |
| F3 | P2 | **Done.** Pathao prices aren't remembered, so the planner preview, fares page, assistant and saving each ask again. | Remember a quote for 1–2 minutes per trip and vehicle. | S | Read |
| F4 | P3 | **Done.** The fares reply includes the full route line again, which the planner may already have. | Reuse it when coming from the planner. A direct link still needs it. | M | Read |

Filters, sorting and priority changes happen in the browser without a new
request. The "Best overall" order is worked out from the same prices.

## 13. Saving a plan

Saving took a median of 374 ms in `app/api/trip-input/select/route.ts`.

| ID | Priority | Problem | Fix | Size | Evidence |
|---|---|---|---|---|---|
| S1 | P2 | **Done.** Seven database trips run one after another, and the trip is read twice. | Reuse the first read and update only the changed fields. Keep the check that the trip belongs to the user. | M | Measured |
| S2 | P2 | **Done.** Weather is fetched, then traffic. | Fetch both together. | S | Read |
| S3 | P2 | **Done.** A new Pathao price is fetched on saving, so the saved price can differ from the one the user saw. | F3 fixes both the wait and the mismatch. | S | Read |
| S4 | P2 | **Done.** The reply waits for the "plan saved" notification to be written. | Write it after replying, with Next's `after()`. The bell's refresh must then allow for a short delay. | S | Read |

## 14. Trip summary

| ID | Priority | Problem | Fix | Size | Evidence |
|---|---|---|---|---|---|
| TS1 | P1 | **Done.** The page reads the whole trip, including map lines it never shows (`lib/trip-history.ts:693`). For the largest trip that took 624 ms instead of 42. A typical trip is unaffected (49 against 47). | Leave the coordinates out of the query. This also speeds up calendar downloads for scheduled trips. | S | Measured |
| TS2 | P2 | **Done.** The page loads, then asks for the data in a second request with its own session check. | Load the trip with the page. | M | Read |

Copying the plan happens in the browser and needs nothing.

## 15. Trip history, route searches and monthly summary

| ID | Priority | Problem | Fix | Size | Evidence |
|---|---|---|---|---|---|
| TH1 | P2 | **Done.** Saved plans, vehicle list and country are read one after another (`app/api/trip-input/history/route.ts`). | Read them together. Saves about 90 ms. | S | Read |
| TH2 | P2 | **Done.** The page loads route searches first, then the browser asks for saved plans, though saved plans is the tab shown first. | Load saved plans with the page. | M | Read |
| TH3 | P2 | **Done.** All tabs' data is requested whichever tab is open: route searches with the page, saved plans even on the monthly tab. | Load only the open tab. | M | Read |
| TH4 | P3 | **Done.** Leaving the monthly tab and returning loads it again. | Keep the last result (`lib/use-load.ts` keeps none once a screen closes). | S | Read |
| TH5 | P3 | **Done.** Changing a date searches at once, so typing a year by hand can send several searches. The vehicle list is re-read each time too. | Wait briefly after typing, and send the vehicle list once. | S | Read |
| TH6 | P3 | **Done.** "Last 7 days" is read separately, though it's part of the six-month list. | Take it from the longer list, allowing for that list's limit. | S | Read |
| TH7 | P3 | Finding saved plans checks all of a user's searches: 78 checked to return 10. It takes 3 ms today. | Add an index covering only trips with a chosen vehicle, once there is much more data. | S | Measured |
| TH8 | P3 | The monthly summary reads the country, then the plans. | The month depends on the country's time zone, so the order is needed. A1 helps. | – | Read |

## 16. Saved trips

| ID | Priority | Problem | Fix | Size | Evidence |
|---|---|---|---|---|---|
| ST1 | P2 | **Done.** The page loads, then makes two more requests (trips and reminders), each with its own session check. | Load both with the page. | M | Read |
| ST2 | P3 | **Done.** Editing reads the trip twice, and then checks its reminder even when the place didn't change. | Pass the first copy along, and check the reminder only when the time zone changes. Keep the "changed elsewhere" check. | S | Read |
| ST3 | P3 | **Done.** The list and the limit check load trips from every country, then filter them. | Filter by country in the query. Keep treating trips without a country as Bangladesh. | S | Read |

## 17. Scheduled trips, reminders and calendar

| ID | Priority | Problem | Fix | Size | Evidence |
|---|---|---|---|---|---|
| SC1 | P3 | **Done.** Reminders load after the page, in a separate request. | Load them with the page. | M | Read |
| SC2 | P3 | **Done.** Creating a reminder makes about six trips in sequence, including two counts for the limit. | Look up the trip and the first count together. Keep the second count, which stops two requests passing the limit. | S | Read |
| SC3 | P3 | Reminders that are due are sent one at a time during the bell's check. | It's capped and rarely more than one. Leave it. | – | Read |
| SC4 | P3 | Weather notes make about five trips. | They're fetched in the background after the reminder shows. Leave them. | – | Read |

The scheduled list already leaves out map lines. Calendar files are small and
made on request; only TS1 applies.

## 18. Notifications

| ID | Priority | Problem | Fix | Size | Evidence |
|---|---|---|---|---|---|
| B1 | P2 | **Done.** The bell checks every minute and also each time the window gets focus, with no minimum gap (`NotificationBell.tsx:310` onwards). | Skip the focus check if one ran in the last 15–20 s. | S | Read |
| B2 | P2 | Each check takes 202 ms. | A1 brings it to 153 ms. | S | Tested |
| B3 | P2 | **Done.** Dismiss and snooze wait for the server before the row goes. | Remove it at once and put it back if the request fails. | S | Read |
| B4 | P3 | **Done.** The list, then the unread count, are read in sequence (`lib/alerts.ts:160` and `:173`). | Read them together. | S | Read |

The bell correctly stops checking when the tab is hidden.

## 19. Profile, country and account deletion

| ID | Priority | Problem | Fix | Size | Evidence |
|---|---|---|---|---|---|
| PR1 | P3 | **Done.** The profile page reads the profile, then checks for a password. | Do both together. Saves about 47 ms. | S | Read |
| PR2 | P3 | Changing country saves, then reloads the page data. | The reload is needed, because every list depends on the country. A1 helps. | – | Read |
| PR3 | P3 | **Done.** `GET /api/profile` creates a record while reading, and no code in the app calls it. | Remove it, unless something outside the app uses it. | S | Read |

Account deletion runs in a fixed order for safety. Leave it alone.

## 20. Live cams

| ID | Priority | Problem | Fix | Size | Evidence |
|---|---|---|---|---|---|
| LC1 | P2 | **Done.** The page embeds another Render app that can take up to a minute to wake. | Same choice as H1. Failing that, wake it when the user points at the Live cams link. | S | Read |

The page already explains the wait and offers Reload and "Open in new tab".

## 21. Trip assistant

No assistant response times were measured, so these are in likely order of value.

| ID | Priority | Problem | Fix | Size | Evidence |
|---|---|---|---|---|---|
| AI1 | P2 | **Done.** Each step calls the app's own endpoints, and each call checks the session again. Planning and pricing a trip makes about four such calls: roughly 0.4 s. | Pass the already checked user to shared functions. Keep the ownership checks. | M | Read |
| AI2 | P2 | **Done.** Before the reply starts, it reads the profile, then the chat. A new chat is created, listed and trimmed, all before the model is asked. | Read both together, and trim after replying. | S | Read |
| AI3 | P2 | **Done.** Start and destination are looked up one after the other, for trips and for traffic. | Look them up together. Uncached lookups must still wait 1.1 s apart (C2), so most of the gain is on cached ones. | M | Read |
| AI4 | P2 | **Done.** Up to four model calls per message, each sending the instructions, tools and conversation again. | Measure the prompt first. Then send only the tools that fit the question and shorten old messages. | M | Read |
| AI5 | P2 | **Done.** Comparing prices up to three routes, each reading the same trip, profile and rates. | Read them once. F2 and F3 also help. | M | Read |
| AI6 | P2 | **Done, by F3.** Saving by chat gets the prices, then prices the ride again. | F3 fixes this. | S | Read |
| AI7 | P2 | **Done.** Every piece of streamed text redraws the whole chat, all cards included, and scrolls (`AssistantLauncher.tsx:348` and `:191`). | Redraw only the changing message, and group updates per frame. | S | Read |
| AI8 | P3 | **Done.** Following the chat always scrolls to the bottom, even if the user scrolled up to read. | Scroll only when they're already near the bottom. | S | Read |
| AI9 | P3 | **Done.** Each message loads the entire stored chat, cards included. | Load only what the model needs. | M | Read |
| AI10 | P3 | **Done.** The chat list is fetched each time it's opened. | Show the last list while refreshing. | S | Read |

## 22. Voice input

| ID | Priority | Problem | Fix | Size | Evidence |
|---|---|---|---|---|---|
| V1 | P2 | **Done.** A 30-second clip is up to 960 KB uncompressed, which is slow on mobile data. | A compressed format would be much smaller, but the server relies on the current one to check the length. Needs a new check first. | M | Read |
| V2 | P3 | **Done.** When the language is unclear, the clip is transcribed two more times. | Suggest choosing a language after this happens once. | S | Read |
| V3 | P3 | **Done.** The server reserves the maximum size for every clip, however short. | Reserve only what arrives. | S | Read |

## 23. Offline notice, installation and error pages

Nothing to fix. The offline bar is tiny and only informs. The app can be added to
a home screen, but keeps nothing for offline use. Showing saved plans offline
would be a new feature, not an optimisation. The icon (N4) also affects
installing.

## 24. Shared server work and monitoring

| ID | Priority | Problem | Fix | Size | Evidence |
|---|---|---|---|---|---|
| X1 | P2 | Every outside call first waits for a database write that counts it (`lib/provider-budget.ts:92`): about 47 ms, across routes, places, weather, traffic, Pathao and tiles. | Make the count and the call together for providers with plenty of room. The limit could then be passed slightly. Keep the strict version for paid ones and wherever `required` is set. | M | Read |
| X2 | P2 | **Done.** Slow requests are invisible in production. Failures are logged, durations aren't. | Record how long each request took in `withRequestLogging`. Do this early, so later changes can be proved. | S | Read |
| X3 | P2 | **Done.** 16 of the 31 API routes don't use that wrapper, including history, saved trips, notifications and place search. | Wrap them. Leave the sign-in route to Better Auth. | S | Measured |
| X4 | P3 | The rate limiter goes through every stored user on each check, up to 10,000. | Clean up at intervals. No effect at today's size. | S | Read |

## 25. Database storage

There are 250 trip records using 8.7 MB. The average is 35 KB and the largest is
1.43 MB.

| ID | Priority | Problem | Fix | Size | Evidence |
|---|---|---|---|---|---|
| D1 | P2 | **Code done; the database step runs after release.** The chosen route is stored twice, and map lines are stored as long number lists. | Dropping the duplicate gives 5.28 MB. Also using a compact line format gives 1.07 MB, 88% less. Old records must still be readable. | L | Measured |
| D2 | P2 | Searches are kept for ever. 199 of 250 never had a ride chosen, and 221 are over 30 days old. | Drop the map lines from old unsaved searches, or delete them after a period. **Your decision**, because it removes history users can see. | M | Measured |
| D3 | P3 | **Code done; the database step runs after release.** Four collections have a separate `userId` index that a larger one already covers: trips, notifications, saved trips and chats. The profile declares its index twice. | Remove the spare ones. Slightly faster saving. | S | Measured |
| D4 | P3 | **Code done; the database step runs after release.** `alerts` still has an index on `savedTripId`, which the current code doesn't define. | Drop it after checking. | S | Measured |

## 26. Packages, unused code and checks

| ID | Priority | Problem | Fix | Size | Evidence |
|---|---|---|---|---|---|
| K1 | P1 | **Done.** 31 known security advisories: 5 critical, 9 high, 14 moderate, 3 low. None of the critical ones appears to affect how this app is set up, though one MongoDB advisory wasn't fully checked. | Update Next, Better Auth, Mongoose and MongoDB. In a copy, 2 moderate ones remained, the build passed and all 452 tests passed. Lint wasn't run there. | M | Tested |
| K2 | P3 | **Done.** `tw-animate-css` is installed but never imported. | Remove it. | S | Measured |
| K3 | P3 | **Done.** `@types/leaflet` is listed as a runtime package. `server-only` is imported throughout `lib` but not listed. | Move the first and add the second. | S | Measured |
| K4 | P3 | **Done for `Camera`; the others kept.** `models/Camera.ts` isn't used. `Place`, `Map_route` and `TrafficData` are used only when deleting an account. | Remove `Camera`. Before removing the others, check that their collections are empty. | S | Measured |
| K5 | P3 | **Done.** About 47 functions and values are exported but used only in their own file. | Tidy up over time. No speed gain. | S | Measured |
| K6 | P3 | **Done.** CI runs type-check, lint, tests and build in one line. | Run them side by side for faster pull request checks. | S | Read |
| K7 | P3 | **Done.** Mongoose warns repeatedly in the server log that the `new` option used in `lib/provider-budget.ts` is being retired. Found while testing the fixes. | Use `returnDocument: "after"`, as the rest of the code does. | S | Measured |

`fix-scheduled-times.mts` had nothing left to repair, and `test-tomtom.js` tested a
TomTom service the app doesn't use, so both were removed. `review-demo-host.mjs`
is described in `docs/demo-operations.md`, so it stays.

---

## Already good

- Files are compressed and cached for a long time by the browser.
- The home page reads its data in parallel, and each page reads the session and
  profile only once.
- The map and the photo library load only when needed.
- Long lists leave out map lines.
- Live traffic shares identical requests.
- Hidden tabs don't check for notifications.
- On a simulated slow phone, content first appeared in 0.85 s.

## What has been done

| ID | Change |
|---|---|
| X2 | Every wrapped request logs one line with its feature, status and time taken. Requests of 1 s or more are marked `"slow":true`. The line holds no user, address or trip details. |
| X3 | All 31 API routes except sign-in are now wrapped. The bell's check and map tiles log only slow requests, because they would bury everything else. |
| A1 | The session and user are read in one database trip. |
| H2 | Both database connections open when the server starts, without delaying it. |
| RS1 | A search is one request. The old `/api/trip-input/validate` endpoint had no other use and was removed. |
| F1 | Vehicle rates and Pathao prices load while the weather and traffic are fetched. |
| TS1 | The trip summary and calendar download no longer read map lines. |
| TH1 | Saved plans, the vehicle list and the country are read together. |
| B1 | Returning to the window doesn't repeat a bell check made in the last 15 s. |
| C1 | "Current location" appears at once and is replaced by the address. It never overwrites a place chosen since. |
| PH1 | Photo search recovers after a failed load, also when the same photo is chosen again. |
| PH2 | The photo model starts loading when the window opens. |
| K1 | Next 16.5.3, Better Auth 1.7, Mongoose 9.13 and MongoDB 7.9. MongoDB stays on the version Mongoose uses; 8 is a new major release. Two smaller packages are held at their fixed versions in `pnpm-workspace.yaml`. |
| K7 | The retired option is replaced, so the warning is gone. |
| F2 | Vehicle rates are remembered for 5 minutes and shared by fares, saving and history. |
| F3, S3, AI6 | A Pathao price is remembered for 5 minutes per trip and vehicle, so a plan is normally saved with the price that was shown. |
| W1, W2 | Requests for the same place's weather share one call. Each weather cache holds 500 places at most. |
| S1, S2 | Saving checks weather and traffic together and writes the plan in one update, which still requires the trip to be the user's own. |
| S4 | The "plan saved" notification is written after the reply. The bell looks for it a second later. |
| N1 | Tabs are kept for 30 seconds. Searching, choosing a route, saving a plan, and changing a saved trip or reminder all clear them. |
| TS2, ST1 | The trip summary and saved trips arrive with their data. If loading it fails, the page asks again as before. |
| TH2, TH3 | Trip history loads only the open tab. Route searches have their own endpoint, `/api/trip-input/searches`. |
| H3 | Opening the planner in Bangladesh wakes the Pathao service, at most once every 10 minutes for the whole app. |
| LC1 | Pointing at the live cams link in the header, or reaching it with the keyboard, wakes that site. The visit is made by the server, so the other site learns nothing about the user. |
| RS3 | Identical searches made at the same moment share one request. Each user still gets their own trip. |
| RS4 | Routes are remembered for 15 minutes, for 200 trips at most. A single route is kept for only 2, because it can mean the alternatives took too long. |
| N4 | The icon went from 263 to 87 KB, with no visible difference. Smaller versions had visible speckles or banding. |
| A2 | "Forgot password" replies without waiting for the email. |
| B3 | A dismissed or snoozed notification goes at once, and returns with a message if that fails. |
| L2 | Place searches from the last 5 minutes are answered in the browser. |
| AI1, AI5 | Finding places, planning, pricing and saving are shared functions in `lib`. The assistant calls them directly with the user it has already checked. Ownership checks, limits and caches are the same, and each step still logs its time. Comparing routes reads the trip and the profile once. |
| AI2, AI9 | The profile and chat are read together. Only the latest 24 messages are loaded, and old chats are deleted after the answer. |
| AI3 | A trip's places are looked up together. The gap of 1.1 s between address lookups is kept. |
| AI4 | Instructions and tools came to about 10,000 characters, two thirds of it tools. A plain single request now sends only the tools it could need, and long old messages are dropped. Both already applied to Groq and now apply to Ollama too. |
| N3, AI10 | Pages load only the chat button: about 23 KB less compressed JavaScript. The window downloads when someone reaches for the button. Recent chats show at once while they refresh. |
| AI7, AI8 | Only the message that is changing is redrawn, once a frame. Someone who has scrolled up is left there. |
| V1, V3 | Recordings upload at a quarter of the size: 30 s is 240 KB instead of 960 KB. The size is the length, so the server's limit still holds. Memory is used only for what arrives. |
| V2 | An unclear language is tried once more, in Bangla, instead of twice more. After that the user is asked to choose a language. |
| H5 | Sign-in uses the app's database connection. |
| T1, T2 | A map tile no longer waits for the database, and everyone shares it for as long as TomTom's own header allows (60 s when checked). |
| F4, R1 | The fares page reuses the line the planner has already drawn. Choosing another route sends back only what the page needs. |
| L3, L4 | People typing the same place share one search, and a search nobody is waiting for is cancelled. |
| TH4, TH5, TH6 | The monthly tab is kept for 30 s, typing a date waits a moment, and "Last 7 days" comes from the list already read. |
| ST2, ST3, SC1, SC2, B4, PR1, R2, RS6 | Fewer or side-by-side reads, and less recalculating. |
| A3 | Kept. A page seen while signed out can be remembered for 30 seconds, and the refresh clears it. |
| A4 | The map's stylesheet loads with the map. |
| N5, N6, PR3, RS7, K2–K5 | Unused code is gone: the old icon, `Camera`, two endpoints, two scripts, a package, a second rate limiter, 7 unused functions and values, and unused theme colours. 112 names used only in their own file are no longer exported. `Place`, `Map_route` and `TrafficData` stay because their collections still hold records that account deletion must remove. |
| K6 | The four checks on a pull request run side by side. One result is still reported as `check`. |
| D1, D3, D4 | New trips store their line once, as compact text. `scripts/tidy-database.mts` does the same for old trips and drops five spare indexes. A trial run without changes found all 250 trips convert exactly: 5.5 MB of map lines becomes 0.7 MB. |

### Before and after

Milliseconds, from production builds on this computer with the same script.
"Before" was run on 28 December. The other two were run on 29 December, after the
quick fixes and after the rest.

| Action | Before | Quick fixes | Now | Runs |
|---|---|---|---|---|
| First home page after a restart | 1,600 | 854 | 727 | 1 |
| Later home pages | 203 | 202 | 159 | 3 |
| Repeated search, click to routes | 333 | 189 | 175 | 1 |
| Click to see fares | 898 | 707 | 463 | 1 |
| Fares, first time | 851 | 660 | 543 | 1 |
| Fares, same trip again | – | 344 | 103 | 5 |
| Saving a plan | 374 | 400 | 166 | 3 |
| Going back to a tab within 30 s | 315 | 314 | 14–16 | 5 |
| First visit to a tab | 315 | 305–313 | 308–318 | 5 |
| Notification check | 202 | 183 | 144 | 5 |
| New search | 1,303 | 1,484 | 1,519 | 1 |

A new search did not get faster: it depends on the routing provider. The first
visit to a tab takes as long as before, but trip history and saved trips now have
their data at that point instead of asking for it next. Database trips were also
quicker in the last run, so part of the small gains (home pages, notification
check) may not come from these changes. The fares shown were identical in all
three runs.

The assistant and tidy-up work came after this table. Running the script once more
gave similar times (fares 508, saving 165, tabs 313–315 first and 15 on return).
The assistant's own time wasn't measured before, so there is no before and after
for it.

### How it was checked

- 483 tests passed, 31 of them new. Lint, types and the production build are
  clean, all on the updated packages. `pnpm audit --prod` finds nothing.
- For the assistant group, in a browser: the chat window downloads on demand, plans
  a trip, starts a new chat each time and reopens an old one. A spoken English
  sentence was transcribed from the smaller recording. Traffic tiles arrived.
- In a browser with throwaway accounts: refused trips, planning, fares, saving,
  the summary, history and its filters, current location, the bell and photo
  search.
- For the 30-second tabs: a deleted saved trip, a new reminder and a new plan all
  showed correctly on a quick return. The planner kept its routes and the chosen
  route, also when opened from a link.
- A plan saved through the assistant got its notification.
- For the second group: both services were visited once, two searches at once made
  one request, deleting a letter sent nothing, and a dismissal that failed put
  the notification back.
- The accounts and their data were deleted afterwards.
- Not checked: a real password reset email, waking a service that is truly
  asleep, the live site, a Bangla recording, the microphone button itself, and
  Google sign-in, which matters more now that sign-in shares the app's database
  connection.

### Worth knowing

- Someone who searches before the address arrives gets a trip named "Current
  location" in their history. Before, they had to wait.
- Opening the photo window now downloads the model even if no photo is chosen.
- A page left open while this is deployed must be reloaded before it can search,
  because it still calls the removed endpoint.
- A change made on another device can take up to 30 seconds to show in a tab you
  have just visited.
- After the vehicle rates are reseeded, the old ones can show for up to 5
  minutes. A restart clears them at once.
- If the server stops in the moment after a plan is saved, the plan is kept but
  its notification can be lost.
- `pnpm audit` still lists 7 advisories in the lint tools, which are never part
  of the deployed app.
- Waking the live cams helps only a little: pointing at a link gives a second or
  so of a wait that can last a minute. Pathao gains more, because planning a trip
  takes longer than that.
- Waking uses some of the free hours of whichever account hosts those services,
  but only while someone is using the app.
- **After this is released, going back to an older version is harder.** The old
  version can't draw the map line of a trip saved by the new one.
- Run `scripts/tidy-database.mts` only after the release, and after a backup. The
  old version can't read converted trips and would put the indexes back.
- The count of map tiles is saved every 5 seconds, so a server that stops can lose
  a few seconds of it.
- A page left open during the release must be reloaded before voice input works. It
  says so.
- `public/brand-icon.png` had a public address. Nothing in the project used it, but
  links from elsewhere can't be checked.
- TomTom's caching header was checked, but its legal terms couldn't be read.
- To find slow requests, search the Render logs for `"slow":true`.

## Suggested order for the rest

1. **Try Google sign-in and a real password reset email** on this branch.
2. **Release it**, then watch the timing lines for a few days.
3. **Back up the database, then run** `scripts/tidy-database.mts` (D1, D3, D4).
4. **Hosting:** check the Render region (H4).
5. **Map:** try dragging it on a cheap phone (M1).

## Recommended to leave alone

- **Unsaved searches (D2):** keep them all. They take little space.
- **Provider limits (X1):** keep them strict. Letting a few calls past would save
  only about 47 ms.
- The other 17 either belong to an outside provider, are there on purpose, or only
  matter with many more users.

Decided: hosting stays free (H1).

## A change already made to the database

While testing the package updates in a copy, the newer Better Auth added four
indexes to the configured database by itself: `session_userId_idx`,
`session_token_uidx`, `user_email_uidx` and `account_userId_idx`. No records
changed. They speed up sign-in checks, and the update now on the branch needs them
anyway, so keep them.

## Not covered

- Response times for the assistant, voice and live cams. Photo search took about
  8 s to load and match in a test browser without graphics acceleration, so real
  devices will differ.
- Real phones, and real mobile networks.
- Many people using the app at once.
- Signed-in pages on the live site, and database speed from Render.
- Minor details of a few display components, which were skimmed.
