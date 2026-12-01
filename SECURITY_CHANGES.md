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
