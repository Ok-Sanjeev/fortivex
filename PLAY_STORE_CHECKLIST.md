# FORTIVEX — Zero/Minimum-Cost Google Play Store Launch Guide

This guide covers launching **Fortivex** on Google Play with **\$0/month hosting** and only the unavoidable **\$25 one-time Google Play Console registration fee**.

---

## 1. Free-Tier Cloud Backend (\$0/month)
1. **Database (Free Forever Tier):** Create a free PostgreSQL database on [Neon](https://neon.tech/) or [Supabase](https://supabase.com/) and copy the `DATABASE_URL` connection string.
2. **Backend Server (Free Tier):**
   - Connect your GitHub repo (`Ok-Sanjeev/fortivex`) on [Render](https://render.com/) using the included `render.yaml` blueprint (`plan: free`, `healthCheckPath: /health`).
   - Add `DATABASE_URL` (and optionally `GOOGLE_CLIENT_ID`) in Render Environment Variables.
   - Copy your live HTTPS URL (for example `https://fortivex.onrender.com`).
3. **Point Android App to Your URL:**
   - Update `fortivex_server_url` in `android/app/src/main/res/values/strings.xml` if your Render/host URL differs from `https://fortivex.onrender.com`.
   - Run `npm run sync:android` whenever you change web files (`index.html`, `ui.js`, `game.js`, `styles.css`).

---

## 2. Build Signed Release App Bundle (`.aab`)
1. Generate your upload keystore (one-time; back up the `.jks` file safely):
   - Windows: run `android\generate-keystore.bat`
   - macOS/Linux: run `android/generate-keystore.sh`
2. Add your keystore credentials to `android/gradle.properties` (never commit `gradle.properties` with secrets to Git):
   ```properties
   RELEASE_STORE_FILE=fortivex-release.jks
   RELEASE_STORE_PASSWORD=your_store_password
   RELEASE_KEY_ALIAS=fortivex
   RELEASE_KEY_PASSWORD=your_key_password
   ```
3. Build the Play Store `.aab` (`targetSdk 35`, ProGuard minification + resource shrinking enabled):
   ```bash
   cd android
   ./gradlew bundleRelease
   ```
   Output: `android/app/build/outputs/bundle/release/app-release.aab`

---

## 3. Google Play Console Steps (\$25 One-Time Fee)
1. **Create Developer Account:** Register on Google Play Console (\$25 one-time fee).
2. **Privacy Policy URL:** Once deployed, use `https://<your-domain>/privacy.html` (already included in this repo).
3. **Data Safety & Account Deletion:**
   - Declare guest/profile username, Elo/match history, and optional Google Sign-In.
   - In-app account deletion is already implemented (`POST /api/account/delete` in Profile).
4. **Store Listing Assets (Free tools like Canva / Figma / screenshots from `http://localhost:3000`):**
   - App Icon (`512x512` PNG)
   - Feature Graphic (`1024x500` PNG)
   - At least 2 phone screenshots (Home, Board/Gameplay, Puzzles, Profile)
5. **Closed Testing (Free, Required for New Personal Accounts):**
   - Invite 12 testers (friends/family) to opt in for 14 days on the Closed Testing track, then apply for Production access.
