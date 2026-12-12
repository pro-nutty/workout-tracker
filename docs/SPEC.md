# Ergon — Finalized Product & Technical Specification

This specification merges the original **Ergon PRD** with all architectural, mathematical, and UX decisions across **Conditioning** (Strength & Concept2 Rowing) and **Mind & Breath** (Meditation & HRV Coherence Biofeedback).

---

## 1. Product Overview & North-Star Metrics

**Ergon** is a local-first desktop web application that tracks physical conditioning efficiency and autonomic nervous system regulation from a single workstation:

- **Conditioning** normalizes mechanical output against cardiac cost (**work performed per heartbeat**).
- **Mind & Breath** tracks parasympathetic tone and heart-breath rhythm synchronization using Polar beat-to-beat **RR intervals**.

### 1.1 Strength Efficiency (`lbs / beat`)

```math
\text{Strength Yield} = \frac{\text{Completed Tonnage (lbs)}}{\text{Total Wall-Clock Heartbeats}}
```

```math
\text{Total Beats} = \sum_{t=1}^{T} \frac{\text{BPM}_t}{60}
```

- **Completed Tonnage (`lbs`):** Sum of $\text{load}_{\text{lbs}} \times \text{completed reps}$ across all rounds in the session.
- **Total Wall-Clock Heartbeats:** Integrated from 1Hz live BLE Heart Rate from `Start` to session completion (`End` or `End Early`) across all $T$ elapsed wall-clock seconds.
- **Pause Rule:** Pressing `Pause` freezes the EMOM interval timer, **not** heartbeat accumulation. Wall-clock cardiac cost continues counting while paused so mid-session rest cannot artificially inflate `lbs / beat`.
- **Early Termination Rule:** Pressing `End Early` saves completed tonnage and heartbeats accumulated up to termination, and marks the session **`Partial`**.

### 1.2 Cardio Efficiency (`m / beat`)

```math
\text{Cardio Yield} = \frac{\text{Work Distance (m)}}{\text{Avg Work HR (bpm)} \times \left(\frac{\text{Work Time (s)}}{60}\right)}
```

- Computed directly from Concept2 Logbook summary work metrics (`distance`, `time`, and `heart_rate.average`) for both continuous and interval rows.

### 1.3 Mind & Breath (`Coherence 0–100` & `RMSSD ms`)

- **Cardiac Coherence (`0–100` & `% Time in High Coherence`):** emWave2 / HeartMath-style spectral power concentration around the respiratory sinus arrhythmia (`~0.1 Hz`) sine wave over rolling `64-second` RR-interval windows:

  ```math
  \text{Coherence Ratio} = \frac{\text{Peak Power}}{\max(\epsilon,\ \text{Total Power} - \text{Peak Power})}
  ```

  ```math
  \text{Coherence Score} = \text{round}\left(100 \times \frac{\text{Coherence Ratio}}{\text{Coherence Ratio} + 1.5}\right)
  ```

- **RMSSD (`ms`):** Root Mean Square of Successive RR-Interval Differences (gold-standard parasympathetic vagal tone metric across clean adjacent RR pairs):

  ```math
  \text{RMSSD} = \sqrt{\frac{1}{N} \sum_{i=1}^{N} (RR_{i+1} - RR_i)^2}
  ```

---

## 2. System Architecture & Tech Stack

```mermaid
flowchart LR
  Polar["Polar H9/H10 Strap"] -- "Web Bluetooth GATT (0x180D / 0x2A37 BPM + RR)" --> SPA["Vite + React + TS Client (localhost)"]
  SPA -- "REST /api/*" --> API["Local Node API (Hono)"]
  API -- "SQLite (ERGON_DB_PATH)" --> DB[("ergon.db (Local SQLite)")]
  API -- "OAuth 2.0 (results:read)" --> C2["Concept2 Logbook API"]
```

- **Frontend:** Vite + React + TypeScript + Tailwind CSS + Recharts.
- **Visual Theme:** High-contrast dark athletic HUD (**Editorial Athletic** header, ambient emerald/cyan/violet accents) optimized for across-the-room readability during EMOM lifts and calm dimmed viewing during sits.
- **Backend:** Lightweight local Node.js server (Hono) proxying Concept2 OAuth2/API calls and persisting data locally.
- **Database:** Local SQLite database configurable via `ERGON_DB_PATH` (defaults to `data/ergon.db` in dev, `~/Library/Application Support/Ergon/ergon.db` in the macOS LaunchAgent production service). Personal HR streams and OAuth tokens stay strictly on disk and are excluded via `.gitignore`.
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
  - Quick HUD controls for the active/previous round:
    - `Skip Round` (`0 reps`)
    - `Reps -1 / +1` (ideal for `5–10` variable rep sets)
    - `Load -5 / +5 lbs` (carries the updated weight forward to remaining sets of that same movement in the active session).
- **Post-Session Summary & Simulator Isolation:**
  - Displays editable movement & per-round breakdown, total tonnage, wall-clock duration, average HR, total heartbeats, final `lbs / beat`, and optional notes.
  - **Simulator Mode sessions** default to **Discard**; if saved for UI testing, they are tagged `is_simulated = true` and hidden from real dashboard charts and KPI baselines unless the developer toggle is enabled.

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

## 5. Mind & Breath Module Specification (Meditation & HRV Coherence)

### 5.1 HRV Signal Processing & Scoring (`src/shared/hrv.ts`)
- **RR-Interval Artifact Rejection:**
  - Rejects non-physiological intervals outside `300 ms – 2000 ms` (`30–200 BPM`).
  - Rolling 5-beat median filter flags posture/ectopic artifacts deviating `> 20%` from the local median; artifacts are excluded from RMSSD successive-difference pairs and linearly bridged for spectral resampling.
- **Spectral Cardiac Coherence (emWave2 / HeartMath Algorithm):**
  - Sliding **`64-second`** window of cleaned RR intervals converted to instantaneous HR ($60000 / RR_i$), linearly resampled onto a uniform `4 Hz` grid (`256` samples), mean-detrended, and Hanning-windowed before a pure TypeScript radix-2 FFT ($\Delta f = 0.015625\text{ Hz}$).
  - Finds peak power in `[f_peak - 0.015 Hz, f_peak + 0.015 Hz]` across the respiratory band `0.04 Hz – 0.26 Hz` (`2.4–15.6 breaths/min`), divided by remaining total power across `0.0033 Hz – 0.40 Hz`.
  - Maps `Coherence Ratio` via a fixed, immutable `0–100` formula so long-term trend charts stay apples-to-apples regardless of Challenge Level.
  - **Minimum Valid Window:** Requires at least **`60 seconds`** of RR data to score spectral coherence (showing a calm `"Calibrating HRV window..."` warmup during the first minute).
- **emWave2 Challenge Levels (Live Biofeedback Zone & `% High Coherence` Thresholds):**
  - **Standard:** Medium ≥ 35, High (Green) ≥ 55
  - **High:** Medium ≥ 45, High (Green) ≥ 68
  - **Master:** Medium ≥ 55, High (Green) ≥ 78
- **Supporting Session KPIs:**
  - **HR Drop (`bpm`):** Mean HR of the first 2 minutes minus mean HR of the final 2 minutes (splits first half vs. second half for `1–4 min` sessions); positive values indicate downward cardiac settling.
  - **RSA Swing (`bpm`):** Mean peak-to-trough instantaneous HR excursion across `15-second` windows.

### 5.2 Unified Mind & Breath Session Runner
- **Pre-Session Setup:**
  - **Mode Selector:** **`Breath Biofeedback`** or **`Open Meditation`**.
  - **Timer Selector:** Countdown presets (**`5`**, **`10`**, **`15`**, **`20`**, **`30 min`** + custom minutes) **or** **`Open Stopwatch`** (count up until Finish).
  - **Breath Biofeedback Options** *(saved as defaults in SQLite)*:
    - **Protocols:** `Resonance Equal` (default `5.5s in / 5.5s out`, adjustable `4.5–7.0 breaths/min` in `0.5` steps), `Extended Exhale` (`4s in / 6s out`), `Box Breathing` (`4-4-4-4`), and `Free / No Pacer`.
    - **Challenge Level:** `Standard` | `High` | `Master`.
    - **Independent Web Audio Toggles:**
      - `Breath Pace Cues` — Soft rising/falling breath-turn tones for eyes-closed pacing.
      - `Coherence Chimes` — Warm emWave2-style chime upon entering High (Green) coherence plus a gentle sustain chime every `20s` held in Green.
  - **Telemetry Connection:** Reuses Polar BLE (`0x180D` / `0x2A37`, confirming live BPM & RR intervals) or toggles **`Simulator Mode`** (generates realistic RSA sine-wave RR intervals matching the chosen breath cadence; defaults to **Discard** on summary so real baselines stay clean).
- **Active Session Views:**
  - **Breath Biofeedback HUD:** Smooth expanding/contracting **Breath Pacer Orb** ringed by an **emWave2 Coherence Halo** transitioning **Amber (Low) → Sky Blue (Medium) → Emerald (High)**, live **60-Second Beat-to-Beat HRV Tachogram**, live **Coherence Score (`0–100`)**, **Low/Med/High % bar**, **BPM**, and **RMSSD (`ms`)**. Screen Wake Lock active while running.
  - **Open Meditation View (Distraction-Free Default):** Calm, dimmed eyes-closed surface showing only a subtle ambient glow, quiet timer, and `Pause` / `Finish` controls while silently recording Polar RR intervals, Coherence, and RMSSD, with a 1-click **`Show Live Stats`** toggle. Soft singing-bowl chime at Start and Finish.
- **Post-Session Summary & Save:**
  - Displays Coherence Score, `% High Coherence`, RMSSD, Avg HR, HR Drop, RSA Swing, Low/Med/High distribution bar, optional notes, and `Save Session` (or `Discard Simulated Test` default in Simulator Mode).

---

## 6. Home Dashboard, Navigation & Session Detail Drawer

- **Top-Bar Navigation (Editorial Athletic Header):**
  - 2-tab view switcher between **`Conditioning`** and **`Mind & Breath`**.
  - Contextual primary CTA (`Start Strength` on Conditioning; `Start Breath / Sit` on Mind & Breath), alongside `Sync Concept2`, `Workouts`, and Settings.
- **`Conditioning` View (`50% / 50%` Desktop Split):**
  - **Left Panel — Strength (`lbs / beat`):** Template filters (`All`, `Workout A`, `Workout B`), Date Range (`30D`, `90D`, `6M`, `All`), 2-row KPI strip (latest yield + delta vs. same-template trailing 30-day average of full, non-simulated sessions; Tonnage, Avg HR, Duration), dual-series (`A` emerald, `B` sky) compact `215px` chart with distinct hollow markers for `Partial` sessions, and **Past 3 Workouts** dotted-leader list (`<short desc> .... <days ago>`).
  - **Right Panel — Cardio (`m / beat`):** Type (`All`, `Steady State`, `Intervals`), Duration Bucket (`All`, `< 20m`, `20–45m`, `45m+`), `Zone 2 Only` toggle (`avg_hr <= max_zone2_hr`), Date Range (`30D`, `90D`, `6M`, `All`), 2-row KPI strip (active-filter trailing 30-day delta; Distance, Avg HR, Duration), compact `215px` chart, and **Past 3 Workouts** dotted-leader list.
- **`Mind & Breath` View (`50% / 50%` Desktop Split):**
  - **Left Panel — Breath Biofeedback** *(Emerald/Teal accent)*: Metric toggle (`Coherence` | `RMSSD`), Date Range (`30D`, `90D`, `6M`, `All`), 2-row KPI strip (latest metric + same-mode trailing 30-day delta; `% High Coherence`, secondary metric, Avg HR / RSA Swing), compact `215px` trend chart, and **Past 3 Sessions** dotted-leader list.
  - **Right Panel — Meditation** *(Violet/Indigo accent)*: Metric toggle (`Coherence` | `RMSSD`), Date Range (`30D`, `90D`, `6M`, `All`), 2-row KPI strip (latest metric + same-mode trailing 30-day delta; `% High Coherence`, secondary metric, HR Drop), compact `215px` trend chart, and **Past 3 Sessions** dotted-leader list.
- **Interactive Tooltips & Session Detail Drawer:**
  - Clicking any chart dot or **Past 3** row opens the slide-in **Session Detail Drawer** showing full metrics, editable session notes, `Delete Session` (with confirmation), and domain-specific traces (Strength: 1Hz HR curve + movement volume summary; Mind & Breath: Low/Med/High coherence bar + instantaneous HRV Tachogram & Coherence timeline).

---

## 7. SQLite Data Model Overview

- `settings`: Singleton config (`user_bodyweight_lbs`, `max_zone2_hr`, `concept2_client_id`, `concept2_client_secret`, OAuth tokens, `concept2_last_synced_at`, `show_simulated`, `default_breath_protocol`, `default_breath_bpm`, `default_challenge_level`, `default_mind_duration_min`, `breath_audio_enabled`, `coherence_chimes_enabled`).
- `workout_templates`: Strictly 2 rows (`id` in `'A'`, `'B'`), `name`, `interval_seconds`, `total_rounds`, `updated_at`.
- `workout_template_slots`: `template_id`, `slot_index`, `exercise_name`, `target_reps`, `rep_range_label`, `weight_lbs`, `is_rest`.
- `strength_sessions`: `id`, `template_id` (`'A'` | `'B'`), `template_name_snapshot`, `started_at`, `ended_at`, `wall_duration_seconds`, `planned_rounds`, `completed_rounds`, `total_tonnage_lbs`, `avg_hr`, `total_heartbeats`, `yield_lbs_per_beat`, `is_partial`, `is_simulated`, `ble_dropout_seconds`, `notes`.
- `strength_session_rounds`: `session_id`, `round_number`, `exercise_name`, `planned_reps`, `completed_reps`, `weight_lbs`, `tonnage_lbs`, `is_rest`.
- `strength_hr_samples`: `session_id`, `elapsed_second`, `bpm`, `is_interpolated`, `rr_intervals_json` (raw `1/1024s` RR array when emitted by Polar strap).
- `cardio_sessions`: `id`, `concept2_result_id` (unique), `performed_at`, `workout_type`, `category` (`'steady_state'` | `'intervals'`), `work_distance_m`, `work_time_tenths`, `rest_time_tenths`, `avg_hr`, `max_hr`, `total_heartbeats`, `yield_m_per_beat`, `missing_hr`, `source` (`'api'` | `'csv'`), `notes`, `raw_json`.
- `mind_sessions`: `id`, `mode` (`'breath'` | `'meditation'`), `protocol`, `target_breath_bpm`, `challenge_level` (`'standard'` | `'high'` | `'master'`), `timer_type` (`'countdown'` | `'stopwatch'`), `planned_duration_seconds`, `actual_duration_seconds`, `started_at`, `ended_at`, `coherence_score`, `peak_coherence`, `pct_low`, `pct_medium`, `pct_high`, `rmssd_ms`, `avg_hr`, `hr_drop_bpm`, `rsa_swing_bpm`, `artifact_count`, `is_partial`, `is_simulated`, `notes`.
- `mind_timeline_points`: `session_id`, `elapsed_second`, `instant_hr`, `coherence_score`, `coherence_zone` (`'warmup'` | `'low'` | `'medium'` | `'high'`), `rmssd_window_ms`.
- `mind_rr_intervals`: `session_id`, `beat_index`, `elapsed_ms`, `rr_ms`, `is_artifact`.
