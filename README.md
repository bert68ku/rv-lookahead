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
2. Create a free Cloudflare account, then **Workers & Pages, Create, Worker**. Name it `rv-lookahead`. Deploy, then **Edit code**, replace everything with `worker/worker.js`, Deploy.
3. **Settings, Variables and Secrets**:
   - Secret `RIDB_KEY`, secret `CAMPFLARE_KEY` (when you have it), secret `ORS_KEY` (lets you drop the key from the phone).
   - Secret `APP_TOKEN`: any long random string.
   - Text variable `ALLOWED_ORIGIN` = `https://bert68ku.github.io`
4. In the app's Settings, fill **Helper URL** (`https://rv-lookahead.<you>.workers.dev`) and **Helper app token**.
   The header then says "Live availability on".

Command-line alternative: `cd worker && npx wrangler deploy`, then `npx wrangler secret put RIDB_KEY` and so on.

## Limits worth knowing
- Low clearances: only as good as OpenStreetMap `maxheight` tags. Back roads are patchy.
- Recreation.gov availability uses the feed its own website uses. It is not an official API and can change or block.
- State park booking sites (ReserveAmerica, UseDirect, Tyler and others) block automated checks. Those get
  website and park map links. Campflare covers some of them legitimately.
- A site's posted length is the pad length. Check slope, trees and turn radius on the park map before booking.

## Tests
`node test/core.test.js` (route timeline, bands, fit parsing) and `node test/worker.test.mjs` (helper, mocked sources).
