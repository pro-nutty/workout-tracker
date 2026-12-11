# BeatYield — Finalized Product & Technical Specification

This specification merges the original **BeatYield PRD** with all architectural, mathematical, and UX decisions resolved during design review.

---

## 1. Product Overview & North-Star Metrics

**BeatYield** is a local-first desktop web application that tracks physical conditioning efficiency across strength and rowing by normalizing mechanical output against cardiac cost (**work performed per heartbeat**).

### 1.1 Strength Efficiency (`lbs / beat`)
$$\text{Strength Yield} = \frac{\text{Completed Tonnage (lbs)}}{\text{Total Wall-Clock Heartbeats}}$$

- **Completed Tonnage (`lbs`):** Sum of $\text{load}_{\text{lbs}} \times \text{completed\_reps}$ across all rounds in the session.
- **Total Wall-Clock Heartbeats:** Integrated from 1Hz live BLE Heart Rate from `Start` to session completion (`End` or `End Early`):
  $$\text{Total Beats} = \sum_{t=1}^{T_{\text{wall}}} \frac{\text{BPM}_t}{60}$$
- **Pause Rule:** Pressing `Pause` freezes the EMOM interval timer, **not** heartbeat accumulation. Wall-clock cardiac cost continues counting while paused so mid-session rest cannot artificially inflate `lbs / beat`.
- **Early Termination Rule:** Pressing `End Early` saves completed tonnage and heartbeats accumulated up to termination, and marks the session **`Partial`**.

### 1.2 Cardio Efficiency (`m / beat`)
$$\text{Cardio Yield} = \frac{\text{Work Distance (m)}}{\text{Avg Work HR (bpm)} \times \left(\frac{\text{Work Time (s)}}{60}\right)}$$

- Computed directly from Concept2 Logbook summary work metrics (`distance`, `time`, and `heart_rate.average`) for both continuous and interval rows.

---

## 2. System Architecture & Tech Stack

```mermaid
flowchart LR
  Polar["Polar H9/H10 Strap"] -- "Web Bluetooth GATT (0x180D / 0x2A37)" --> SPA["Vite + React + TS Client (localhost)"]
  SPA -- "REST /api/*" --> API["Local Node API (Hono/Express)"]
  API -- "SQLite" --> DB[("data/beatyield.db (Gitignored SQLite)")]
  API -- "OAuth 2.0 (results:read)" --> C2["Concept2 Logbook API"]
```

- **Frontend:** Vite + React + TypeScript + Tailwind CSS + Recharts.
- **Visual Theme:** High-contrast dark athletic HUD optimized for across-the-room readability (6–10 ft viewing distance during EMOM lifts).
- **Backend:** Lightweight local Node.js server (Hono) proxying Concept2 OAuth2/API calls and persisting data locally.
- **Database:** Local SQLite file (`data/beatyield.db`, excluded via `.gitignore` so personal HR data and OAuth tokens are never committed).
- **Browser Target:** Desktop Chromium (Chrome or Edge on macOS/Windows) on `http://localhost` for Web Bluetooth, Web Audio, and Screen Wake Lock APIs.

---

## 3. Strength Module Specification

### 3.1 Fixed 2-Template Model (`Workout A` & `Workout B`)
- Strictly locked to **2 templates** (`Workout A` and `Workout B`) so `lbs / beat` trends stay apples-to-apples.
- **Schedule Model — Alternating Rotation:**
  - Each template defines `interval_seconds` (default `60`), `total_rounds` (default `20`), and an ordered list of **Rotation Slots** (`K` slots).
  - Round `r` (`0`-indexed, `0 .. total_rounds - 1`) maps to `slots[r % K]`.
  - The same movement may appear in multiple slots of a cycle (e.g., 4-slot cycle `[Swing, Pushups, Swing, Press]`), and `Rest` slots (`0 lbs`, `0 reps`) are supported.
- **Load Entry (`Total Load (lbs)`):**
  - Single explicit `weight_lbs` field per slot (e.g., enter total effective load moved per rep; unilateral `5L + 5R` movements enter `10` total reps × active load).
  - Profile/Settings includes an editable **User Bodyweight (`lbs`)** field and a 1-click **`Use 50% BW`** helper in the template editor for bodyweight-bearing movements like Pushups (`50% BW` effective load ensures hitting 10 pushups vs. 5 pushups properly increases `lbs / beat`).
- **Immutability:** Editing a template only affects future sessions. Completed sessions store an immutable relational snapshot of rounds, movements, loads, and reps.

### 3.2 Pre-Seeded Default Templates

| Template | Total Rounds | Interval | Repeating Cycle Slots | Default Reps | Default Load (`lbs`) |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Workout A** | `20` (5 cycles × 4) | `60s` | **1.** KB Swing<br>**2.** Pushups *(5–10 range)*<br>**3.** KB Swing<br>**4.** Overhead Press *(5–10 range)* | `10`<br>`8`<br>`10`<br>`8` | Editable KB load (default `53`)<br>`50% BW` (default `90` @ 180 lb BW)<br>Editable KB load (default `53`)<br>Editable press load (default `35`) |
| **Workout B** | `20` (10 cycles × 2) | `60s` | **1.** RFE Split Squat *(5L + 5R)*<br>**2.** 1-Arm Row *(5L + 5R)* | `10` *(5L+5R)*<br>`10` *(5L+5R)* | Editable (`50% BW + KB` or KB load, default `125`)<br>Editable single-KB load (default `53`) |

### 3.3 Live EMOM Runner & BLE Heart Rate Handling
- **Pre-Session:**
  - Pick `Workout A` or `Workout B`.
  - Click `Connect Polar HR` (Web Bluetooth service `0x180D`, characteristic `0x2A37`, parsing 8/16-bit BPM and uint16 `1/1024s` RR intervals) **or** toggle `Simulator Mode`.
  - Live BPM preview must confirm signal before `Start` unlocks.
- **Active HUD:**
  - Drift-free wall-clock countdown ring (`performance.now()`), `Round X / N`, active movement & target reps/load, plus **"Up Next"** slot preview.
  - Screen Wake Lock (`navigator.wakeLock`) active while running.
  - Web Audio API synthesized tones: short ticks at `3s`, `2s`, `1s` remaining, distinct higher-pitch cue on minute turnover (`:00`), and completion chime at session end.
  - Live BPM, running average HR, cumulative heartbeats, and rolling 60-second HR sparkline.
- **BLE Dropout Resilience:**
  - Listens to `gattserverdisconnected` and automatically retries GATT reconnection with exponential backoff in the background without stopping the workout timer.
  - Short signal dropouts (`< 60s`) linearly interpolate BPM between the last pre-dropout sample and first reconnected sample (or hold last known BPM while disconnected) so dropped packets never undercount beats or spike `lbs / beat`.
  - If cumulative dropout exceeds `60s`, a warning banner is shown on the Post-Session Summary.
- **Zero-Touch Round Auto-Credit & Live Adjustments:**
  - Every round auto-credits planned `reps × weight_lbs` by default (zero clicks required during a normal workout).
  - Quick HUD controls for the active/just-finished round:
    - `Skip Round` (`0 reps`)
    - `Reps -1 / +1` (ideal for `5–10` variable rep sets)
    - `Load -5 / +5 lbs` (carries the updated weight forward to remaining sets of that same movement in the active session).
- **Post-Session Summary & Simulator Isolation:**
  - Displays editable movement & per-round breakdown, total tonnage, wall-clock duration, average HR, total heartbeats, final `lbs / beat`, and optional notes.
  - **Simulator Mode sessions** default to **Discard**; if saved for UI testing, they are tagged `is_simulated = true` and hidden from real dashboard charts and KPI baselines unless a developer toggle is enabled.

---

## 4. Concept2 RowErg Sync Module

- **Onboarding & Auth:**
  - Local OAuth 2.0 Authorization Code flow (`log.concept2.com`, scope `results:read`, callback `http://localhost:<port>/api/concept2/callback`).
  - Access token (7-day) and refresh token (1-year) stored in SQLite and refreshed automatically on sync.
  - Initial sync performs a **full historical backfill** of all `rower` workouts; subsequent clicks on `Sync Concept2` perform incremental fetches (`updated_after`) deduplicated by Concept2 `result_id`.
  - **CSV Fallback:** Supports importing a Concept2 Logbook `.csv` export file via the Sync/Settings menu.
- **Workout Classification:**
  - **Steady State:** `JustRow`, `FixedTimeSplits`, `FixedDistanceSplits`, `FixedCalorie`, `FixedWattMinute`.
  - **Intervals:** `FixedTimeInterval`, `FixedDistanceInterval`, `FixedCalorieInterval`, `FixedWattMinuteInterval`, `VariableInterval`, `VariableIntervalUndefinedRest`.
- **Missing Heart Rate Handling:**
  - Workouts without `heart_rate.average` (`null` or `0`) are saved in SQLite with `missing_hr = true` (preventing redundant re-processing) and excluded from charts/KPIs.
  - Sync status displays last-synced timestamp plus a subtle `"X skipped (no HR)"` count.

---

## 5. Home Dashboard, Analytics & Session Drawer

- **Desktop Split Layout (`50% / 50%`):**
  - **Left Panel — Strength (`lbs / beat`):**
    - Filters: Template (`All`, `Workout A`, `Workout B`) and Date Range (`30D`, `90D`, `6M`, `All`).
    - In **`All`** view, `Workout A` and `Workout B` render as **two distinct color-coded series** so baseline movement differences don't produce an A/B sawtooth line.
    - `Partial` (`End Early`) sessions render with a distinct hollow/badged marker.
  - **Right Panel — Cardio (`m / beat`):**
    - Filters: Type (`All`, `Steady State`, `Intervals`), Duration Bucket (`All`, `< 20m`, `20–45m`, `45m+`), **`Zone 2 Only`** toggle (filters to Steady State sessions with `avg_hr <= max_zone2_hr` from Settings), and Date Range (`30D`, `90D`, `6M`, `All`).
- **KPI Summary Strip (per panel):**
  - **Strength KPI:** Latest completed session's `lbs / beat` + percentage/absolute delta against **that same template's trailing 30-day average** of full, non-simulated sessions (excluding `Partial` and `Simulated` sessions from the rolling baseline), alongside Tonnage, Avg HR, and Duration.
  - **Cardio KPI:** Latest session matching the **currently active Cardio filters** + delta against the trailing 30-day average within that same filter, alongside Meters, Avg HR, and Duration.
- **Interactive Tooltips & Session Detail Drawer:**
  - Hovering any point shows date, workout name, tonnage/meters, duration, avg HR, total beats, yield, and any `Partial` / dropout badge.
  - **Clicking any data point** opens a **Session Detail Drawer** showing full metrics, editable session notes, round-by-round breakdown + saved 1Hz HR curve (for Strength), and a `Delete Session` action (with confirmation).

---

## 6. SQLite Data Model Overview

- `settings`: Singleton config (`user_bodyweight_lbs`, `max_zone2_hr`, `concept2_client_id`, `concept2_client_secret`, OAuth tokens, `concept2_last_synced_at`, `show_simulated`).
- `workout_templates`: Strictly 2 rows (`id` in `'A'`, `'B'`), `name`, `interval_seconds`, `total_rounds`, `updated_at`.
- `workout_template_slots`: `template_id`, `slot_index`, `exercise_name`, `target_reps`, `rep_range_label`, `weight_lbs`, `is_rest`.
- `strength_sessions`: `id`, `template_id` (`'A'` | `'B'`), `template_name_snapshot`, `started_at`, `ended_at`, `wall_duration_seconds`, `planned_rounds`, `completed_rounds`, `total_tonnage_lbs`, `avg_hr`, `total_heartbeats`, `yield_lbs_per_beat`, `is_partial`, `is_simulated`, `ble_dropout_seconds`, `notes`.
- `strength_session_rounds`: `session_id`, `round_number`, `exercise_name`, `planned_reps`, `completed_reps`, `weight_lbs`, `tonnage_lbs`.
- `strength_hr_samples`: `session_id`, `elapsed_second`, `bpm`, `is_interpolated`, `rr_intervals_json` (raw `1/1024s` RR array when emitted by Polar strap).
- `cardio_sessions`: `id`, `concept2_result_id` (unique), `performed_at`, `workout_type`, `category` (`'steady_state'` | `'intervals'`), `work_distance_m`, `work_time_tenths`, `rest_time_tenths`, `avg_hr`, `max_hr`, `total_heartbeats`, `yield_m_per_beat`, `missing_hr`, `source` (`'api'` | `'csv'`), `notes`, `raw_json`.
