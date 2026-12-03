# FORTIVEX — Android & Hybrid Test Report

## 1. Automated Node.js Test Suite (`npm test`)
All **11 test suites** passed after the final code & asset sync:

| Suite | Result | Verified Scope |
|---|---|---|
| `tests/engine.test.js` | **13 / 13 PASS** | Classic, Breaking, KOTH, orthogonal-only jumps, turn-timer reset vs game clock, all 15 puzzles |
| `tests/backend.test.js` | **24 / 24 PASS** | Sequential guest IDs, username claims, authoritative moves, Elo (+30/-30), replays |
| `tests/ai_benchmark.test.js` | **20 / 20 PASS** | Easy/Medium/Hard/Impossible AI legal moves, win recognition, KOTH, head-to-head matches |
| `tests/profile.test.js` | **PASS** | 9 ranks, career stats, achievements, rating history, paginated match history |
| `tests/multiplayer.test.js` | **4 / 4 PASS** | Sequence validation, path connectivity, ranked Elo, bot labeling |
| `tests/security.test.js` | **7 / 7 PASS** | Session tokens, expiration, logout, account purge, OAuth rejection, crash recovery |
| `tests/auth.test.js` | **15 / 15 PASS** | Static allowlist 404s, Bearer auth enforcement, seat takeover protection, private room security |
| `tests/resilience.test.js` | **4 / 4 PASS** | 1 MB WS frame (`1009`), malformed JSON/binary frames, per-IP WS cap, malformed HTTP `400` |
| `tests/csp.test.js` | **3 / 3 PASS** | Zero inline `<script>` code, zero `on*=`/`javascript:`, strict `script-src 'self'` CSP |
| `tests/offline_hybrid.test.js` | **4 / 4 PASS** | Byte-for-byte Android asset sync, `WebViewAssetLoader` + synchronous bridge, URL validation, CORS |
| `tests/load_benchmark.test.js` | **PASS** | 100 authenticated clients, 50 concurrent rooms, 200 moves, 30/30 reconnects, crash recovery |

## 2. Android APK Build Verification
- **Local Windows Build (`android\gradlew.bat assembleDebug`):** **NOT COMPLETED LOCALLY**
  - Observed error: `Error: Could not find or load main class org.gradle.wrapper.GradleWrapperMain`
  - Environment gaps verified on this host: `android/gradle/wrapper/gradle-wrapper.jar` is absent, `ANDROID_HOME` / `ANDROID_SDK_ROOT` are unset (`AppData\Local\Android\Sdk` does not exist), and only Java 8 (`jdk-8.0.302.8-hotspot`) was found (AGP `8.2.2` requires **JDK 17**).
- **CI Workaround Added:** Added `.github/workflows/android-apk.yml` (Ubuntu + JDK 17 + Android SDK + Gradle 8.2) so GitHub Actions builds `app-debug.apk` (and signed `app-release.apk` when keystore secrets are configured) automatically on push.
- **Physical Android Device Testing:** Pending APK build via GitHub Actions or a local machine with Android Studio / JDK 17.
