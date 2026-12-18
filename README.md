# RV Lookahead

A phone web app for a big rig: plan a truck-safe route, then see campgrounds 3, 4 and 5 hours of
drive time ahead, which ones fit a 45 ft fifth wheel, and (with the helper) which have an open site
that fits tonight.

Built for a 2026 Brinkley Model G 3970 (45'5" long, 13'4" tall, 8'5" wide, GVWR 23,000 lb) behind
an F-350 DRW. All of that is editable in Settings.

## How it works

| Piece | Source | Notes |
|---|---|---|
| Route | OpenRouteService `driving-hgv` with height, width, length, weight and hazmat | Only avoids restrictions mapped in OpenStreetMap. Keep Garmin RV or Trucker Path for turn-by-turn. |
| Lookahead | Route timeline, stretched by your Pace setting | Works from your live position with Follow me. Refreshes every 30 min of driving. |
| Campgrounds | OpenStreetMap (Overpass) within N miles of the route | State parks, KOAs, federal, county, RV parks. Few post a max length. |
| Live availability | Campflare (many agencies) and Recreation.gov, through the helper | Site lengths, open sites for your dates, park map images where published. |
| Harvest Hosts | Links only | Members only, no public data. |

No key lives in this repo. Keys go either into the phone (Settings, stored in the browser) or into
the helper as encrypted Cloudflare secrets.

## Setup

### 1. Basic (route + campgrounds), 5 minutes
1. Get a free OpenRouteService key: https://openrouteservice.org/dev/#/signup, then copy the Basic token.
2. Open the app on your phone, tap **Settings**, paste the key, check the rig numbers, Save.
3. Optional: Share, Add to Home Screen.

### 2. Live availability helper (Cloudflare Worker), about 15 minutes
1. Keys (free):
   - Recreation.gov RIDB: https://ridb.recreation.gov/ (sign up, Profile, API key).
   - Campflare: email contact@campflare.com and ask for a personal (non-commercial) key. Free for individuals, invite only.
2. Deploy with the command line (the dashboard editor cannot be used: the helper is two files, `worker.js` and `flexpoly.js`):
   `cd worker && npx wrangler deploy`
3. Add secrets, one at a time, with `npx wrangler secret put NAME`:
   - `APP_TOKEN`: any long random string. Required.
   - `ORS_KEY`: backup routing, and lets you drop the key from the phone.
   - `HERE_KEY`: truck routing with restriction notices (free Base Plan).
   - `TOMTOM_KEY`: traffic, closures and stops along the route.
   - `CAMPFLARE_KEY`: live availability and site lengths.
   - `EIA_KEY`: weekly diesel averages for the fuel plan.
   - `RIDB_KEY`: optional, Recreation.gov site lists.
4. In the app's Settings, fill **Helper URL** (`https://rv-lookahead.<you>.workers.dev`) and **Helper app token**.
5. After any change under `worker/`, run `git pull` and `npx wrangler deploy` again. The web app updates on its own; the helper does not.

## What it does now
- **Route:** HERE truck routing for your height, length, weight and propane, with a list of any restriction it could not avoid. OpenRouteService is the backup, and then clearances show as unknown.
- **Overnight stop:** campgrounds 3, 4 and 5 hours ahead (or the next 2 hours with **Stop sooner**), live availability, fit for your trailer, one recommended stop with two backups and the reasons for each.
- **Drive in:** a truck-routed check from your route to the campground, on request.
- **Arrive before dark:** sunset at each campground against your arrival time.
- **Weather:** wind, crosswind, ice and NWS alerts timed to when you get there, radar and a forecast slider.
- **Traffic:** delays and closed roads on the next 8 hours of route.
- **Stops:** truck stops, fuel, rest areas, dump, propane and food, with must-have filters.
- **Fuel plan:** range to your reserve, where to fill up, rough trip cost.
- **Trip planner:** several stops with nights at each.

Everything marks **unknown** separately from **confirmed**. Nothing here is a guarantee: obey posted signs.

## Limits worth knowing
- Low clearances: only as good as OpenStreetMap `maxheight` tags. Back roads are patchy.
- Recreation.gov availability uses the feed its own website uses. It is not an official API and can change or block.
- State park booking sites (ReserveAmerica, UseDirect, Tyler and others) block automated checks. Those get
  website and park map links. Campflare covers some of them legitimately.
- A site's posted length is the pad length. Check slope, trees and turn radius on the park map before booking.

## Share trip summary (v37.2)
On the Drive view, **Share trip summary** copies one short line of text: destination name, miles left,
ETA, when it was made, and whether it is based on your position or the plan. Paste it into the
Home Assistant Plan tab (Trip from phone). It is a manual copy: the button sends nothing over the network, and the
text holds no coordinates, route, key or link.

## Tests
`npm test` is not needed. With Node 20 or newer:
- `node test/core.test.js` route timeline, bands, fit parsing, sunset, ranking, fuel math
- `node test/worker.test.mjs` the helper, with mocked sources
- `node --test test/review.test.mjs test/handoff.test.mjs` hand-offs between features (site check to pick, route change to drive-in, stops to fuel plan)

All tests use mocked data. They do not call live services. GitHub runs them on every push (`.github/workflows/test.yml`).
