# Ergon

Local-first desktop web application that tracks physical conditioning efficiency across **strength (`lbs / beat`)** and **Concept2 rowing (`m / beat`)** by normalizing mechanical output against cardiac cost (**work performed per heartbeat**).

Full product and technical specification: [docs/SPEC.md](docs/SPEC.md).

## Quick Start

Requires **Node.js 22.5+** (tested on Node 25 with built-in SQLite) and desktop **Chrome** or **Edge** on `http://localhost` for Web Bluetooth support.

```bash
npm install
npm run dev
```

Open **http://localhost:5173** in Google Chrome or Microsoft Edge.

- **Local Database:** Automatically created at `data/ergon.db` (gitignored so personal heart rate traces and Concept2 OAuth tokens stay strictly on your machine).
- **Workout A & Workout B:** Pre-seeded out of the box and editable anytime via **Workouts** (including a **Use 50% BW** effective-load helper for bodyweight movements like Pushups).
- **Polar Chest Strap (H9 / H10):** Click **Start Strength → Connect Polar HR** to stream live 1Hz Bluetooth GATT (`0x180D` / `0x2A37`) heart rate & RR intervals, or toggle **Simulator Mode** to test without hardware.
- **Concept2 RowErg:** Click the gear icon next to **Sync Concept2** to connect via Concept2 Logbook OAuth 2.0 (`results:read`) or import a Concept2 Season `.csv` export.

## Scripts

- `npm run dev` — Run local Hono SQLite API (`127.0.0.1:3001`) + Vite client (`localhost:5173`)
- `npm run build` — Typecheck and build production bundle into `dist/`
- `npm run start` — Run single-process production server on `127.0.0.1:3001` (or `PORT`)
- `npm run prod:sync` — Restart the macOS `com.ergon.server` LaunchAgent (auto-pulls `origin/main`, rebuilds if changed, and restarts on `http://localhost:4173`)
- `npm test` — Run Vitest unit and API integration tests
- `npm run typecheck` — Run TypeScript compiler checks

## Always-On Local Production Setup (macOS)

The macOS LaunchAgent (`~/Library/LaunchAgents/com.ergon.server.plist`) runs `scripts/start-prod.sh` from a dedicated detached-HEAD git worktree (`/Users/nutty/agy/ergon-prod`) with its SQLite database stored outside any Git checkout at `~/Library/Application Support/Ergon/ergon.db` (`ERGON_DB_PATH`).

- On every Mac login/reboot (or whenever you run `npm run prod:sync`), `scripts/start-prod.sh` fetches `origin/main`, runs `npm ci` + `npm run build` only if the commit changed, and starts Ergon on **`http://localhost:4173`**.
- If offline, it skips the Git fetch and launches the existing local build immediately.
- Your dev repo (`/Users/nutty/agy/workout_tracker`) stays completely isolated on its own local `data/ergon.db` so feature branches never affect your live workout app.
