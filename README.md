# Ski Serial Check

A mobile web app for scanning the serial number on cross-country skis and
checking whether it is in a list (e.g. club rental skis, a stolen-ski
register, or an inventory).

It runs in the phone's browser and can be installed on the home screen
("Add to Home Screen"). Everything runs on the phone: the list and the scan
history never leave the device, and after the first visit the app works
offline.

## Features

- **Barcode / QR scanning**: point the camera at the ski, and any barcode or QR
  code is read automatically.
- **Printed serial numbers (OCR)**: fit the printed number inside the box and
  tap *Read serial number*. Works with dark text on light backgrounds and light
  text on dark backgrounds. If several values are recognised, tap the right one.
- **Photo fallback**: take or pick a photo if the live camera isn't available.
- **Manual entry**: type the number and tap *Check*.
- **Forgiving matching**: case, spaces and dashes are ignored (`20-123 456` =
  `20123456`). Values that only differ by OCR look-alikes (O/0, I/1, S/5, B/8 …)
  or by a single character are shown as **Possible match**. You compare them
  with the ski and confirm.
- **Your own list**: import a CSV/TSV/TXT file or paste the list. It can be one
  serial per line, or a table with a header row (`Serial;Brand;Model;Owner`).
  The serial column is detected automatically and can be changed. Other columns
  (model, owner, status …) are shown when a ski matches.
- **History**: every check is logged with time and result. Export it as CSV.
  The list view marks serials that have been scanned (✓), which is handy for
  stock-taking.

Excel files: use *File → Save as → CSV* first.

## Running it

```bash
npm install
npm test          # unit tests for the matching logic
npm start         # builds into dist/ and serves on http://localhost:8080
```

Phones only allow the camera on **https** pages (or `localhost`), so to use it
on a phone, host `dist/` on any static HTTPS host.

### GitHub Pages (included)

`.github/workflows/pages.yml` runs the tests, builds the app and publishes it
to GitHub Pages on every push to `main`. Enable it once under
**Settings → Pages → Build and deployment → Source: GitHub Actions**. The app
is then at `https://<user>.github.io/<repo>/`. Open that on the phone and
choose *Add to Home Screen*.

## Project layout

```
src/
  index.html, styles.css   UI
  app.js                   camera, barcode, OCR, list/history handling
  matcher.js               list parsing + matching logic (unit-tested)
  sw.js                    offline cache (file list filled in at build)
  sample-list.csv          example list
scripts/build.mjs          copies src/ and OCR/barcode libraries into dist/
scripts/serve.mjs          tiny local web server (also the data proxy for /live/)
test/matcher.test.mjs      unit tests
```

Libraries (bundled at build time, no CDN): [Tesseract.js](https://github.com/naptha/tesseract.js)
for text recognition and [ZXing](https://github.com/zxing-js/browser) for
barcodes (the browser's built-in `BarcodeDetector` is used when available).

## Tips for scanning

- Use the **Light** button (shown on phones with a torch) for glossy topsheets.
- Hold the phone so the serial number runs horizontally inside the box.
- Wipe off snow and wax. Engraved or very small numbers may need a closer shot
  or manual entry.

## Glide Picker (`/glide/`)

A second app in the same site: pick a fluor-free glide wax for a day in
Holmenkollen from Bull Superski's glide tests (29 tests, Dec 2023 – Mar 2026).
Enter snow temperature (or air temperature), snow humidity and snow type, and it ranks
the gliders that did best in the most similar test conditions, with how Bull
applied them. It also lists every test and per-product statistics, and works
offline.

- App: `src/glide/` (model in `src/glide/model.js`, tests in `test/glide.test.mjs`)
- Data: `glide/glide_data.py` is the source; run `python3 glide/build_tables.py`
  to regenerate the tables and `src/glide/data.json` after adding a test.
- Method and back-testing: `glide/predict.py`, `glide/validate.py`, `glide/RESULTS.md`

## Skirenn live (`/live/`)

A third app: pick a ski race timed with NSF-Timing / EliteTiming and follow
start lists, results and live passings. The interface is in Norwegian.

- **Race picker**: search, period (today / upcoming / earlier), federation,
  sport, "only ongoing", or open a race directly by id or by pasting a
  `live.nsftiming.no/live/<id>` link.
- **Startliste / Resultater / Live**: per class and round (qualification,
  heats, finals). Results can be shown at the finish, at any intermediate
  point or for a section of the course; tap a skier to see all their splits.
  The live tab lists the latest passings, newest first, and marks new ones.
- **Filters**: class, round, timing point, free-text search (name, club, bib),
  status (not started / on course / finished / DNF / DNS / DSQ), club, team,
  region (krets), nation and favourites. Ranks and gaps always refer to the
  whole class, so they stay correct when the list is filtered. The filters are
  kept in the address, so a view can be bookmarked or shared.
- **Automatic refresh** every 10 seconds, on by default for races that are
  ongoing or take place today.

### Running it

The timing API needs a key and does not accept calls from other web pages, so
this app only works through the local server, which keeps the key:

```bash
NSF_API_KEY=<your key> npm start     # then open http://localhost:8080/live/
```

Ask NSF-Timing / EliteTiming of Sweden for a key for your own use. The app does
not work on GitHub Pages (it has no server); the page says so if opened there.
Behind an outbound proxy, also set `NODE_USE_ENV_PROXY=1`.

### On a phone, anywhere: deploy to Render

`render.yaml` describes the server as a free Render web service:

1. On [render.com](https://render.com): **New → Blueprint**, connect this
   repository and pick the branch to deploy.
2. Fill in the two values Render asks for: `NSF_API_KEY` (the timing API key)
   and `ACCESS_CODE` (a code of your own choice).
3. When the deploy is done, open `https://<service-name>.onrender.com/` on
   the phone (the blueprint sets `HOME_PATH=/live/`, so the front page goes
   straight to this app), type the access code once, and choose *Add to Home Screen*.

`ACCESS_CODE` keeps strangers from using your API key through the server: data
requests are refused until the visitor has typed the code, which is then
remembered in a cookie for a year. Ten wrong attempts lock that visitor out for
ten minutes. On the free plan the service sleeps after about 15 minutes without
visits, so the first page load after a pause takes up to a minute.

For development without the API, save responses from `GetRaces` as
`races.json` and from `GetRaceBootstrap/<id>` as `race-<id>.json` in a folder
and start with `LIVE_FIXTURES=<folder> npm start`.

- App: `src/live/` (`model.js` holds the data model and all filtering/ranking,
  tested in `test/live.test.mjs`)
- Proxy: `scripts/serve.mjs` (`/api/live/races`, `/api/live/race/<id>`); it
  shrinks the API's multi-megabyte race document to what the app needs and
  caches it for 5 seconds during a race.

Known limits: updates are fetched by polling (the timing system's push channel
is not used), sprint heats are listed per heat without a combined final
ranking, and relay and biathlon shooting details are not shown.
