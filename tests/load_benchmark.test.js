/**
 * FORTIVEX — Scalability & Load Verification Suite (tests/load_benchmark.test.js)
 *
 * Verifies real scalability under load against the hardened server.js with full authentication:
 *  - 100 authenticated guest accounts (Bearer tokens)
 *  - 50 rooms created & joined via authenticated REST endpoints
 *  - 100 concurrent connected WebSocket clients
 *  - 200 authoritative validated moves across 50 simultaneous matches (Avg & P95 latency)
 *  - 30-client authenticated Reconnection Storm
 *  - Crash recovery & active room persistence verification
 */

process.env.TRUST_PROXY = '1';

const http = require('http');
const { WebSocket } = require('ws');
const assert = require('assert');
const db = require('../db.js');
const { server } = require('../server.js');

console.log('====================================================');
console.log('⚡ FORTIVEX SCALABILITY & CONCURRENT LOAD BENCHMARK');
console.log('====================================================\n');

function apiCall(port, method, reqPath, body = null, token = null, fakeIp = '10.0.0.1') {
    return new Promise((resolve, reject) => {
        const payload = body !== null ? JSON.stringify(body) : null;
        const headers = { 'X-Forwarded-For': fakeIp };
        if (token) headers['Authorization'] = `Bearer ${token}`;
        if (payload !== null) {
            headers['Content-Type'] = 'application/json';
            headers['Content-Length'] = Buffer.byteLength(payload);
        }
        const req = http.request({
            hostname: '127.0.0.1',
            port,
            path: reqPath,
            method,
            headers
        }, (res) => {
            let raw = '';
            res.on('data', chunk => raw += chunk);
            res.on('end', () => {
                let json = null;
                try { json = JSON.parse(raw); } catch (e) {}
                resolve({ status: res.statusCode, json });
            });
        });
        req.on('error', reject);
        if (payload !== null) req.write(payload);
        req.end();
    });
}

async function runBenchmark() {
    const memInitial = process.memoryUsage();
    console.log(`[Memory] Initial Heap: ${(memInitial.heapUsed / 1024 / 1024).toFixed(2)} MB, RSS: ${(memInitial.rss / 1024 / 1024).toFixed(2)} MB`);

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const wsEndpoint = `ws://127.0.0.1:${port}`;
    console.log(`[Server] Hardened Fortivex server running at ${wsEndpoint}\n`);

    const NUM_MATCHES = 50;
    const TOTAL_CLIENTS = NUM_MATCHES * 2; // 100 clients
    const moveLatencies = [];
    let connectedClients = [];

    try {
        // 1. Authenticate 100 guest accounts and create/join 50 rooms
        console.log(`--- STEP 1: Authenticating ${TOTAL_CLIENTS} Users & Spawning 50 Rooms ---`);
        const users = await Promise.all(Array.from({ length: TOTAL_CLIENTS }, async (_, i) => {
            const fakeIp = `10.0.${Math.floor(i / 250) + 1}.${(i % 250) + 1}`;
            const res = await apiCall(port, 'POST', '/api/auth/guest', {}, null, fakeIp);
            assert.strictEqual(res.status, 200, `Guest creation failed for client ${i}`);
            return { ...res.json.user, token: res.json.token, fakeIp, clientId: `load_c_${i}` };
        }));

        const roomCodes = await Promise.all(Array.from({ length: NUM_MATCHES }, async (_, m) => {
            const p1 = users[m * 2];
            const p2 = users[m * 2 + 1];
            const cRes = await apiCall(port, 'POST', '/api/rooms/create', {
                isPublic: false,
                settings: { mode: 'classic', gameplayMode: 'normal', timeSec: 180, walls: 10 }
            }, p1.token, p1.fakeIp);
            assert.strictEqual(cRes.status, 200);
            const code = cRes.json.room.code;

            const jRes = await apiCall(port, 'POST', '/api/rooms/join', { code }, p2.token, p2.fakeIp);
            assert.strictEqual(jRes.status, 200);
            assert.strictEqual(jRes.json.role, 2);
            return code;
        }));

        // Connect 100 authenticated WebSocket clients
        connectedClients = await Promise.all(users.map((u, i) => {
            const matchId = Math.floor(i / 2);
            const role = (i % 2) + 1;
            const roomCode = roomCodes[matchId];
            return new Promise((resolve, reject) => {
                const ws = new WebSocket(wsEndpoint, { headers: { 'X-Forwarded-For': u.fakeIp } });
                ws.on('open', () => {
                    ws.send(JSON.stringify({
                        type: 'join_room',
                        code: roomCode,
                        token: u.token,
                        clientId: u.clientId
                    }));
                });
                ws.on('message', (raw) => {
                    const msg = JSON.parse(raw);
                    if (msg.type === 'room_joined') {
                        assert.strictEqual(msg.role, role);
                        resolve({ ws, clientId: u.clientId, token: u.token, fakeIp: u.fakeIp, roomCode, role, matchId });
                    }
                });
                ws.on('error', reject);
            });
        }));

        assert.strictEqual(connectedClients.length, 100);
        console.log(`  ✅ [PASS] 100/100 Authenticated clients connected and seated into 50 rooms.\n`);

        // 2. Concurrent Authoritative Moves Simulation
        console.log(`--- STEP 2: Executing Concurrent Authoritative Moves Across 50 Matches ---`);
        const movePromises = [];
        for (let m = 0; m < NUM_MATCHES; m++) {
            const p1 = connectedClients[m * 2];
            const p2 = connectedClients[m * 2 + 1];

            const matchExecution = async () => {
                const sendMove = (client, move, expectedIndex) => {
                    return new Promise((resolve, reject) => {
                        const startTs = Date.now();
                        const timeout = setTimeout(() => reject(new Error('Move timed out')), 5000);
                        const onMsg = (raw) => {
                            const msg = JSON.parse(raw);
                            if (msg.type === 'move_broadcast' && msg.moveIndex === expectedIndex) {
                                clearTimeout(timeout);
                                client.ws.off('message', onMsg);
                                moveLatencies.push(Date.now() - startTs);
                                resolve(msg);
                            }
                        };
                        client.ws.on('message', onMsg);
                        client.ws.send(JSON.stringify({ type: 'make_move', move }));
                    });
                };

                await sendMove(p1, { type: 'move', x: 4, y: 7 }, 1);
                await sendMove(p2, { type: 'move', x: 4, y: 1 }, 2);
                await sendMove(p1, { type: 'wall', gx: 0, gy: 0, orientation: 'H' }, 3);
                await sendMove(p2, { type: 'wall', gx: 2, gy: 0, orientation: 'H' }, 4);
            };
            movePromises.push(matchExecution());
        }

        const moveStartTime = Date.now();
        await Promise.all(movePromises);
        const moveTotalTime = Date.now() - moveStartTime;
        const avgLatency = (moveLatencies.reduce((a, b) => a + b, 0) / moveLatencies.length).toFixed(2);
        moveLatencies.sort((a, b) => a - b);
        const p95Latency = moveLatencies[Math.floor(moveLatencies.length * 0.95)];

        console.log(`  ✅ [PASS] Processed ${NUM_MATCHES * 4} authoritative moves concurrently in ${moveTotalTime}ms`);
        console.log(`  📊 Average Latency: ${avgLatency} ms | P95 Latency: ${p95Latency} ms\n`);

        // 3. Reconnection Storm Simulation (30 clients abruptly disconnect and reconnect with token)
        console.log(`--- STEP 3: Reconnection Storm (30 Concurrent Disconnects & Authenticated Reconnects) ---`);
        const stormClients = connectedClients.slice(0, 30);
        for (const c of stormClients) {
            c.ws.terminate();
        }
        await new Promise(r => setTimeout(r, 80));

        const stormStart = Date.now();
        const stormResults = await Promise.all(stormClients.map(c => {
            return new Promise((resolve, reject) => {
                const wsNew = new WebSocket(wsEndpoint, { headers: { 'X-Forwarded-For': c.fakeIp } });
                wsNew.on('open', () => {
                    wsNew.send(JSON.stringify({
                        type: 'reconnect_room',
                        code: c.roomCode,
                        token: c.token,
                        clientId: c.clientId
                    }));
                });
                wsNew.on('message', (raw) => {
                    const msg = JSON.parse(raw);
                    if (msg.type === 'room_reconnected') {
                        assert.strictEqual(msg.moves.length, 4, 'Reconnected client must receive all 4 completed moves');
                        assert.strictEqual(msg.role, c.role);
                        c.ws = wsNew;
                        resolve(true);
                    }
                });
                wsNew.on('error', reject);
            });
        }));
        const stormDuration = Date.now() - stormStart;
        assert.strictEqual(stormResults.length, 30);
        console.log(`  ✅ [PASS] 30/30 Clients reconnected with token in ${stormDuration}ms (100% recovery)\n`);

        // 4. Crash Recovery & Persistence Verification
        console.log(`--- STEP 4: Crash Recovery & Active Match State Verification ---`);
        const persistedRooms = db.loadActiveRooms();
        let recoveredMatches = 0;
        for (const code of roomCodes) {
            if (persistedRooms[code] && persistedRooms[code].moves.length === 4) {
                recoveredMatches++;
            }
        }
        assert.strictEqual(recoveredMatches, NUM_MATCHES, `All ${NUM_MATCHES} active matches must be persisted with 4 moves`);
        console.log(`  ✅ [PASS] ${recoveredMatches}/${NUM_MATCHES} active matches safely persisted for crash recovery`);
    } finally {
        for (const c of connectedClients) {
            try { c.ws.close(); } catch (e) {}
        }
        await new Promise((resolve) => server.close(resolve));
    }

    const memFinal = process.memoryUsage();
    console.log(`\n[Memory] Final Heap: ${(memFinal.heapUsed / 1024 / 1024).toFixed(2)} MB, RSS: ${(memFinal.rss / 1024 / 1024).toFixed(2)} MB`);
    console.log(`[Memory] Net Heap Change: ${((memFinal.heapUsed - memInitial.heapUsed) / 1024 / 1024).toFixed(2)} MB`);

    console.log('\n====================================================');
    console.log('🎉 LOAD BENCHMARK COMPLETE: 100 CLIENTS / 50 MATCHES PASSED!');
    console.log('====================================================');
}

runBenchmark().catch((err) => {
    console.error('❌ LOAD BENCHMARK FAILED:', err);
    process.exit(1);
});
