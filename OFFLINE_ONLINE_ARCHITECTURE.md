# FORTIVEX — Offline + Online Hybrid Architecture

## 1. Asset Loading & Security Origin
- `MainActivity.java` uses `androidx.webkit.WebViewAssetLoader` (`AssetsPathHandler`) to serve bundled APK assets from `https://appassets.androidplatform.net/assets/index.html`.
- `setAllowFileAccess(false)`, `setAllowContentAccess(false)`, and `usesCleartextTraffic="false"` remain enforced.
- `server.js` allows `https://appassets.androidplatform.net` in `DEFAULT_ALLOWED_ORIGINS` for CORS.

## 2. Synchronous Backend URL & Network Bridge
- `MainActivity.java` registers `FortivexNativeInterface` (`window.FortivexNative`) **before** calling `mWebView.loadUrl(...)`.
- `FortivexNative.getServerUrl()` returns the validated `https://` backend URL from `R.string.fortivex_server_url` (or `server_url` intent extra).
- `FortivexNative.isNetworkAvailable()` queries `ConnectivityManager` / `NetworkCapabilities.NET_CAPABILITY_INTERNET` synchronously.
- In `ui.js`, `getFortivexApiBase()` excludes `appassets.androidplatform.net` (the local asset origin), validates `window.FORTIVEX_SERVER_URL` and `FortivexNative.getServerUrl()`, and derives `wss://` automatically via `getFortivexWsUrl()`.

## 3. Offline-First Startup & Gameplay
- On startup (`initUserAccount()`), `isDeviceOnline()` checks `navigator.onLine` and `FortivexNative.isNetworkAvailable()`.
- When offline:
  - No `/api/auth/guest`, `/api/user/profile`, `/api/heartbeat`, `/api/rooms/public`, or WebSocket connections are initiated.
  - The home screen opens immediately without blocking on authentication.
  - **vs Computer** (all 4 AI tiers), **Local Pass & Play** (Classic, Breaking, KOTH), **15 Tactical Puzzles**, and settings/audio/vibration work 100% offline.
  - Corrupted `localStorage` entries are handled safely via `safeParseJson()`, `safeGetStorage()`, and `safeSetStorage()`.
  - Offline matches update `fortivex_local_stats` locally and **never** modify online Elo or pretend to submit to the online leaderboard.

## 4. Network Recovery & Lifecycle
- WebSocket reconnection uses `scheduleWsReconnect()` with exponential backoff (`2s -> 4s -> 8s -> 16s -> 30s`, capped at 8 retries), single-socket guards, and timer cleanup (`clearWsReconnectTimer()`).
- When `online` or `fortivex:resume` fires, `ui.js` resets backoff, creates a guest session if missing, reconnects the WebSocket, and refreshes rooms/heartbeat.
- `MainActivity.java` forwards `onPause()` and `onResume()` to the WebView and dispatches `fortivex:pause` / `fortivex:resume` events.
