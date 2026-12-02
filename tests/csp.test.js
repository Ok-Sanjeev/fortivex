/**
 * FORTIVEX — CSP & Static XSS Hygiene Tests (tests/csp.test.js)
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const { server } = require('../server.js');

console.log('====================================================');
console.log('🔒 FORTIVEX CSP & XSS HYGIENE TESTS');
console.log('====================================================');

let passed = 0;
let failed = 0;

async function test(desc, fn) {
    try {
        await fn();
        console.log(`  ✅ [PASS] ${desc}`);
        passed++;
    } catch (e) {
        console.error(`  ❌ [FAIL] ${desc}: ${e.message}`);
        failed++;
    }
}

async function run() {
    const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
    const uiJs = fs.readFileSync(path.join(__dirname, '..', 'ui.js'), 'utf8');

    await test('index.html has no inline <script> blocks with code', async () => {
        const scriptTagRegex = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
        let match;
        while ((match = scriptTagRegex.exec(indexHtml)) !== null) {
            const attrs = match[1] || '';
            const body = (match[2] || '').trim();
            assert(/\bsrc\s*=/.test(attrs) && body.length === 0, `Found inline <script> in index.html: ${match[0].slice(0, 60)}`);
        }
    });

    await test('index.html and ui.js have no inline on*= event handler attributes or javascript: URLs', async () => {
        const inlineEventRegex = /\s+on[a-z]+\s*=/i;
        assert(!inlineEventRegex.test(indexHtml), 'index.html must not contain inline on*= event attributes');
        assert(!/javascript\s*:/i.test(indexHtml), 'index.html must not contain javascript: URLs');
        assert(!/javascript\s*:/i.test(uiJs), 'ui.js must not contain javascript: URLs');
    });

    await test('CSP header has strict script-src self without unsafe-inline and /bootstrap.js is served', async () => {
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        const port = server.address().port;
        try {
            const res = await new Promise((resolve, reject) => {
                http.get(`http://127.0.0.1:${port}/index.html`, (r) => {
                    r.resume();
                    r.on('end', () => resolve({ status: r.statusCode, headers: r.headers }));
                }).on('error', reject);
            });
            assert.strictEqual(res.status, 200);
            const csp = res.headers['content-security-policy'] || '';
            assert(csp.includes("script-src 'self'"), `CSP must include script-src 'self', got: ${csp}`);
            const scriptSrcDirective = csp.split(';').map(s => s.trim()).find(s => s.startsWith('script-src'));
            assert(scriptSrcDirective && !scriptSrcDirective.includes('unsafe-inline'), `script-src must not allow unsafe-inline: ${scriptSrcDirective}`);
            assert(csp.includes("frame-ancestors 'none'"));
            assert(csp.includes("base-uri 'self'"));
            assert(csp.includes("form-action 'self'"));
            assert(csp.includes("object-src 'none'"));

            const bsRes = await new Promise((resolve, reject) => {
                http.get(`http://127.0.0.1:${port}/bootstrap.js`, (r) => {
                    r.resume();
                    r.on('end', () => resolve(r.statusCode));
                }).on('error', reject);
            });
            assert.strictEqual(bsRes, 200, '/bootstrap.js must be served from static allowlist');
        } finally {
            await new Promise(resolve => server.close(resolve));
        }
    });

    console.log('====================================================');
    console.log(`CSP & XSS tests: Passed: ${passed}, Failed: ${failed}`);
    console.log('====================================================');
    if (failed > 0) process.exit(1);
}

run().catch(err => {
    console.error('Fatal CSP test error:', err);
    process.exit(1);
});
