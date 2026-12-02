/**
 * FORTIVEX — Crash Resilience & DoS Protection Tests (tests/resilience.test.js)
 */

const assert = require('assert');
const http = require('http');
const net = require('net');
const { WebSocket } = require('ws');
const { server } = require('../server.js');

console.log('====================================================');
console.log('🛡️ FORTIVEX CRASH RESILIENCE & DOS TESTS');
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

function getHealth(port) {
    return new Promise((resolve, reject) => {
        http.get(`http://127.0.0.1:${port}/health`, (res) => {
            let raw = '';
            res.on('data', c => raw += c);
            res.on('end', () => resolve({ status: res.statusCode, raw }));
        }).on('error', reject);
    });
}

async function run() {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const wsUrl = `ws://127.0.0.1:${port}`;

    try {
        // 1. 1 MB WebSocket frame must close with 1009 and NOT crash server
        await test('1 MB WebSocket frame closes with 1009 and /health stays 200', async () => {
            const closeCode = await new Promise((resolve, reject) => {
                const ws = new WebSocket(wsUrl);
                const timer = setTimeout(() => reject(new Error('Timed out waiting for 1009 close')), 5000);
                ws.on('open', () => {
                    const bigPayload = 'A'.repeat(1024 * 1024); // 1 MB > 16 KB maxPayload
                    ws.send(bigPayload);
                });
                ws.on('close', (code) => {
                    clearTimeout(timer);
                    resolve(code);
                });
                ws.on('error', () => {
                    // Client may also emit error when server drops oversized frame
                });
            });
            assert.strictEqual(closeCode, 1009, `Expected close code 1009, got ${closeCode}`);
            const h = await getHealth(port);
            assert.strictEqual(h.status, 200);
        });

        // 2. Non-JSON garbage, binary frames, and deeply nested JSON
        await test('Non-JSON garbage, binary frames, and deeply nested JSON do not crash server', async () => {
            // 2a. Non-JSON garbage
            await new Promise((resolve, reject) => {
                const ws = new WebSocket(wsUrl);
                ws.on('open', () => {
                    ws.send('<<<not-json-at-all>>>');
                    setTimeout(() => { ws.close(); resolve(); }, 100);
                });
                ws.on('error', reject);
            });

            // 2b. Binary frame
            await new Promise((resolve, reject) => {
                const ws = new WebSocket(wsUrl);
                ws.on('open', () => {
                    ws.send(Buffer.from([0x00, 0x01, 0xff, 0xfe]));
                });
                ws.on('close', (code) => {
                    assert.strictEqual(code, 1003);
                    resolve();
                });
                ws.on('error', reject);
            });

            // 2c. Deeply nested JSON (exceeds V8 JSON.parse recursion limit)
            await new Promise((resolve, reject) => {
                const ws = new WebSocket(wsUrl);
                ws.on('open', () => {
                    const depth = 3000;
                    const deepJson = '['.repeat(depth) + '1' + ']'.repeat(depth);
                    ws.send(deepJson);
                    setTimeout(() => { ws.close(); resolve(); }, 100);
                });
                ws.on('error', reject);
            });

            const h = await getHealth(port);
            assert.strictEqual(h.status, 200);
        });

        // 3. 25 simultaneous WebSocket connections from one IP -> cap triggers, cleanup works
        await test('25 simultaneous WS connections trigger per-IP cap and clean up on close', async () => {
            const sockets = [];
            let opened = 0;
            let rejected = 0;

            await Promise.all(Array.from({ length: 25 }, () => {
                return new Promise((resolve) => {
                    const ws = new WebSocket(wsUrl);
                    let settled = false;
                    const done = () => { if (!settled) { settled = true; resolve(); } };

                    ws.on('open', () => {
                        // Wait briefly to see if server immediately closes with 1008
                        setTimeout(() => {
                            if (ws.readyState === WebSocket.OPEN) {
                                opened++;
                                sockets.push(ws);
                                done();
                            }
                        }, 80);
                    });
                    ws.on('close', (code) => {
                        if (code === 1008 || !settled) {
                            rejected++;
                            done();
                        }
                    });
                    ws.on('error', () => {
                        rejected++;
                        done();
                    });
                });
            }));

            assert(opened <= 20, `Expected at most 20 open sockets, got ${opened}`);
            assert(rejected >= 5, `Expected at least 5 rejected sockets, got ${rejected}`);

            const h = await getHealth(port);
            assert.strictEqual(h.status, 200);

            // Close all opened sockets and wait for server close handlers to run
            await Promise.all(sockets.map(ws => new Promise((resolve) => {
                if (ws.readyState === WebSocket.CLOSED) return resolve();
                ws.once('close', resolve);
                ws.close();
            })));
            await new Promise(r => setTimeout(r, 50));

            // Verify new connections are accepted again (counter cleanup worked)
            await new Promise((resolve, reject) => {
                const ws = new WebSocket(wsUrl);
                ws.on('open', () => {
                    ws.send(JSON.stringify({ type: 'ping' }));
                });
                ws.on('message', (raw) => {
                    const msg = JSON.parse(raw);
                    if (msg.type === 'pong') {
                        ws.close();
                        resolve();
                    }
                });
                ws.on('close', (code) => {
                    if (code === 1008) reject(new Error('New connection was rejected after cleanup'));
                });
                ws.on('error', reject);
            });
        });

        // 4. Malformed HTTP request via raw net socket
        await test('Malformed HTTP request returns 400 and keeps server alive', async () => {
            const rawRes = await new Promise((resolve, reject) => {
                const client = net.createConnection({ host: '127.0.0.1', port }, () => {
                    client.write('BAD\x00METHOD / HTTP/1.1\r\nBad Header\x01: value\r\n\r\n');
                });
                let data = '';
                client.on('data', chunk => data += chunk.toString());
                client.on('end', () => resolve(data));
                client.on('close', () => resolve(data));
                client.on('error', reject);
            });
            assert(rawRes.includes('400 Bad Request'), `Expected 400 Bad Request, got: ${rawRes}`);
            const h = await getHealth(port);
            assert.strictEqual(h.status, 200);
        });
    } finally {
        await new Promise(resolve => server.close(resolve));
    }

    console.log('====================================================');
    console.log(`Resilience tests: Passed: ${passed}, Failed: ${failed}`);
    console.log('====================================================');

    if (failed > 0) process.exit(1);
}

run().catch(err => {
    console.error('Fatal resilience test error:', err);
    process.exit(1);
});
