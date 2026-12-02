# FORTIVEX Security Hardening Summary (`security-hardening`)

This document details all 10 security and multiplayer integrity findings, the changes implemented to resolve them, and how to verify each fix.

---

## Findings & Fixes

### 1. Project Root & Database Exposure via Static File Serving
- **Finding:** `server.js` served any file under the project root (`GET /db/users.json`, `/db/sessions.json`, `/server.js`, `/db.js`, `/package.json`), leaking user emails, session tokens, and server source code.
- **Fix:**
  - Replaced unrestricted static serving in `server.js` with a strict `STATIC_ALLOWLIST` (`/index.html`, `/game.js`, `/ui.js`, `/ai.js`, `/audio.js`, `/ranks.js`, `/styles.css`, `/manifest.json`, `/sw.js`, `/privacy.html`). All other paths return `404`.
  - Added security headers (`Content-Security-Policy`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`) and replaced `Access-Control-Allow-Origin: *` with an `ALLOWED_ORIGINS` allowlist.
  - Added `.dockerignore` and added `db/` to `.gitignore`, untracked `db/` from git (`git rm -r --cached db`), and cleared `db/sessions.json`.
  - **Important Operational Note:** Because `db/` was previously committed to git history, `db/` must be purged from git history (e.g. via `git filter-repo`) and all pre-existing session tokens must be considered compromised and invalidated.
- **Verification:** `GET /db/users.json`, `/db/sessions.json`, `/server.js`, `/db.js`, `/package.json` return `404` (`tests/auth.test.js`).

### 2. Decorative Session Tokens (`validateSessionToken` Never Called)
- **Finding:** `db.js` implemented `createSession` and `validateSessionToken`, but `server.js` never validated session tokens.
- **Fix:**
  - Added `extractBearerToken(req)` and `authenticate(req)` in `server.js`, calling `db.validateSessionToken(token)`.
  - `POST /api/auth/guest` and `POST /api/auth/google` now return `token` as a separate top-level field, and `sessionToken` is non-enumerable in `db.js` and stripped from all `user` API objects.
  - Added `pruneExpiredSessions()` (every 5 minutes) and capped active sessions per user at 5.
- **Verification:** Protected endpoints return `401` without a valid `Authorization: Bearer <token>` header (`tests/auth.test.js`).

### 3. Unauthenticated Account Mutation & Match Recording Endpoints
- **Finding:** Endpoints trusted `userId` from request bodies/queries with no token check, and `/api/user/record-match`, `/api/user/ranked-result`, and `/api/auth/social` allowed arbitrary rating/stat manipulation and account takeover.
- **Fix:**
  - Protected all user-owned endpoints (`update-profile`, `update-avatar`, `custom-name`, `delete-account`, `matchmaking/join`, `matchmaking/optin-bot`, `matchmaking/leave`, `rooms/create`, `rooms/join`, `rooms/move`, `user/matches`, `user/rating-history`) with `authenticate(req)`. They derive `userId` from the token and return `403` if a mismatched `userId` is passed.
  - Removed `/api/user/record-match`, `/api/user/ranked-result`, and `/api/auth/social` (`404`). Ratings/stats are mutated only in server-side `finalizeRoomMatch`.
  - Sanitized `GET /api/user/profile` to strip `email`, `social`, and `sessionToken` for non-owners.
- **Verification:** `tests/auth.test.js` verifies `401` unauthenticated, `403` cross-user, and `404` on removed endpoints.

### 4. WebSocket Role Spoofing (`join_room` / `reconnect_room`)
- **Finding:** WebSocket `join_room` and `reconnect_room` trusted client-supplied `role`, allowing unauthenticated sockets to spoof role `1` and submit moves.
- **Fix:**
  - `join_room` and `reconnect_room` now authenticate via `data.token` (`db.validateSessionToken`) and look up the seat via `getSeatForUser(room, authUser.id)`. Client-supplied `role` is ignored.
  - Unseated connections on `join_room` are forced to `isSpectator = true` (`role = null`). `reconnect_room` rejects unauthenticated or unseated callers.
- **Verification:** `tests/auth.test.js` connects an unauthenticated WebSocket claiming `role: 1` and verifies `make_move` is rejected (`Spectators cannot make moves`).

### 5. HTTP Fallback Move Spoofing (`POST /api/rooms/move`)
- **Finding:** `POST /api/rooms/move` accepted `data.player` with no authentication.
- **Fix:** Requires `authenticate(req)`, derives `seatRole = getSeatForUser(room, authUser.id)`, ignores `data.player`, and returns `403` if the caller is not seated.
- **Verification:** `tests/auth.test.js` verifies seat 2 cannot spoof `player: 1` and unseated users get `403`.

### 6. Client-Chosen Room Codes Overwriting Live Rooms
- **Finding:** `POST /api/rooms/create` accepted a client-chosen `code` and overwrote any existing room with that code.
- **Fix:** Added `generateRoomCode()` using `crypto.randomInt` and a 6-character unambiguous alphabet, regenerating on collision. `POST /api/rooms/create` ignores client-supplied `code`, and `createServerRoom` throws if a code already exists.
- **Verification:** `tests/auth.test.js` sends a custom `code` and confirms it is ignored and an existing room cannot be overwritten.

### 7. Fail-Open Google OAuth Audience Check
- **Finding:** `auth_google.js` skipped audience verification when `GOOGLE_CLIENT_ID` was unset.
- **Fix:** Updated `verifyGoogleIdToken` in `auth_google.js` to fail closed whenever `GOOGLE_CLIENT_ID` is unset, and added a startup security warning in `server.js`.
- **Verification:** `tests/auth.test.js` verifies both wrong-audience tokens and unset `GOOGLE_CLIENT_ID` are rejected (`401`).

### 8. Plain-Text Room Passwords & Private Room Spectator Leak
- **Finding:** Room passwords were stored in plain text (including in `db/active_rooms.json`) and private rooms could be spectated.
- **Fix:**
  - Hashed room passwords using `crypto.scryptSync` with a 16-byte per-room salt and verified using `crypto.timingSafeEqual`.
  - Removed all password fields from `serializeRoom` and `serializeRoomForPersistence` (`hasPassword` boolean only).
  - Blocked unseated spectators from joining private rooms or password-protected rooms without the password, and excluded them from `/api/spectate/rooms`.
- **Verification:** `tests/auth.test.js` inspects `db.loadActiveRooms()` and API responses to verify no `password` or `passwordHash` is present.

### 9. Misleading `+ 100` Bot Offset in Online Player Count
- **Finding:** `/api/stats` and `/api/heartbeat` added `+ 100` to `onlineCount` for the 100 persistent AI profiles.
- **Fix:** Removed `+ 100` in both endpoints; `onlineCount` now reports `activeClients.size` only.
- **Verification:** `tests/auth.test.js` verifies `/api/stats` returns `onlineCount: 0` when no clients are connected.

### 10. KOTH (4-Player) Timeout/Disconnect Forfeit & `saveMatch` Bug
- **Finding:** Timeout and disconnect forfeits hardcoded `winner = (loser === 1 ? 2 : 1)`, and `saveMatch` only recorded 2 players.
- **Fix:**
  - Added `handlePlayerForfeit(room, forfeitedRole, reason)`: in 4-player KOTH, forfeited players are marked eliminated and their turns are skipped (`advanceTurnPastForfeited`) until 1 active player remains.
  - Updated `finalizeRoomMatch` to record all `1..room.maxPlayers` players in `db.saveMatch`.
  - Replaced per-second `timer - 1` decrement with deadline-based clocks (`turnStartedAt` + `getEffectiveTimers`).
  - Added server-side AI move computation (`executeServerBotMove` via `ai.js`) for bot matches.
- **Verification:** `tests/auth.test.js` verifies KOTH forfeit skips role 1, continues the match until 1 player remains, and records all 4 players in `db.matches`.

---

## Additional Abuse, Frontend & Android Hardening
- **WebSocket & HTTP Limits (`server.js`):** Set `maxPayload: 16 * 1024`, per-IP connection cap (`20`), per-connection message rate limit (`20 msgs/sec`), proxy-aware IP extraction (`TRUST_PROXY=1`), stricter `/api/auth/*` rate limit, and full input validation/sanitization.
- **Frontend (`ui.js`):** Stored `fortivex_session_token`, automatically attached `Authorization: Bearer <token>` on `/api/` requests, handled `401` by resetting to a fresh guest session, sent `token` on WebSocket `join_room`/`reconnect_room`, and removed client-supplied `userId`/`player`/`role` identity fields.
- **Android (`AndroidManifest.xml`, `MainActivity.java`, `capacitor.config.json`, `package.json`):** Set `android:allowBackup="false"`, `setAllowFileAccess(false)` / `setAllowContentAccess(false)` (preserving `file:///android_asset/` loading), removed `"cleartext": true`, verified `FortivexNative` exposes only `vibrate`, `isNativeApp`, `getPlatform`, and `exitApp`, and added `npm run sync:android`.

---

## Intentionally Not Changed (Out of Scope)
- **Full JSON-to-PostgreSQL runtime cutover:** `db_postgres.js` remains optional alongside `db.js` JSON persistence; migrating all synchronous `db.js` callers to async PostgreSQL queries was kept out of scope for this security hardening pass.
- **Local Android `.aab`/`.apk` Gradle compilation:** Not executed locally because JDK 17 / Android SDK are not installed on this host (handled by `.github/workflows/android-release.yml`).

---

## Follow-up Hardening Pass

### 1. Critical Remote Unauthenticated Crash (`WS_ERR_UNSUPPORTED_MESSAGE_LENGTH`)
- **Bug & Root Cause:** `WebSocketServer` was configured with `maxPayload: 16 * 1024`, but individual `ws` sockets inside `wss.on('connection', ...)` had no `'error'` event listener. Sending any WebSocket frame larger than 16 KB caused `ws` to emit an unhandled `'error'` event (`WS_ERR_UNSUPPORTED_MESSAGE_LENGTH`), terminating the Node.js process.
- **Fix (`server.js`):**
  - Attached `ws.on('error', ...)` immediately in `wss.on('connection', ...)`, closing with `1009` on `WS_ERR_UNSUPPORTED_MESSAGE_LENGTH` and `ws.terminate()` on other socket errors.
  - Guarded `wsIpConnections` decrement with `ipDecremented` so rejected connections over `MAX_WS_PER_IP` never decrement and accepted connections decrement at most once.
  - Added `server.on('clientError', ...)` to respond `400 Bad Request` and destroy malformed HTTP sockets.
  - Added process-level `uncaughtException` and `unhandledRejection` loggers near the end of `server.js`, and hardened `parseJsonBody` and `ws.on('message')` (rejecting binary frames with `1003` and non-object JSON payloads).
- **New Tests (`tests/resilience.test.js`):**
  - 1 MB WebSocket frame closes with `1009` and `/health` stays `200`.
  - Non-JSON garbage, binary frames (`1003`), and 3000-level deeply nested JSON keep `/health` returning `200`.
  - 25 simultaneous WS connections trigger the 20/IP cap, and closing them restores capacity.
  - Malformed HTTP request over raw TCP returns `400 Bad Request` and `/health` stays `200`.

### 2. Strict CSP (`script-src 'self'`) & XSS Hygiene
- **Fixes:**
  - Extracted the only inline `<script>` block in `index.html` into `bootstrap.js` (added to `STATIC_ALLOWLIST`, `sw.js`, and `sync:android`).
  - Removed `'unsafe-inline'` from `script-src` in `server.js`; tightened CSP to `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' ws: wss: https://fortivex.onrender.com wss://fortivex.onrender.com; frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'`.
  - Added `escapeHtml()` in `ui.js` and escaped all 9 user/server-controlled `innerHTML` sites (`publicRoomsList`, `moveLogText`, `ovMatchesContainer`, `leaderboard`, `match-details-content`, chart `svg` dots, chart `tooltip`, `ratingTransactions`, and `profile-matches-container`).
  - Synced `android/app/src/main/assets/` via `npm run sync:android`.
- **New Test (`tests/csp.test.js`):** Verifies zero inline `<script>` code, zero `on*=` attributes, zero `javascript:` URLs, strict `script-src 'self'` without `'unsafe-inline'`, and `/bootstrap.js` serving.

### 3. Test Coverage Expansion
- **`tests/auth.test.js` (14/14 passing):** Added tests for seat-ownership change blocking `make_move`, spectator rejection on private/passworded rooms, account deletion invalidating all sessions (`401`), and `sessionToken` never appearing in API responses.
- **`tests/load_benchmark.test.js`:** Updated to run against the real hardened `server.js` with `TRUST_PROXY=1`, 100 authenticated guest accounts, 50 rooms, 100 authenticated WebSockets, 200 authoritative moves, 30-client authenticated `reconnect_room` storm, and crash recovery verification; wired into `npm test` (and `npm run test:load`).

### 4. Storage Parity & Deployment Safety
- **`db_postgres.js`:** Added `saveSession`, `deleteSession`, and `pruneExpiredSessions` methods matching `fortivex_sessions`. **Known limitation:** `db.js` remains the synchronous primary store; `db_postgres.js` currently provides async write helpers (`saveUser`, `saveMatch`, `saveReplay`, `saveActiveRoom`, `saveSession`, etc.) and does not yet implement read-side hydration or per-user session cap enforcement in SQL.
- **`db.js`:** Added startup detection for legacy pre-hardening sessions (missing `createdAt`, `expiresAt`, or `userId`), clearing `db/sessions.json` and logging once.
- **`Dockerfile` & `docker-compose.yml`:** Confirmed `db/` is excluded via `.dockerignore`, configured `Dockerfile` to run as non-root `USER node` with `/app/db` owned by `node:node`, and set `user: "1000:1000"` in `docker-compose.yml`.

### Intentionally Not Changed in Follow-up
- **`style-src 'unsafe-inline'` in CSP:** Retained because `index.html` and `ui.js` use inline `style="..."` attributes for dynamic UI states; removing it would require refactoring all layout styles into CSS classes without changing UX.
- **Full async PostgreSQL read/write migration:** Kept out of scope to avoid rewriting synchronous `db.js` callers; documented above as a known limitation.
