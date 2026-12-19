# XEntry — Campus Event Pass & Offline-First Check-In Desk

**XEntry** is an offline-first, cryptographically verified event pass issuance and gate check-in system built for high-traffic college fests and technical workshops.

It lets organizers issue **Ed25519-signed QR passes** (with 8-character human-readable fallback codes), enforce strict workshop seat capacities, and scan students into auditoriums **even when hall Wi-Fi drops completely** — automatically syncing queued check-ins and resolving multi-gate conflicts once connectivity returns.

---

## Table of Contents

1. [What Problem Does XEntry Solve?](#what-problem-does-xentry-solve)
2. [System Architecture](#system-architecture)
3. [How Everything Works Under the Hood](#how-everything-works-under-the-hood)
   - [1. Cryptographic Pass Format (Ed25519)](#1-cryptographic-pass-format-ed25519)
   - [2. Capacity-Safe Pass Issuance](#2-capacity-safe-pass-issuance)
   - [3. The 3-Step Gate Check-In Pipeline](#3-the-3-step-gate-check-in-pipeline)
   - [4. Offline Roster Caching, ETag & Multi-Tab Sync](#4-offline-roster-caching-etag--multi-tab-sync)
   - [5. Offline Queue Sync & Conflict Resolution](#5-offline-queue-sync--conflict-resolution)
4. [Application Pages & Features](#application-pages--features)
5. [Tech Stack](#tech-stack)
6. [Project Structure](#project-structure)
7. [Database Schema](#database-schema)
8. [API Reference](#api-reference)
9. [Local Setup & Quick Start](#local-setup--quick-start)
10. [Demo & Testing Scenarios](#demo--testing-scenarios)
11. [Deployment (Vercel)](#deployment-vercel)

---

## What Problem Does XEntry Solve?

| Real-World Event Failure | How XEntry Handles It |
| --- | --- |
| **Hall Wi-Fi drops during peak check-in** | Full Progressive Web App (PWA) backed by **IndexedDB**. Passes are verified cryptographically offline using a cached Ed25519 public key, marked used locally, and queued for automatic background sync. |
| **Forged or tampered QR codes** | Every QR payload is signed on the server with an **Ed25519 private key** (`tweetnacl`). Gates verify the detached signature locally in milliseconds — tampered tokens are rejected immediately without a network call. |
| **Screenshot sharing / double entry** | Online check-ins use an **atomic conditional SQL update** (`WHERE id = ? AND usedAt IS NULL`), preventing simultaneous gates from admitting the same pass twice. Offline scans mark the pass used locally and resolve cross-gate conflicts chronologically on sync. |
| **Overselling workshop seats** | Pass issuance locks the target `Workshop` row (`SELECT ... FOR UPDATE`) inside a PostgreSQL transaction before checking `issuedCount >= capacity`. |
| **Cracked screens, dim lighting, or camera issues** | Every pass also has a unique 8-character fallback code (`XXXX-XXXX`, excluding ambiguous characters `0/O/1/I`), plus support for **QR image upload** and **raw token paste**. |
| **Database overload from many gate devices** | `GET /api/roster` uses an in-memory snapshot cache (30s TTL, 5s dirty cooldown), single-flight query coalescing, weak SHA-256 `ETag` / `304 Not Modified`, and cross-tab locking on the client. |

---

## System Architecture

```mermaid
flowchart LR
    subgraph Client["Frontend PWA (React 19 + Vite + Workbox)"]
        UI["Pages: /gate · /issue · /dashboard"]
        CryptoC["Offline Verifier\n(TweetNaCl Ed25519)"]
        Sync["Background Sync Engine\n(60s Poll + BroadcastChannel)"]
        IDB[("IndexedDB\nxentry_offline_db\n(meta, passes, pendingQueue, syncHistory)")]
        UI --> CryptoC
        UI --> IDB
        Sync --> IDB
    end

    subgraph Server["Backend API (Node.js + Express 5 + Prisma)"]
        API["REST Routes (/api/*)\nZod Validation"]
        CryptoS["Ed25519 Signer & Verifier\n(SIGNING_PRIVATE_KEY)"]
        Cache["In-Memory Roster Cache\n(30s TTL · Single-Flight · ETag)"]
        API --> CryptoS
        API --> Cache
    end

    DB[("PostgreSQL (Neon)\nWorkshop · Student · Pass · CheckInLog")]

    UI -- "HTTPS / Axios\n(3.5s check-in timeout)" --> API
    Sync -- "GET /api/roster (If-None-Match)\nPOST /api/sync" --> API
    API --> DB
    Cache --> DB
```

---

## How Everything Works Under the Hood

### 1. Cryptographic Pass Format (Ed25519)

When a pass is issued, the backend constructs a compact JSON payload and signs its UTF-8 bytes using **Ed25519** (`nacl.sign.detached`):

```text
Token = base64url(JSON_PAYLOAD) + "." + base64url(ED25519_SIGNATURE)
```

Where `JSON_PAYLOAD` is:

```json
{
  "v": 1,
  "p": "pass_a1b2c3d4e5f60718",
  "s": "student_cuid",
  "w": "workshop_cuid"
}
```

- **Private Key (`SIGNING_PRIVATE_KEY`)**: Stored only in `backend/.env` (64-byte secret key or 32-byte seed, Base64-encoded). Never leaves the server.
- **Public Key**: Automatically derived from the private key and served in `GET /api/roster`, where every gate caches it in IndexedDB for offline verification.
- **Fallback Short Code**: 8 random characters drawn from `23456789ABCDEFGHJKLMNPQRSTUVWXYZ` (32 unambiguous characters), stored uppercase without hyphens and displayed as `XXXX-XXXX` (e.g., `7K3M-9P2Q`).

---

### 2. Capacity-Safe Pass Issuance

`POST /api/passes` runs inside a PostgreSQL transaction (`prisma.$transaction`):

1. **Row-Level Lock**: Executes `SELECT id, name, room, capacity FROM "Workshop" WHERE id = $1 FOR UPDATE` so concurrent registrations for the last seat are serialized.
2. **Idempotency Check**: If the student (matched by normalized uppercase `rollNo`) already has a pass for that workshop (`@@unique([studentId, workshopId])`), it returns `200 OK` with `alreadyIssued: true` and the existing signed pass — without consuming another seat.
3. **Capacity Check**: Counts existing passes for the workshop; if `issuedCount >= capacity`, returns `409 Conflict` with `code: "WORKSHOP_FULL"`.
4. **Upsert & Sign**: Upserts the `Student`, allocates a unique 8-character short code, signs the Ed25519 token, inserts the `Pass`, marks the backend roster cache dirty, and returns `201 Created`.

---

### 3. The 3-Step Gate Check-In Pipeline

Every scan or manual entry on `/gate` passes through a deterministic 3-step pipeline:

```mermaid
flowchart TD
    Start["QR Scan / Image Upload / Manual Code"] --> S1

    subgraph S1["Step 1: Instant Local Validation (0 network calls)"]
        V1{"QR Token or\nShort Code?"}
        V1 -- "QR Token" --> Sig["Verify Ed25519 Signature\nwith cached Public Key"]
        Sig -- "Invalid" --> RejForged["REJECT: INVALID / FORGED"]
        Sig -- "Valid" --> WCheck["Check payload.workshopId\nvs Gate Workshop"]
        V1 -- "Short Code" --> LookupCode["Lookup in IndexedDB\nby_code index"]
        WCheck -- "Mismatch" --> RejWrong["REJECT: WRONG_WORKSHOP"]
        WCheck -- "Match" --> LookupId["Lookup in IndexedDB\nby passId"]
        LookupId --> UsedLocal{"Already marked\nusedAt locally?"}
        LookupCode --> UsedLocal
        UsedLocal -- "Yes" --> RejDup["REJECT: ALREADY_USED\n(Log/queue duplicate attempt)"]
    end

    UsedLocal -- "No (or not yet cached)" --> Online{"Gate Online?"}

    subgraph S2["Step 2: Online Atomic Check-In"]
        Online -- "Yes" --> PostCheckIn["POST /api/checkin (3.5s timeout)\nAtomic UPDATE WHERE usedAt IS NULL"]
        PostCheckIn -- "200 Verdict" --> SaveOnline["Upsert pass into IndexedDB\nShow Modal + Audio Tone"]
        PostCheckIn -- "Network / Timeout / 5xx" --> OfflineFallback
    end

    subgraph S3["Step 3: Offline Fallback"]
        Online -- "No" --> OfflineFallback["Check Local Pass or\nVerified Newly-Issued QR"]
        OfflineFallback -- "Found or Valid QR" --> MarkLocal["Mark usedAt in IndexedDB\nEnqueue in pendingQueue (UUID)\nShow OFFLINE ACCEPTED Modal"]
        OfflineFallback -- "Unknown Short Code" --> RejNotFound["REJECT: NOT IN CACHED ROSTER"]
    end
```

**Notable details:**
- **Newly-issued QR passes work offline too**: Even if a pass was issued *after* the gate's last roster refresh, its Ed25519 signature proves authenticity and contains `passId`, `studentId`, and `workshopId`. The gate creates a local record, admits the student, and queues the check-in for sync.
- **Duplicate attempts are always audited**: Even when blocked locally in Step 1, the gate sends (or queues) the blocked duplicate event so the Dashboard's **Duplicate Attempts Blocked** metric stays accurate.
- **Audio & Modal Feedback**: Plays a rising sine chime on valid entry and a low sawtooth buzz on rejection; pauses the camera while the result modal is open (dismissible via button, `Enter`, or `Esc`).

---

### 4. Offline Roster Caching, ETag & Multi-Tab Sync

To keep offline caches warm without overwhelming the database:

- **App-Wide Background Sync (`App.jsx` & `offlineSync.js`)**:
  - Runs every **60 seconds** regardless of which page you're on, whenever online and the browser tab is visible.
  - First flushes any queued offline check-ins (`POST /api/sync`), then refreshes the roster (`GET /api/roster`).
  - Pauses timers when the tab is hidden (`visibilitychange`) and immediately catches up if stale (> 1 min) when the tab regains focus.
  - Uses **exponential backoff** (up to 5 minutes) + up to 4 seconds of random jitter on errors to avoid thundering herds.
- **Cross-Tab Coordination**:
  - Uses `BroadcastChannel("xentry_offline_sync")` (with `localStorage` event fallback) and a 15-second cross-tab lock so multiple open tabs on the same device share a single poll and update their UIs together.
- **Backend Roster Cache (`backend/src/routes/api.js`)**:
  - Caches `{ publicKey, generatedAt, workshops, passes }` in memory for **30 seconds** (`ROSTER_CACHE_TTL_MS`), with a **5-second** minimum requery cooldown (`MIN_ROSTER_REQUERY_MS`) during bursts of check-ins.
  - Concurrent cold/stale requests share a single in-flight database promise (`rosterInFlight`).
  - Computes a deterministic weak SHA-256 `ETag` (excluding `generatedAt`). Clients send `If-None-Match` and receive **`304 Not Modified`** (0 bytes, no IndexedDB rewrite) when nothing has changed.
- **IndexedDB Merge & Pruning Rule (`frontend/src/lib/db.js`)**:
  - When merging a server roster into IndexedDB, local `usedAt` state is preserved while an offline check-in is still `pendingSync: true` (so unsynced scans are never lost). Otherwise, the server snapshot is treated as authoritative, and any passes deleted on the server are automatically pruned from IndexedDB.

---

### 5. Offline Queue Sync & Conflict Resolution

When connectivity returns (or the user clicks **Sync Queue**), `POST /api/sync` processes queued events:

1. **Chronological Ordering**: Events are sorted by `scannedAt` ascending (earliest scan wins).
2. **Idempotency**: Each offline scan has a UUID `clientEventId` (unique column on `CheckInLog`). If a retry sends the same event twice, the server returns the previously stored verdict without double-processing.
3. **Atomic Redemption**: Runs `prisma.pass.updateMany({ where: { id: pass.id, usedAt: null }, data: { usedAt: scanTime, usedByGate } })`.
   - `count === 1` → Marked `ACCEPTED` (`source: "OFFLINE_SYNC"`).
   - `count === 0` → Another gate already admitted this pass! Logged as `ALREADY_USED` conflict with details of which gate and timestamp won, and returned to the gate's **Recent Sync Results** list.

---

## Application Pages & Features

### Top Navigation Bar (`App.jsx`)
- **Navigation**: Switch between `Gate Scanner` (shows a live badge count of pending offline check-ins), `Issue Passes`, and `Dashboard`.
- **Network Pill**: Displays real-time browser connectivity (`Online` or `Offline`).

### 1. Gate Scanner (`/gate`)
- **Gate Config Bar**: Select the active workshop for this door, set a custom Gate ID (e.g., `Gate-A`, `Gate-B`, persisted in `localStorage`), view Ed25519 public key status and last auto-refresh time, manually **Refresh Roster**, or **Sync Queue**.
- **QR Scanner (`QrScanner.jsx`)**:
  - Uses hardware-accelerated native `BarcodeDetector` when supported, backed by **ZXing-C++ WebAssembly (`zxing-wasm`)** precached in the PWA for 100% offline decoding.
  - Scans anywhere in the camera frame at any angle (with rotation, perspective, inverted-screen, denoise, center-crop, and mirrored-webcam handling) and draws a live green corner-highlight overlay on detection.
  - Supports continuous autofocus, tap-to-refocus, multi-camera switching (prefers rear camera on phones), flashlight (torch) toggle and zoom slider when supported by hardware, 1.5-second duplicate-frame debounce, and **Scan Image** upload for screenshots.
- **Manual Fallback**: Enter an 8-character short code (`XXXX-XXXX`) or paste a full signed QR token.
- **Verdict Panel & Pop-Up Modal**: Color-coded verdicts (`ALLOWED`, `ALREADY_USED`, `WRONG_WORKSHOP`, `INVALID`) showing student details, online/offline status, and conflict info.
- **Offline Queue & Sync History**: Live list of IndexedDB-queued scans awaiting sync and the latest 20 synced outcomes.

### 2. Issue Passes (`/issue`)
- **Issue Form**: Workshop selector is placed at the top (shows `issued/capacity` and `— FULL` when full). When a full workshop is selected, a **Workshop Seats Full** alert appears and the student inputs & submit button are disabled. Otherwise, enter Student Full Name, Roll Number, Department, and Email to issue a signed pass.
- **Pass Card (`PassCard.jsx`)**: Displays a high-contrast SVG QR code (`qrcode.react`, `240px`, error correction level `M`), formatted short code, student/workshop details, **Copy Short Code**, **Copy QR Token**, and **Print Pass** (`window.print()` with `.no-print` styling).
- **Issued Passes Directory**: Filter by workshop (with `(Full)` / `Seats Full` indicators) or search by student name, roll number, or short code; click any row to inspect or reprint its QR pass.

### 3. Dashboard (`/dashboard`)
- **Selected Workshop KPIs**: Total Passes Issued (vs capacity), Total Checked In, Remaining Pending, and Duplicate Attempts Blocked.
- **Workshop Breakdown Cards**: Clickable cards for every workshop with attendance progress bars, `Full` badges, and per-workshop metrics.
- **Audit Log**: Latest 60 check-in and sync events for the selected workshop, showing timestamp, gate ID, student/pass code, source (`ONLINE` vs `OFFLINE_SYNC`), verdict badge, and details.

---

## Tech Stack

| Layer | Technologies |
| --- | --- |
| **Frontend** | React 19, Vite 7, React Router 7, Axios |
| **PWA & Offline Storage** | `vite-plugin-pwa` (Workbox, precaching JS/CSS/HTML/WASM), IndexedDB (`idb`), `BroadcastChannel` |
| **QR Generation & Scanning** | `qrcode.react` (SVG QR, level M), `zxing-wasm` (ZXing-C++ WebAssembly) + native `BarcodeDetector` |
| **Cryptography** | `tweetnacl` + `tweetnacl-util` (Ed25519 detached signatures) |
| **Backend** | Node.js (ES Modules), Express 5, Zod 4, CORS, dotenv |
| **Database & ORM** | PostgreSQL (Neon), Prisma 6 |
| **Hosting** | Vercel (SPA rewrites for frontend, `@vercel/node` serverless for backend) |

---

## Project Structure

```text
XEntry/
├── backend/
│   ├── prisma/
│   │   ├── schema.prisma          # PostgreSQL models: Workshop, Student, Pass, CheckInLog
│   │   └── seed.js                # Seeds 4 sample workshops & 16 signed student passes
│   ├── src/
│   │   ├── lib/
│   │   │   ├── crypto.js          # Ed25519 key loading, token sign/verify, short code utils
│   │   │   └── prisma.js          # Singleton PrismaClient instance
│   │   ├── routes/
│   │   │   └── api.js             # All REST endpoints + in-memory ETag roster cache
│   │   ├── scripts/
│   │   │   └── keygen.js          # CLI utility to generate a new Ed25519 keypair
│   │   └── server.js              # Express app setup, CORS, /api/health, Vercel export
│   ├── .env.example               # Template for backend environment variables
│   ├── package.json
│   └── vercel.json                # Vercel serverless routing config
│
└── frontend/
    ├── public/
    │   └── icon.svg               # PWA app icon
    ├── src/
    │   ├── components/
    │   │   ├── PassCard.jsx       # Printable QR pass card with copy actions
    │   │   └── QrScanner.jsx      # Dual-engine (BarcodeDetector + zxing-wasm) QR scanner
    │   ├── lib/
    │   │   ├── crypto.js          # Offline Ed25519 verification & short code formatting
    │   │   ├── db.js              # IndexedDB wrapper (roster sync/pruning, queue, history)
    │   │   └── offlineSync.js     # 60s background sync, ETag handling, cross-tab lock/broadcast
    │   ├── pages/
    │   │   ├── GatePage.jsx       # Gate check-in desk (3-step online/offline pipeline)
    │   │   ├── IssuePage.jsx      # Pass issuance desk & searchable pass directory
    │   │   └── DashboardPage.jsx  # Real-time attendance KPIs & audit log
    │   ├── api.js                 # Axios client for all backend endpoints
    │   ├── App.jsx                # Router, topbar, network status pill, background sync loop
    │   ├── index.css              # Styling & print rules
    │   └── main.jsx               # React entry point & PWA service worker registration
    ├── index.html
    ├── package.json
    ├── vercel.json                # Vercel SPA rewrite rules
    └── vite.config.js             # Vite + VitePWA manifest & Workbox config
```

---

## Database Schema

Defined in [`backend/prisma/schema.prisma`](backend/prisma/schema.prisma):

- **`Workshop`**: `id`, `slug` (unique), `name`, `room`, `startsAt`, `capacity` (default `150`), `createdAt`.
- **`Student`**: `id`, `rollNo` (unique, normalized uppercase), `name`, `email`, `department` (optional), `createdAt`.
- **`Pass`**: `id` (`pass_<16 hex>`), `code` (unique 8-char fallback code), `studentId`, `workshopId`, `token` (signed Ed25519 QR string), `issuedAt`, `usedAt` (nullable — `null` means unused), `usedByGate` (nullable).
  - Enforces `@@unique([studentId, workshopId])` so a student gets at most one pass per workshop.
- **`CheckInLog`**: `id`, `clientEventId` (unique, nullable — guarantees idempotent offline sync), `passId`, `passCode`, `studentName`, `workshopId`, `gateId`, `verdict` (`ACCEPTED` | `ALREADY_USED` | `WRONG_WORKSHOP` | `INVALID`), `source` (`ONLINE` | `OFFLINE_SYNC`), `scannedAt`, `processedAt`, `details`.

---

## API Reference

Base URL: `http://localhost:8080` (local) or your deployed backend URL.

| Method | Endpoint | Description |
| --- | --- | --- |
| `GET` | `/` | Basic liveness message. |
| `GET` | `/api/health` | Runs `SELECT 1` against PostgreSQL; returns `200` if healthy or `503` if unreachable. |
| `GET` | `/api/workshops` | Lists all workshops with live `issuedCount`, `checkedInCount`, `remainingCount`, `duplicateBlockedCount`, `seatsRemaining`, and `isFull`. |
| `GET` | `/api/roster` | Returns `{ publicKey, generatedAt, workshops, passes }` for offline gate caching. Supports `If-None-Match` (`304 Not Modified`), `ETag`, `X-Roster-Cache` (`HIT`/`MISS`), and `?force=1`. |
| `POST` | `/api/passes` | Issues a signed QR pass (`{ name, rollNo, email, department?, workshopId }`). Returns `201` (new), `200` (`alreadyIssued: true`), or `409` (`WORKSHOP_FULL`). |
| `GET` | `/api/passes` | Lists up to 200 passes. Supports query params `workshopId`, `status` (`used` \| `unused`), and `search` (matches name, roll number, or short code). |
| `GET` | `/api/passes/:id` | Fetches a single serialized pass by ID. |
| `POST` | `/api/checkin` | Atomic online check-in. Accepts `{ token \| code \| passId, gateId, workshopId, scannedAt?, clientEventId? }`. Returns `{ verdict, message, pass?, usedAt?, usedByGate? }`. |
| `POST` | `/api/sync` | Batch syncs up to 1,000 offline events (`{ gateId, events: [{ clientEventId, passId, workshopId?, gateId?, scannedAt }] }`) in `scannedAt` order with idempotency and conflict detection. |
| `GET` | `/api/logs` | Returns recent `CheckInLog` entries (`?limit=50&workshopId=...`, max limit `200`). |

---

## Local Setup & Quick Start

### Prerequisites
- **Node.js** 18+ and **npm**
- A **PostgreSQL** database (e.g., [Neon](https://neon.tech/) or local Postgres)

### 1. Backend Setup

```bash
cd backend
npm install
```

Generate an Ed25519 signing keypair:

```bash
npm run keygen
```

Create `backend/.env` based on [`backend/.env.example`](backend/.env.example):

```env
PORT=8080
CLIENT_ORIGIN=http://localhost:5173

DATABASE_URL="postgresql://user:password@host/dbname?sslmode=require"
DIRECT_URL="postgresql://user:password@host/dbname?sslmode=require"

# Paste the SIGNING_PRIVATE_KEY printed by `npm run keygen`
SIGNING_PRIVATE_KEY="your_base64_ed25519_secret_key"
```

Push the Prisma schema to your database and seed the 4 sample workshops + 16 sample passes:

```bash
npm run db:push
npm run seed
```

Start the backend development server:

```bash
npm run dev
```

The API will be live at `http://localhost:8080` (check `http://localhost:8080/api/health`).

### 2. Frontend Setup

In a new terminal:

```bash
cd frontend
npm install
```

Create `frontend/.env`:

```env
VITE_API_URL=http://localhost:8080
```

Start the Vite dev server:

```bash
npm run dev
```

Open `http://localhost:5173` in your browser. It automatically redirects to `/gate` and downloads the initial roster + Ed25519 public key into IndexedDB.

### Useful Scripts

| Directory | Command | Purpose |
| --- | --- | --- |
| `backend/` | `npm run dev` | Run Express API with `nodemon` auto-reload |
| `backend/` | `npm run start` | Run Express API in production mode |
| `backend/` | `npm run keygen` | Generate a new Base64 Ed25519 signing keypair |
| `backend/` | `npm run db:push` | Sync `prisma/schema.prisma` to PostgreSQL |
| `backend/` | `npm run seed` | Seed 4 workshops and 16 sample student passes |
| `frontend/` | `npm run dev` | Start Vite dev server (PWA enabled in dev) |
| `frontend/` | `npm run build` | Production build into `frontend/dist` |
| `frontend/` | `npm run preview` | Preview the production build locally |
| `frontend/` | `npm run lint` | Run ESLint across the frontend |

---

## Demo & Testing Scenarios

1. **Online Issuance & Check-In**:
   - Go to **Issue Passes**, create a pass for *AI & LLM Engineering*, and click **Copy QR Token** (or **Copy Short Code**).
   - Go to **Gate Scanner**, select *AI & LLM Engineering*, paste the token or short code, and click **Check In** → Green **VALID ENTRY** modal.
   - Submit the same pass again → Red **DUPLICATE SCAN — ALREADY USED** modal.
2. **Forged / Tampered QR Detection**:
   - Paste a copied QR token into the manual field and alter any single character in the payload or signature → Rejected immediately with **INVALID / FORGED PASS (Ed25519 signature verification failed)**.
3. **Wrong Workshop Detection**:
   - Switch the Gate Scanner's Active Workshop to *Cybersecurity & Live CTF* and scan a pass issued for *AI & LLM Engineering* → Rejected with **WRONG WORKSHOP** showing the student's actual workshop and hall.
4. **Offline Check-In & Automatic Reconnect Sync**:
   - On **Gate Scanner**, verify `Public Key: Loaded (Ed25519)`.
   - Go offline via browser DevTools (**Network → Offline**) or by disconnecting Wi-Fi (the top bar pill switches to `Offline`).
   - Check in an unused pass (via camera, image upload, QR token, or short code) → Admitted with **OFFLINE · PENDING SYNC** badge and added to the **Pending Offline Queue**.
   - Scan the same pass a second time while still offline → Immediately blocked locally as **DUPLICATE SCAN — ALREADY USED**.
   - Restore connectivity → Pending queue automatically syncs to `POST /api/sync`, clears out, and appears under **Recent Sync Results** and the **Dashboard** audit log with `OFFLINE_SYNC` badges.
5. **Workshop Capacity Enforcement**:
   - On **Issue Passes**, select a workshop whose issued count equals its capacity (`— FULL`).
   - The **Workshop Seats Full** alert is displayed and the student form & submit button are disabled.
   - Any direct `POST /api/passes` request for a new student to a full workshop is rejected with `409 Conflict` (`WORKSHOP_FULL`).

---

## Deployment (Vercel)

Both `backend/` and `frontend/` are pre-configured for separate Vercel projects:

- **Backend (`backend/vercel.json`)**: Routes all requests to `src/server.js` using `@vercel/node` (skips `app.listen()` when `process.env.VERCEL` is set).
  - Required env vars: `DATABASE_URL`, `DIRECT_URL`, `SIGNING_PRIVATE_KEY`, `CLIENT_ORIGIN` (comma-separated frontend URLs).
  - `postinstall` automatically runs `prisma generate`.
- **Frontend (`frontend/vercel.json`)**: Rewrites all routes to `/` for React Router SPA navigation.
  - Required env var: `VITE_API_URL` pointing to your deployed backend URL.
