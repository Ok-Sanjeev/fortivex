const assert = require('assert');
const fs = require('fs');
const path = require('path');

console.log('\n====================================================');
console.log('📱 FORTIVEX HYBRID OFFLINE & ANDROID SYNC TESTS');
console.log('====================================================');

let passed = 0;
function test(name, fn) {
    fn();
    passed++;
    console.log(`  ✅ [PASS] ${name}`);
}

const rootDir = path.join(__dirname, '..');
const assetsDir = path.join(rootDir, 'android', 'app', 'src', 'main', 'assets');

test('All root web assets are byte-for-byte synced in android/app/src/main/assets', () => {
    const files = ['index.html', 'bootstrap.js', 'game.js', 'ui.js', 'ai.js', 'audio.js', 'ranks.js', 'styles.css', 'manifest.json', 'sw.js', 'privacy.html'];
    for (const f of files) {
        const rootFile = path.join(rootDir, f);
        const androidFile = path.join(assetsDir, f);
        assert.ok(fs.existsSync(rootFile), `Missing root file: ${f}`);
        assert.ok(fs.existsSync(androidFile), `Missing Android asset: ${f}`);
        assert.strictEqual(
            fs.readFileSync(rootFile, 'utf8'),
            fs.readFileSync(androidFile, 'utf8'),
            `Stale Android asset detected for ${f} — run npm run sync:android`
        );
    }
});

test('MainActivity.java uses WebViewAssetLoader and exposes getServerUrl & isNetworkAvailable before JS boot', () => {
    const javaPath = path.join(rootDir, 'android', 'app', 'src', 'main', 'java', 'io', 'fortivex', 'game', 'MainActivity.java');
    const src = fs.readFileSync(javaPath, 'utf8');
    assert.ok(src.includes('WebViewAssetLoader'), 'Must use WebViewAssetLoader');
    assert.ok(src.includes('https://appassets.androidplatform.net/assets/index.html'), 'Must load index.html via HTTPS asset origin');
    assert.ok(src.includes('setAllowFileAccess(false)'), 'Must keep setAllowFileAccess(false)');
    assert.ok(src.includes('public String getServerUrl()'), 'Must expose getServerUrl()');
    assert.ok(src.includes('public boolean isNetworkAvailable()'), 'Must expose isNetworkAvailable()');
    assert.ok(src.includes('onResume()') && src.includes('onPause()'), 'Must handle lifecycle onResume/onPause');
});

test('ui.js validates backend URL, ignores appassets origin, and handles corrupted JSON safely', () => {
    const uiSrc = fs.readFileSync(path.join(rootDir, 'ui.js'), 'utf8');
    assert.ok(uiSrc.includes('isValidFortivexServerUrl'), 'Must validate configured server URLs');
    assert.ok(uiSrc.includes('appassets.androidplatform.net'), 'Must exclude appassets.androidplatform.net from API base');
    assert.ok(uiSrc.includes('FortivexNative.getServerUrl'), 'Must read FortivexNative.getServerUrl() synchronously');
    assert.ok(uiSrc.includes('safeParseJson'), 'Must guard JSON.parse against corrupted localStorage');
    assert.ok(uiSrc.includes('scheduleWsReconnect'), 'Must use exponential backoff for WS reconnect');
    assert.ok(uiSrc.includes('isDeviceOnline'), 'Must guard network calls with isDeviceOnline()');
});

test('server.js allows https://appassets.androidplatform.net in CORS', () => {
    const srvSrc = fs.readFileSync(path.join(rootDir, 'server.js'), 'utf8');
    assert.ok(srvSrc.includes('https://appassets.androidplatform.net'), 'server.js must allow Android WebViewAssetLoader origin');
});

console.log('====================================================');
console.log(`Offline & Hybrid Android tests: Passed: ${passed}, Failed: 0`);
console.log('====================================================\n');
