# BeatYield

Local-first desktop web application that tracks physical conditioning efficiency across **strength (`lbs / beat`)** and **Concept2 rowing (`m / beat`)** by normalizing mechanical output against cardiac cost (**work performed per heartbeat**).

Full product and technical specification: [docs/SPEC.md](docs/SPEC.md).

## Quick Start

Requires **Node.js 22.5+** (tested on Node 25 with built-in SQLite) and desktop **Chrome** or **Edge** on `http://localhost` for Web Bluetooth support.

```bash
npm install
npm run dev
```

Open **http://localhost:5173** in Google Chrome or Microsoft Edge.

- **Local Database:** Automatically created at `data/beatyield.db` (gitignored so personal heart rate traces and Concept2 OAuth tokens stay strictly on your machine).
- **Workout A & Workout B:** Pre-seeded out of the box and editable anytime via **Configure Workouts** (including a **Use 50% BW** effective-load helper for bodyweight movements like Pushups).
- **Polar Chest Strap (H9 / H10):** Click **Start Strength Session → Connect Polar HR** to stream live 1Hz Bluetooth GATT (`0x180D` / `0x2A37`) heart rate & RR intervals, or toggle **Simulator Mode** to test without hardware.
- **Concept2 RowErg:** Click the gear icon next to **Sync Concept2** to connect via Concept2 Logbook OAuth 2.0 (`results:read`) or import a Concept2 Season `.csv` export.

## Scripts

- `npm run dev` — Run local Hono SQLite API (`127.0.0.1:3001`) + Vite client (`localhost:5173`)
- `npm run build` — Typecheck and build production bundle into `dist/`
- `npm start` — Run single-process production server on `127.0.0.1:3001`
- `npm test` — Run Vitest unit and API integration tests
- `npm run typecheck` — Run TypeScript compiler checks
