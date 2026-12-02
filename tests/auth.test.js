/**
 * FORTIVEX — Security & Auth Hardening Test Suite (tests/auth.test.js)
 *
 * Verifies all 10 audit findings against a live HTTP + WebSocket server
 * started on a random ephemeral port.
 */

const assert = require('assert');
const http = require('http');
const crypto = require('crypto');
const { WebSocket } = require('ws');
const db = require('../db.js');
const { verifyGoogleIdToken } = require('../auth_google.js');
const { server, activeRooms, activeClients, handlePlayerForfeit } = require('../server.js');

console.log('====================================================');
console.log('🔐 FORTIVEX SECURITY & AUTH HARDENING TEST SUITE');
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

function httpRequest(port, method, reqPath, body = null, headers = {}) {
    return new Promise((resolve, reject) => {
        const payload = body !== null ? JSON.stringify(body) : null;
        const reqHeaders = { ...headers };
        if (payload !== null) {
            reqHeaders['Content-Type'] = 'application/json';
            reqHeaders['Content-Length'] = Buffer.byteLength(payload);
        }
        const req = http.request({
            hostname: '127.0.0.1',
            port,
            path: reqPath,
            method,
            headers: reqHeaders
        }, (res) => {
            let raw = '';
            res.on('data', chunk => raw += chunk);
            res.on('end', () => {
                let json = null;
                try { json = JSON.parse(raw); } catch (e) {}
                resolve({ status: res.statusCode, headers: res.headers, raw, json });
            });
        });
        req.on('error', reject);
        if (payload !== null) req.write(payload);
        req.end();
    });
}

async function run() {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const wsBase = `ws://127.0.0.1:${port}`;

    try {
        // 1. Static file allowlist & security headers
        await test('Sensitive files (/db/users.json, /db/sessions.json, /server.js, /db.js, /package.json) return 404', async () => {
            for (const p of ['/db/users.json', '/db/sessions.json', '/server.js', '/db.js', '/package.json']) {
                const res = await httpRequest(port, 'GET', p);
                assert.strictEqual(res.status, 404, `Expected 404 for ${p}, got ${res.status}`);
            }
            const ok = await httpRequest(port, 'GET', '/index.html');
            assert.strictEqual(ok.status, 200);
            assert(ok.headers['content-security-policy'], 'CSP header must be present');
            assert.strictEqual(ok.headers['x-frame-options'], 'DENY');
            assert.strictEqual(ok.headers['x-content-type-options'], 'nosniff');
            assert.strictEqual(ok.headers['referrer-policy'], 'no-referrer');
        });

        // Create two test users via /api/auth/guest
        const g1 = await httpRequest(port, 'POST', '/api/auth/guest', {});
        assert.strictEqual(g1.status, 200);
        assert(g1.json.token, 'Guest login must return top-level token');
        assert.strictEqual(g1.json.user.sessionToken, undefined, 'user object must not contain sessionToken');

        const g2 = await httpRequest(port, 'POST', '/api/auth/guest', {});
        assert.strictEqual(g2.status, 200);
        assert(g2.json.token);

        const userA = g1.json.user;
        const tokenA = g1.json.token;
        const userB = g2.json.user;
        const tokenB = g2.json.token;

        // 2. Protected endpoints return 401 without token and 403 with another user's token
        await test('Protected endpoints return 401 without a token and 403 with another user token', async () => {
            const checks = [
                ['POST', '/api/auth/custom-name', { userId: userA.id, username: 'TestName1' }],
                ['POST', '/api/user/update-avatar', { userId: userA.id, avatar: '👑' }],
                ['POST', '/api/user/update-profile', { userId: userA.id, displayName: 'NewName1' }],
                ['GET', `/api/user/matches?userId=${userA.id}`, null],
                ['GET', `/api/user/rating-history?userId=${userA.id}`, null],
                ['POST', '/api/matchmaking/join', { userId: userA.id, clientId: 'c1' }],
                ['POST', '/api/matchmaking/optin-bot', { userId: userA.id, clientId: 'c1' }],
                ['POST', '/api/rooms/create', { userId: userA.id }],
                ['POST', '/api/rooms/join', { userId: userA.id, code: 'FORT-NONEXIST' }],
                ['POST', '/api/auth/delete-account', { userId: userA.id }]
            ];

            for (const [method, p, body] of checks) {
                const unauth = await httpRequest(port, method, p, body);
                assert.strictEqual(unauth.status, 401, `${method} ${p} without token should return 401, got ${unauth.status}`);

                const wrongUser = await httpRequest(port, method, p, body, { Authorization: `Bearer ${tokenB}` });
                assert.strictEqual(wrongUser.status, 403, `${method} ${p} with User B token targeting User A should return 403, got ${wrongUser.status}`);
            }

            // /api/rooms/move without token -> 401
            const moveNoAuth = await httpRequest(port, 'POST', '/api/rooms/move', { code: 'FORT-ANY', move: { type: 'move', x: 4, y: 7 } });
            assert.strictEqual(moveNoAuth.status, 401);
        });

        // 3. Removed endpoints
        await test('record-match, ranked-result, and social endpoints no longer exist (404)', async () => {
            const r1 = await httpRequest(port, 'POST', '/api/user/record-match', { userId: userA.id, isWinner: true }, { Authorization: `Bearer ${tokenA}` });
            const r2 = await httpRequest(port, 'POST', '/api/user/ranked-result', { userId: userA.id, isWin: true }, { Authorization: `Bearer ${tokenA}` });
            const r3 = await httpRequest(port, 'POST', '/api/auth/social', { userId: userA.id, provider: 'google', providerId: '123' }, { Authorization: `Bearer ${tokenA}` });
            assert.strictEqual(r1.status, 404);
            assert.strictEqual(r2.status, 404);
            assert.strictEqual(r3.status, 404);
        });

        // 4. Create room ignores client code, hashes password, never leaks password
        let sharedRoomCode = null;
        await test('Creating a room ignores client code, does not overwrite existing room, and never persists/returns password', async () => {
            const create1 = await httpRequest(port, 'POST', '/api/rooms/create', {
                code: 'CUSTOM-123',
                password: 'my-secret-password',
                isPublic: true,
                settings: { mode: 'classic', gameplayMode: 'normal' }
            }, { Authorization: `Bearer ${tokenA}` });

            assert.strictEqual(create1.status, 200);
            assert.notStrictEqual(create1.json.room.code, 'CUSTOM-123', 'Client-chosen code must be ignored');
            assert(create1.json.room.code.startsWith('FORT-'), 'Server must generate FORT-XXXXXX code');
            assert.strictEqual(create1.json.room.hasPassword, true);
            assert.strictEqual(create1.json.room.password, undefined, 'API response must not contain plain password');
            assert.strictEqual(create1.json.room.passwordHash, undefined, 'API response must not contain passwordHash');
            sharedRoomCode = create1.json.room.code;

            // Persisted active_rooms must not contain password or passwordHash
            const persisted = db.loadActiveRooms();
            const savedRoom = persisted[sharedRoomCode];
            assert(savedRoom, 'Room must be persisted');
            assert.strictEqual(savedRoom.password, undefined, 'Persisted room must not contain plain password');
            assert.strictEqual(savedRoom.passwordHash, undefined, 'Persisted room must not contain passwordHash');

            // Attempting to create again with same client code does not overwrite sharedRoomCode
            const create2 = await httpRequest(port, 'POST', '/api/rooms/create', {
                code: sharedRoomCode,
                settings: { mode: 'classic' }
            }, { Authorization: `Bearer ${tokenB}` });
            assert.strictEqual(create2.status, 200);
            assert.notStrictEqual(create2.json.room.code, sharedRoomCode, 'Must never overwrite existing room');
        });

        // User B joins sharedRoomCode with wrong password (401) then right password (200)
        await test('Room password verification rejects wrong password and seats User B as role 2', async () => {
            const badJoin = await httpRequest(port, 'POST', '/api/rooms/join', {
                code: sharedRoomCode,
                password: 'wrong-password'
            }, { Authorization: `Bearer ${tokenB}` });
            assert.strictEqual(badJoin.status, 401);

            const goodJoin = await httpRequest(port, 'POST', '/api/rooms/join', {
                code: sharedRoomCode,
                password: 'my-secret-password'
            }, { Authorization: `Bearer ${tokenB}` });
            assert.strictEqual(goodJoin.status, 200);
            assert.strictEqual(goodJoin.json.role, 2);
        });

        // 5. POST /api/rooms/move cannot spoof player field
        await test('POST /api/rooms/move derives role from seat and cannot spoof player field', async () => {
            // User B (seat 2) tries to spoof player: 1 on P1's turn
            const spoofMove = await httpRequest(port, 'POST', '/api/rooms/move', {
                code: sharedRoomCode,
                player: 1,
                move: { type: 'move', x: 4, y: 7 }
            }, { Authorization: `Bearer ${tokenB}` });
            assert.strictEqual(spoofMove.status, 400);
            assert(spoofMove.json.reason.includes('Not your turn'), 'Should reject as P2 acting on P1 turn');

            // Unseated User C gets 403
            const g3 = await httpRequest(port, 'POST', '/api/auth/guest', {});
            const nonSeatedMove = await httpRequest(port, 'POST', '/api/rooms/move', {
                code: sharedRoomCode,
                player: 1,
                move: { type: 'move', x: 4, y: 7 }
            }, { Authorization: `Bearer ${g3.json.token}` });
            assert.strictEqual(nonSeatedMove.status, 403);
        });

        // 6. WebSocket client claiming role 1 without a valid seated token cannot make a move
        await test('WebSocket client claiming role 1 without valid seated token cannot make a move', async () => {
            await new Promise((resolve, reject) => {
                const ws = new WebSocket(wsBase);
                ws.on('open', () => {
                    ws.send(JSON.stringify({
                        type: 'join_room',
                        code: sharedRoomCode,
                        password: 'my-secret-password',
                        role: 1,
                        clientId: 'attacker_ws'
                    }));
                });
                ws.on('message', (raw) => {
                    const msg = JSON.parse(raw);
                    if (msg.type === 'room_joined') {
                        assert.strictEqual(msg.isSpectator, true, 'Unauthenticated join must be forced to spectator');
                        assert.strictEqual(msg.role, null);
                        ws.send(JSON.stringify({
                            type: 'make_move',
                            player: 1,
                            move: { type: 'move', x: 4, y: 7 }
                        }));
                    } else if (msg.type === 'move_error') {
                        assert(msg.reason.includes('Spectators cannot make moves'));
                        ws.close();
                        resolve();
                    }
                });
                ws.on('error', reject);
            });
        });

        // 7. Google OAuth: wrong audience rejected, unset GOOGLE_CLIENT_ID rejects all logins
        await test('Google OAuth rejects wrong audience and fails closed when GOOGLE_CLIENT_ID is unset', async () => {
            const fakeHeader = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'test_kid' })).toString('base64url');
            const fakePayload = Buffer.from(JSON.stringify({
                iss: 'https://accounts.google.com',
                aud: 'wrong-client-id.apps.googleusercontent.com',
                exp: Math.floor(Date.now() / 1000) + 3600,
                sub: '12345'
            })).toString('base64url');
            const fakeJwt = `${fakeHeader}.${fakePayload}.fakesig`;

            // With GOOGLE_CLIENT_ID unset
            const oldClientId = process.env.GOOGLE_CLIENT_ID;
            delete process.env.GOOGLE_CLIENT_ID;
            const resUnset = await verifyGoogleIdToken(fakeJwt);
            assert.strictEqual(resUnset.valid, false);
            assert(resUnset.error.includes('GOOGLE_CLIENT_ID'), 'Must fail closed when GOOGLE_CLIENT_ID is missing');

            // HTTP endpoint with GOOGLE_CLIENT_ID unset
            const httpRes = await httpRequest(port, 'POST', '/api/auth/google', { idToken: fakeJwt });
            assert.strictEqual(httpRes.status, 401);

            // With GOOGLE_CLIENT_ID set to a different audience
            const resWrongAud = await verifyGoogleIdToken(fakeJwt, 'expected-client-id.apps.googleusercontent.com');
            assert.strictEqual(resWrongAud.valid, false);
            assert(resWrongAud.error.includes('Audience mismatch'));

            if (oldClientId !== undefined) process.env.GOOGLE_CLIENT_ID = oldClientId;
        });

        // 8. KOTH timeout / forfeit does not award win to role 1/2 incorrectly, and saveMatch stores 4 players
        await test('KOTH timeout skips forfeited player and saveMatch records all 4 players', async () => {
            // Create 4 users and a KOTH room
            const kothUsers = [];
            for (let i = 0; i < 4; i++) {
                const g = await httpRequest(port, 'POST', '/api/auth/guest', {});
                kothUsers.push(g.json);
            }
            const kothCreate = await httpRequest(port, 'POST', '/api/rooms/create', {
                settings: { mode: 'koth', gameplayMode: 'normal', timeSec: 180, walls: 5 }
            }, { Authorization: `Bearer ${kothUsers[0].token}` });
            assert.strictEqual(kothCreate.status, 200);
            const kothCode = kothCreate.json.room.code;

            for (let i = 1; i < 4; i++) {
                const j = await httpRequest(port, 'POST', '/api/rooms/join', { code: kothCode }, { Authorization: `Bearer ${kothUsers[i].token}` });
                assert.strictEqual(j.status, 200);
                assert.strictEqual(j.json.role, i + 1);
            }

            const kothRoom = activeRooms.get(kothCode);
            assert.strictEqual(kothRoom.status, 'playing');
            assert.strictEqual(kothRoom.game.turn, 1);

            // Role 1 times out -> should NOT award win to role 2; should skip role 1 and advance turn to 2
            handlePlayerForfeit(kothRoom, 1, 'Time out (Player 1)');
            assert.strictEqual(kothRoom.status, 'playing', 'Match must continue with 3 active players');
            assert.strictEqual(kothRoom.game.winner, null);
            assert.strictEqual(kothRoom.game.turn, 2);

            // Role 2 and Role 3 forfeit -> only Role 4 remains, so Role 4 wins!
            handlePlayerForfeit(kothRoom, 2, 'Time out (Player 2)');
            assert.strictEqual(kothRoom.status, 'playing');
            handlePlayerForfeit(kothRoom, 3, 'Time out (Player 3)');
            assert.strictEqual(kothRoom.status, 'finished');
            assert.strictEqual(kothRoom.game.winner, 4, 'Last remaining player (role 4) must win');

            // Verify saved match in db.matches has all 4 players
            const savedKoth = db.matches.find(m => m.roomCode === kothCode);
            assert(savedKoth, 'KOTH match must be saved in db.matches');
            assert.strictEqual(savedKoth.players.length, 4, 'saveMatch must record all 4 players for KOTH');
        });

        // 9. /api/stats onlineCount has no hardcoded +100 offset
        await test('/api/stats onlineCount reports real connected clients with no hardcoded offset', async () => {
            activeClients.clear();
            const stats = await httpRequest(port, 'GET', '/api/stats');
            assert.strictEqual(stats.status, 200);
            assert.strictEqual(stats.json.onlineCount, 0, 'onlineCount must be 0 when no clients are connected');
        });

        // 10. Seated WS cannot make a move after seat ownership changes
        await test('Seated WebSocket cannot make a move after another user takes over seat', async () => {
            const roomRes = await httpRequest(port, 'POST', '/api/rooms/create', {
                isPublic: true,
                settings: { mode: 'classic', gameplayMode: 'normal' }
            }, { Authorization: `Bearer ${tokenA}` });
            const code = roomRes.json.room.code;
            await httpRequest(port, 'POST', '/api/rooms/join', { code }, { Authorization: `Bearer ${tokenB}` });

            await new Promise((resolve, reject) => {
                const ws = new WebSocket(wsBase);
                ws.on('open', () => {
                    ws.send(JSON.stringify({ type: 'join_room', code, token: tokenA, clientId: 'seat_owner' }));
                });
                ws.on('message', (raw) => {
                    const msg = JSON.parse(raw);
                    if (msg.type === 'room_joined') {
                        assert.strictEqual(msg.role, 1);
                        // Simulate seat 1 taken over by userB
                        activeRooms.get(code).playerUserIds[1] = userB.id;
                        ws.send(JSON.stringify({ type: 'make_move', move: { type: 'move', x: 4, y: 7 } }));
                    } else if (msg.type === 'move_error') {
                        assert(msg.reason.includes('Seat ownership changed'));
                        ws.close();
                        resolve();
                    }
                });
                ws.on('error', reject);
            });
        });

        // 11. Spectator cannot join private or passworded room without password
        await test('Spectator cannot join private or password-protected room without password', async () => {
            const privRes = await httpRequest(port, 'POST', '/api/rooms/create', {
                isPublic: false,
                settings: { mode: 'classic' }
            }, { Authorization: `Bearer ${tokenA}` });
            const privCode = privRes.json.room.code;

            await new Promise((resolve, reject) => {
                const ws = new WebSocket(wsBase);
                ws.on('open', () => {
                    ws.send(JSON.stringify({ type: 'join_room', code: privCode, isSpectator: true, clientId: 'spec1' }));
                });
                ws.on('message', (raw) => {
                    const msg = JSON.parse(raw);
                    assert.strictEqual(msg.type, 'error');
                    ws.close();
                    resolve();
                });
                ws.on('error', reject);
            });

            const pwdRes = await httpRequest(port, 'POST', '/api/rooms/create', {
                isPublic: true,
                password: 'room-secret-xyz',
                settings: { mode: 'classic' }
            }, { Authorization: `Bearer ${tokenA}` });
            const pwdCode = pwdRes.json.room.code;

            await new Promise((resolve, reject) => {
                const ws = new WebSocket(wsBase);
                ws.on('open', () => {
                    ws.send(JSON.stringify({ type: 'join_room', code: pwdCode, isSpectator: true, clientId: 'spec2' }));
                });
                ws.on('message', (raw) => {
                    const msg = JSON.parse(raw);
                    assert.strictEqual(msg.type, 'error');
                    ws.close();
                    resolve();
                });
                ws.on('error', reject);
            });
        });

        // 12. Deleting an account invalidates all of its sessions (old token returns 401)
        await test('Deleting an account invalidates all of its sessions and old token returns 401', async () => {
            const gDel = await httpRequest(port, 'POST', '/api/auth/guest', {});
            const delToken = gDel.json.token;

            const delRes = await httpRequest(port, 'POST', '/api/auth/delete-account', {}, { Authorization: `Bearer ${delToken}` });
            assert.strictEqual(delRes.status, 200);

            const afterDel = await httpRequest(port, 'POST', '/api/user/update-avatar', { avatar: '👑' }, { Authorization: `Bearer ${delToken}` });
            assert.strictEqual(afterDel.status, 401, 'Deleted account token must return 401');
        });

        // 13. sessionToken is never present in any API response except top-level token on login
        await test('sessionToken is never leaked inside user/profile/leaderboard API responses', async () => {
            const gCheck = await httpRequest(port, 'POST', '/api/auth/guest', {});
            const t = gCheck.json.token;
            const uId = gCheck.json.user.id;

            assert.strictEqual(gCheck.raw.includes('sessionToken'), false);

            const prof = await httpRequest(port, 'GET', `/api/user/profile?userId=${uId}`, null, { Authorization: `Bearer ${t}` });
            assert.strictEqual(prof.status, 200);
            assert.strictEqual(prof.raw.includes('sessionToken'), false);

            const av = await httpRequest(port, 'POST', '/api/user/update-avatar', { avatar: '👑' }, { Authorization: `Bearer ${t}` });
            assert.strictEqual(av.status, 200);
            assert.strictEqual(av.raw.includes('sessionToken'), false);

            const lb = await httpRequest(port, 'GET', '/api/leaderboard');
            assert.strictEqual(lb.status, 200);
            assert.strictEqual(lb.raw.includes('sessionToken'), false);
        });

        // 14. Host cannot join own room and can close waiting room via /api/rooms/close
        await test('Host cannot join own room (403) and /api/rooms/close removes waiting room', async () => {
            const createRes = await httpRequest(port, 'POST', '/api/rooms/create', {
                isPublic: true,
                settings: { mode: 'classic' }
            }, { Authorization: `Bearer ${tokenA}` });
            assert.strictEqual(createRes.status, 200);
            const code = createRes.json.room.code;

            const selfJoin = await httpRequest(port, 'POST', '/api/rooms/join', { code }, { Authorization: `Bearer ${tokenA}` });
            assert.strictEqual(selfJoin.status, 403, 'Host must not be allowed to join own room');

            const closeRes = await httpRequest(port, 'POST', '/api/rooms/close', { code }, { Authorization: `Bearer ${tokenA}` });
            assert.strictEqual(closeRes.status, 200);
            assert.strictEqual(activeRooms.has(code), false, 'Closed waiting room must be removed from activeRooms');
        });
    } finally {
        await new Promise(resolve => server.close(resolve));
    }

    console.log('====================================================');
    console.log(`Auth & Security Hardening tests: Passed: ${passed}, Failed: ${failed}`);
    console.log('====================================================');

    if (failed > 0) {
        process.exit(1);
    }
}

run().catch(err => {
    console.error('Fatal test error:', err);
    process.exit(1);
});
