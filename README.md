# Personal Bests

A personal progress web app for tracking personal-best goals. It is a static site with no backend. Data is saved as one JSON file in a private GitHub repository.

## Files
- `index.html`, `styles.css`: the page and styling (dark mode)
- `core.js`: the logic for bests (Personal Best, Year Best, Old Best), year goals, exercises and sessions, trends, the heat map, flags, and ideas (no DOM)
- `github.js`: reads and writes the data file through the GitHub Contents API
- `app.js`: the screens, menu, sync, and offline handling
- `versions.js`: the Version History content (the newest entry also powers the “app updated” pop-up). Add a new entry at the top for each change.
- `logo-flame.png`: the flame logo shown in the header
- `running.js`: the logic for Strava runs: which Bests each Strava distance counts toward, automatic bests, trends and projections, places (no DOM)
- `strava.js`: the app's copy of your Strava data (kept in IndexedDB) and the Connect Strava flow
- `vendor/leaflet/`: the map library for the heat map (Leaflet 1.9.4, BSD-2 license)
- `lock.js`: the 4-digit code screen (remembers a device for 7 days). It is a casual lock, not strong security.
- `sw.js`, `manifest.webmanifest`, `icon-v4-*.png`: installable PWA and offline support

## Setup
1. **Create a private data repository** on GitHub, for example `personal-bests-data`. It can be empty.
2. **Create a fine-grained access token** at GitHub → Settings → Developer settings → Personal access tokens. Limit it to that one repository and grant **Contents: Read and write**.
3. **Host the app.** Put these files in a repository (the code can be public, since the token is not stored in it) and turn on GitHub Pages for the `main` branch.
4. **Open the Pages URL** on your phone and desktop. Go to ☰ → Sync settings and enter your username, the data repository name, and the token. The data file (`data/personal-bests.json` by default) is created on the first save.
5. **Install it** from the browser menu (on iPhone: Share → Add to Home Screen).

## Notes
- When the app updates, a pop-up shows the new version and what changed. It appears once per version on each device.
- To ship a new version: add an entry at the top of `versions.js`, and bump `CACHE` in `sw.js`.
- Edits save about a second after you stop, and they are kept on the device while offline. They upload when the connection returns.
- If two devices save at the same moment, the most recent save wins. Each save is a commit in the data repository, so older versions are in its history.
- Changes made on one device appear on others when you open the app or return to it.

## Strava
Runs come from Strava through a GitHub Action in the private data repository (`.github/workflows/strava-sync.yml` and `scripts/strava_sync.py` there). The app never talks to Strava's API itself: a static page can't keep the Client Secret private or run while closed.

1. At strava.com/settings/api, create an API app (a Strava subscription is required to create one). Set **Authorization Callback Domain** to the domain the app is served from (for example `mackayoakey.github.io`).
2. In the app: ☰ → Strava. Enter the Client ID and Client Secret, then tap Save and Connect Strava and approve read-only access.
3. The app saves the ID, secret and one-time code to `strava/connect.json` in the data repository. That starts the Action, which swaps the code for tokens and imports every run. The full history imports over a few hours because of Strava's rate limits (100 detail requests every 15 minutes, 1,000 a day).
4. After that the Action runs every 3 hours, and whenever the app is opened more than an hour after the last sync (the app writes `strava/request.json` to start it).

Only Run, Trail Run and Virtual Run activities are imported. The Action writes `strava/runs.json`, `strava/state.json`, `strava/tokens.json` and `strava/routes/<year>.json`. The app only reads those, so the two never overwrite each other.
