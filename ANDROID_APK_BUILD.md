# FORTIVEX — Android APK Build Guide

This guide explains how to build downloadable **Debug** and **Signed Release** Android APKs (`io.fortivex.game`) either locally or for free via GitHub Actions.

---

## 1. Prerequisites (Local Build)
- **Node.js 20+**
- **JDK 17** (required by Android Gradle Plugin `8.2.2`)
- **Android SDK** (`compileSdk 35`, `targetSdk 35`, `minSdk 23`)
- **Gradle 8.2** (or `android/gradle/wrapper/gradle-wrapper.jar` generated via `gradle wrapper --gradle-version 8.2`)

---

## 2. Sync Web Assets Into Android
Before every APK build, sync the latest web files into `android/app/src/main/assets/`:

```bash
npm run sync:android
```

---

## 3. Configure Production Backend URL
Edit `android/app/src/main/res/values/strings.xml`:

```xml
<string name="fortivex_server_url" translatable="false">https://fortivex.onrender.com</string>
```

- Only `https://` URLs are accepted in production (`usesCleartextTraffic="false"`).
- `MainActivity.java` exposes this synchronously via `FortivexNative.getServerUrl()` before the first JS request runs.

---

## 4. Build Debug APK
```bash
cd android
gradlew.bat assembleDebug   # or: gradle assembleDebug
```
Output:
`android/app/build/outputs/apk/debug/app-debug.apk`

---

## 5. Build Signed Release APK (Required for Distribution)
1. Generate a permanent release keystore (keep it backed up and **never** commit it to Git):
   - Windows: `android\generate-keystore.bat`
   - macOS/Linux: `android/generate-keystore.sh`
2. Add your signing properties to `android/gradle.properties` (locally only; never commit passwords):
   ```properties
   RELEASE_STORE_FILE=fortivex-release.jks
   RELEASE_STORE_PASSWORD=your_store_password
   RELEASE_KEY_ALIAS=fortivex
   RELEASE_KEY_PASSWORD=your_key_password
   ```
3. Build the minified, resource-shrunk, signed Release APK:
   ```bash
   cd android
   gradlew.bat assembleRelease   # or: gradle assembleRelease
   ```
   Output:
   `android/app/build/outputs/apk/release/app-release.apk`

---

## 6. Free Cloud APK Builds (GitHub Actions)
If you do not have Android Studio / JDK 17 installed locally, `.github/workflows/android-apk.yml` automatically builds `app-debug.apk` on every push to `main` or `hybrid-android-apk` and uploads it under **GitHub -> Actions -> Build Fortivex Android APK -> Artifacts**.

To also generate a signed `app-release.apk` in GitHub Actions, add these repository secrets in GitHub Settings:
- `RELEASE_KEYSTORE_BASE64`
- `RELEASE_STORE_PASSWORD`
- `RELEASE_KEY_ALIAS`
- `RELEASE_KEY_PASSWORD`
