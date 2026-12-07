# NoboJatra AI prompt guide

Use these examples in the assistant on the Planner page. Follow-ups such as “make it four passengers” and “show route 2” work in the same chat as the original trip. Example places in Bangladesh, the United States, and the United Kingdom use the corresponding planner country for trip planning. Weather and traffic questions can name a location in another supported country.

## Plan or change a trip

| Try saying | Expected behavior |
| --- | --- |
| “Plan a trip from Gulshan to Banani now for two passengers.” | Opens the route in the planner with vehicle fare estimates. |
| “Take me from Home to BRAC University.” | Uses your saved Home address. An address is needed if Home has yet to be saved. |
| “Plan Dhanmondi to Gulshan via Mohakhali and Banani for three people.” | Adds the stops in that order and prices rides for three people. |
| “Plan from Gulshan to Banani tomorrow at 9 AM.” | Sets a scheduled departure in the trip's local time. The scheduling window is five days. |
| “Show me a route from St Pancras to Waterloo station.” | Plans the trip in a UK planner. |
| “Make it four passengers.” | Keeps the itinerary and recalculates eligible rides for four people. |
| “Add a stop at Mohakhali.” | Updates the existing itinerary and refreshes routes and fares. |
| “Move departure to tomorrow at 8 AM.” | Keeps the trip details and updates its scheduled departure. |
| “Manhattan to Queens.” | Can offer verified places such as Astoria when a more specific destination is needed. Tap an option or choose **Type another answer**. |
| “I need a trip to Gulshan.” | Asks where you’re starting if the chat lacks an origin. |
| “গুলশান থেকে বনানী যাওয়ার পথ দেখাও।” | Handles the route request in Bangla. |

The planner supports one to eight passengers and up to six stops. Chat uses the default wait time at each stop. Use the Planner to set custom wait times and turn on **Avoid tolls**.

## Compare routes, check fares, or save a plan

| Try saying | Expected behavior |
| --- | --- |
| “What’s the cheapest ride across these routes?” | Compares fare estimates for eligible rides. |
| “Which ride is most comfortable?” | Uses vehicle comfort ratings and tells you the relevant fare estimate. |
| “Which route is fastest?” | Compares travel times, including traffic when comparable readings are available for every route. |
| “Which route is shortest?” | Compares distance. |
| “What’s best for me based on my profile?” | Uses your saved travel priority. |
| “Compare price, comfort, travel time, and distance.” | Gives an overview of the route and ride trade-offs. |
| “Show the fares for route 2.” | Prices the existing second route without searching for another itinerary. |
| “Refresh the fares for this trip.” | Refreshes fare estimates in the current trip context. |
| “Show route 2 on the map.” | Opens the already-planned second route. |
| “Save UberX on route 1.” | Saves the plan using an eligible UberX on that route. |
| “Confirm this trip.” | Asks which ride to save if several are available. Confirmation records a plan in NoboJatra. Book and pay in the ride provider’s app. |

## Weather and traffic

| Try saying | Expected behavior |
| --- | --- |
| “What’s the weather in Gulshan right now?” | Shows a current reading and opens the location in the planner. |
| “গুলশানের আবহাওয়া কেমন?” | Shows the weather in Bangla. |
| “Will it rain in London tomorrow at 9 AM?” | Checks a forecast for 9 AM London time. |
| “What’s the forecast for Times Square tomorrow?” | Shows forecast readings for that local day. |
| “What’s the weather at Home?” | Uses your saved Home location. |
| “What’s the weather in Springfield?” | Asks which Springfield if more than one match is plausible. |
| “How’s traffic from Queens to Manhattan right now?” | Checks a route estimate and opens the traffic route when road geometry is available. |
| “How’s traffic near Times Square?” | Checks the road segment nearest Times Square. |
| “What traffic should I expect from St Pancras to Waterloo tomorrow at 9 AM?” | Gives an estimate for the planned departure time. |
| “What’s the traffic on this route?” | Uses the selected route from the current chat. |
| “How’s live traffic near Gulshan?” | Explains that live traffic coverage is unavailable in Bangladesh. This app provides live traffic for the United States and United Kingdom. |

Weather forecasts are available for up to five days when the weather provider has a reading. On a saved traffic preview, check the **Checked** time for the age of the reading.

## Account, saved trips, history, and updates

| Try saying | Expected behavior |
| --- | --- |
| “What email address is on my profile?” | Shows the signed-in account’s email in a private details card. |
| “What country, passenger count, and travel priority are set for me?” | Reads your travel defaults. |
| “What are my saved Home and Work addresses?” | Lists the saved addresses it finds. |
| “Do I have a saved trip named Daily commute?” | Searches your reusable saved itineraries by name. |
| “What trips did I save between December 1 and December 7, 2026?” | Reads saved plans and fare estimates for the date range. |
| “What routes did I search for in the past week?” | Lists recent route searches. |
| “What reminders are active?” | Reads upcoming reminders and their lead times. |
| “Do I have unread notifications?” | Shows the unread count and available notification details. |
| “What’s my next scheduled trip?” | Finds the next upcoming trip. |
| “Which trips do I have tomorrow?” | Finds trips departing tomorrow in their local time. |
| “Check weather and traffic for my 9 AM trip to Banani tomorrow.” | Looks up updated conditions for the matching trip. If several trips qualify, it asks which to check. |

## App help and voice

| Try saying | Expected behavior |
| --- | --- |
| “How do I add my Home address?” | Explains where to save the address in Profile. |
| “Where can I see upcoming trips and live cams?” | Directs you to the relevant pages. Open **Live cams** to watch streams. |
| “How is Best overall decided?” | Explains the travel priority setting and estimate trade-offs. |
| Say “Show me a route from Times Square to Central Park” into the microphone. | Auto detects English and places the transcript in the editable draft. |
| Say “গুলশান থেকে ধানমন্ডি যাওয়ার পথ দেখাও” into the microphone. | Auto detects Bangla. Review spelling and place names before sending. |
| Record silence or a clip the assistant can’t understand. | Prompts you to record again and keeps your draft intact. |

The assistant covers NoboJatra, trips, weather, traffic, and information from your signed-in account. For edits to your account or reminders, use their app screens. The voice recorder accepts English and Bangla, with Auto as the default.

## Edge cases to try

| Case | Expected result |
| --- | --- |
| “Plan a trip from Atlantis to Gulshan.” | Prompts you to correct the place when lookup finds no match. |
| “Plan for nine passengers” or request seven stops. | Explains the trip limit. |
| “Show route 99” after planning a trip. | Asks you to choose a route that exists. |
| “Save this trip” before planning anything. | Asks where the trip starts and ends. |
| Ask for a departure or a forecast beyond the five-day window. | Explains the available window. |
| Ask for a different account’s data. | The data tools are scoped to the signed-in account. |
| Ask about a topic unrelated to NoboJatra. | Redirects to the app’s travel, weather, traffic, or account features. |

## How the cases were checked

Run the app’s regression suite with `npm test`. Use this command for the assistant-focused checks.

```bash
node --test tests/assistant.test.mjs tests/assistant-information.test.mjs tests/assistant-history.test.mjs tests/assistant-voice.test.mjs tests/traffic-reuse.test.mjs tests/route-map.test.mjs
```

| Coverage | Cases checked |
| --- | --- |
| Routes and fares | Immediate and scheduled routes, passengers, stop order, invalid route numbers, partial fare failures, fastest versus shortest, and saving an eligible ride. |
| Follow-ups and validation | Ambiguous places, clickable or typed answers, saved-chat continuity, unrecognized places, and invalid trip inputs. |
| Weather and traffic | Current and forecast readings, local times, cross-country lookups, saved places, ambiguous names, regional coverage, route geometry, and unavailable providers. |
| Account data | Profile cards, named saved itineraries, date-filtered history, recent searches, reminders, notifications, owner isolation, and scheduled-trip changes in conditions. |
| Reliability and voice | Ollama-to-Groq fallback, rate limits, malformed streams, cancellation, invalid audio, unsupported languages, and unclear recordings. |

### Results on December 7, 2026

All 447 regression tests passed. The assistant prompt check ran 13 scenarios with synthetic account, trip, fare, weather, and traffic records. It used the configured chat providers and the app’s own map and save commands. The save check used an in-memory fixture.

| Scenario | Observed result |
| --- | --- |
| Plan Gulshan → Banani for two passengers | Returned a trip card with fares and a planner map action. |
| Current traffic from Queens → Manhattan | Returned an estimate and a traffic route card. |
| Current weather in Bangla | Returned a Bangla weather card. |
| Manhattan → Queens | Offered verified destinations, including Astoria. |
| Cheapest ride and shortest route | Chose the comparison tool, then Groq rate-limited the final reply. |
| Profile email | Chose the profile lookup, then Groq rate-limited the final reply. |
| Next scheduled trip | Chose the upcoming-trip lookup, then Groq rate-limited the final reply. |
| Rain in London tomorrow at 9 AM | Checked the forecast for 9 AM London time and returned a weather card. |
| Essay request | Redirected to NoboJatra’s travel and account features. |
| Save UberX | Saved the fixture plan through the app’s command handler. |
| Show route 2 | Opened the existing second route through the app’s command handler. |
| Live traffic in Gulshan | Correctly reported the coverage limit, then incorrectly offered a traffic-aware estimate as a follow-up. Bangladesh routes use regular drive-time estimates. |
| Where to set Home | Directed the user to Profile → Saved places → Save Changes. |

OpenRouteService returned routes for public examples in Bangladesh, the United States, and the United Kingdom. OpenWeather returned current and forecast readings. TomTom returned route geometry, nearby road traffic, and a scheduled departure estimate. The mobile browser fixture opened a traffic route automatically and reopened it from saved chat.

The browser voice check produced editable English and Bangla drafts with live Whisper, and silence prompted a re-record. The English sample preserved both place names. The Bangla sample contained spelling errors in the place name and route wording.
