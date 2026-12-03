# FORTIVEX — Competitive Online Strategy Board Game

**FORTIVEX** is a mobile-first, server-authoritative online multiplayer Quoridor-style strategy board game built with Node.js (`http` + `ws`), vanilla JavaScript, and a native Android WebView wrapper (`io.fortivex.game`).

---

## Key Features

### Game Modes
- **Play Ranked (Online 1v1):** Server-authoritative competitive matchmaking with live turn clocks (+2s Fischer increment), 45-second disconnect grace recovery, and fixed **+30 / -30 Elo** rating updates.
- **Classic Normal (2P):** Standard tournament Quoridor rules with 10 unbreakable barricades per player.
- **Barricade Breaking (2P):** Signature tactical mode where players sacrifice barricades from their inventory (cost **3**, **5**, or **7**) to smash an opposing wall into permanent walkable rubble.
- **King of the Hill (4P):** Four-player free-for-all starting on all four edges (`P1` Blue, `P2` Red, `P3` Green, `P4` Yellow) racing to capture the center crown tile `(4, 4)`, with full 4-player timeout/forfeit turn skipping.
- **Local Pass & Play:** Configurable offline/couch multiplayer supporting **Classic Normal (2P)**, **Barricade Breaking (2P)** with selectable break cost, and **King of the Hill (4P)** with customizable turn timers.
- **VS Computer (4-Tier AI):** Client-side and server-side AI engine (`Easy`, `Medium`, `Hard`, `Impossible`) backed by 100 persistent AI profiles (`noob10001`–`noob10100`).
- **Daily Tactical Puzzles (3 Free/Day):** 15 curated puzzles spanning **Breaking Mode breakthroughs**, **precision diagonal jumps**, **detour traps**, and **KOTH crown tactics**, complete with difficulty badges, reset, and a **Show Solution** visual board overlay + tactical explanation.
- **Live Spectating & Match Replays:** Watch public non-passworded matches live or replay completed matches move-by-move from your profile.

### Competitive Ranking & Player Profiles
9-tier competitive ladder starting at **1200 (Silver)** with custom vector SVG rank badges:

| Rank | Rating |
|---|---:|
| Grandmaster | 2400+ |
| Master | 2200–2399 |
| Diamond | 2000–2199 |
| Emerald | 1800–1999 |
| Sapphire | 1600–1799 |
| Gold | 1400–1599 |
| Silver | 1200–1399 |
| Bronze | 1000–1199 |
| Iron | 0–999 |

Profiles track career win/loss records, rating progression charts (`7d`, `30d`, `All`), paginated match history, win streaks, and 11 unlockable achievements.

---

## Security & Multiplayer Integrity

FORTIVEX enforces server-authoritative gameplay and defense-in-depth controls:
- **Bearer Session Authentication:** Guest (`/api/auth/guest`) and Google OAuth (`/api/auth/google`) logins issue cryptographic `fv_` session tokens validated via `Authorization: Bearer <token>`. `sessionToken` is never stored or returned inside user objects.
- **Fail-Closed Google OAuth:** `auth_google.js` verifies RS256 signatures against Google's JWKS certificates and rejects all Google logins if `GOOGLE_CLIENT_ID` is unset.
- **Server-Assigned Seats & Room Codes:** Room codes (`FORT-XXXXXX`) are generated server-side via `crypto.randomInt`. WebSocket `join_room`/`reconnect_room` and HTTP `/api/rooms/move` derive player roles strictly from the server's seat table.
- **Hashed Room Passwords:** Room passwords are salted and hashed with `crypto.scryptSync` and compared with `crypto.timingSafeEqual`; plain-text passwords and hashes are never persisted or serialized.
- **Strict Static Allowlist & CSP:** Only explicit frontend assets are served (`404` for `db/`, `server.js`, `package.json`, etc.), with `script-src 'self'` (zero `unsafe-inline` scripts), `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, and `escapeHtml()` output encoding across all dynamic DOM templates.
- **Abuse & Crash Resilience:** WebSocket `maxPayload` (16 KB), per-IP connection cap (20), per-socket message rate limiting (20 msgs/sec), proxy-aware HTTP rate limiting (`TRUST_PROXY=1`), socket/HTTP `clientError` handlers, and atomic active-room crash recovery.

See [SECURITY_CHANGES.md](SECURITY_CHANGES.md) for the full audit and verification log.

---

## Project Structure

```text
├── index.html          # Mobile-first UI shell & bottom-sheet modals
├── bootstrap.js        # Startup cache/SW cleanup (externalized for strict CSP)
├── styles.css          # Dark competitive theme, board & puzzle styling
├── game.js             # Authoritative 9x9 board engine, BFS pathing, 15 puzzles
├── ai.js               # 4-tier minimax / alpha-beta AI engine
├── ui.js               # Frontend controller, WebSocket client, XSS-escaped DOM
├── audio.js            # Web Audio API sound effects
├── ranks.js            # Centralized 9-rank thresholds & SVG badge generator
├── server.js           # HTTP + WebSocket authoritative multiplayer server
├── db.js               # Atomic JSON persistence, session hygiene, crash recovery
├── db_postgres.js      # Optional PostgreSQL adapter (when DATABASE_URL is set)
├── auth_google.js      # Google OAuth 2.0 RS256 JWKS verifier
├── tests/              # Engine, backend, AI, profile, multiplayer, security, auth, resilience, CSP & load tests
└── android/            # Native Android WebView container (API 34, TLS-only)
```

---

## Quick Start

### Prerequisites
- Node.js 20+

### Run Locally
```bash
npm install
npm start
```
Open `http://localhost:3000` in your browser.

### Environment Variables
| Variable | Description | Default |
|---|---|---|
| `PORT` | HTTP/WebSocket listen port | `3000` |
| `HOST` | Bind address | `0.0.0.0` |
| `GOOGLE_CLIENT_ID` | Google OAuth 2.0 Client ID (fail-closed if unset) | *(unset)* |
| `ALLOWED_ORIGINS` | Comma-separated CORS allowlist | Same-origin + Capacitor/localhost |
| `TRUST_PROXY` | Set to `1` behind a reverse proxy to honor `X-Forwarded-For` | `0` |
| `DATABASE_URL` | Optional PostgreSQL connection string | *(unset — uses JSON store)* |

### Run All Tests (10 Suites + 100-Client Load Benchmark)
```bash
npm test
```

### Sync Android WebView Assets
```bash
npm run sync:android
```
APKs are built automatically via `.github/workflows/android-apk.yml` on push to `main` or `hybrid-android-apk`.

### Android APK — Download, Install & Offline/Online Mode

1. **Download the APK:**
   - Open the repository's **Actions** tab on GitHub -> **Build Fortivex Android APK** -> latest workflow run -> **Artifacts** (`fortivex-debug-apk` or `fortivex-release-apk`), or build locally using [ANDROID_APK_BUILD.md](ANDROID_APK_BUILD.md).
2. **Enable Installation from Unknown Sources (Android):**
   - Open the downloaded `.apk` file on your phone (via Files or Browser Downloads).
   - If prompted, tap **Settings** and enable **Allow from this source** (or **Install unknown apps** for your browser/file manager).
3. **Install & Update:**
   - Tap **Install**. When updating to a newer version signed with the same keystore, install the new `.apk` directly over the existing app to preserve local stats, preferences, and puzzle progress. (Switching between Debug and Release signatures requires uninstalling the old build first.)
4. **Offline vs. Online Gameplay:**
   - **Offline (No Internet Required):** **vs Computer** (all 4 AI difficulties), **Local Pass & Play** (Classic Normal, Barricade Breaking, King of the Hill), and **Daily Tactical Puzzles** run 100% locally from bundled APK assets with zero server dependency.
   - **Online (When Internet & Backend Are Available):** **Play Ranked**, **Custom Rooms**, **Leaderboards**, **Spectating**, and **Match History** automatically connect over HTTPS/WSS to the configured backend (`fortivex_server_url`) and recover automatically when connectivity returns.

See [OFFLINE_ONLINE_ARCHITECTURE.md](OFFLINE_ONLINE_ARCHITECTURE.md) and [ANDROID_TEST_REPORT.md](ANDROID_TEST_REPORT.md) for technical details.

### Docker (Non-Root `USER node`)
```bash
docker compose up --build
```
