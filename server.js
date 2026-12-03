/**
 * FORTIVEX — Real-Time Server-Authoritative Cloud Multiplayer & WebSocket Server (server.js)
 * 
 * Features:
 *   - Real-time WebSockets (ws) + transparent HTTP fallback
 *   - Server-Authoritative Game State Engine (validates every move before state updates)
 *   - Centralized Sequential Identity System (noob10001+)
 *   - 100 Persistent Logical AI Profiles in Database (noob10001 - noob10100)
 *   - Public Custom Room Browser with real-time discovery and filters
 *   - Ranked Matchmaking with +30 Win / -30 Loss Elo rating updates
 *   - Automatic AI Pool Fallback from the 100-bot database
 *   - Human-only chat (AI automatic chat strictly disabled)
 *   - Full Match Replay archiving and Live Spectator broadcasting
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const url = require('url');
const crypto = require('crypto');
const { WebSocketServer, WebSocket } = require('ws');

const BarricadeGame = require('./game.js');
const BarricadeAI = require('./ai.js');
const db = require('./db.js');
const { AI_PROFILES, getAiProfileForRating } = require('./ai_profiles.js');
const { FORTIVEX_RANKS, getRankBadgeSvg, getRankForRating } = require('./ranks.js');
const { verifyGoogleIdToken } = require('./auth_google.js');

const PORT = process.env.PORT || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const DIR = __dirname;

if (!process.env.GOOGLE_CLIENT_ID) {
    console.warn('[SECURITY WARNING] GOOGLE_CLIENT_ID is not set. All Google OAuth logins will be rejected (fail-closed).');
}

function extractBearerToken(req) {
    if (!req || !req.headers) return null;
    const authHeader = req.headers['authorization'];
    if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
        return authHeader.slice(7).trim() || null;
    }
    return null;
}

function authenticate(req) {
    const token = extractBearerToken(req);
    if (!token) return null;
    return db.validateSessionToken(token);
}

function sanitizeUser(user, isOwner = false) {
    if (!user) return null;
    const clone = { ...user };
    delete clone.sessionToken;
    if (!isOwner) {
        delete clone.email;
        delete clone.social;
    }
    return clone;
}

function sanitizeProfile(profile, isOwner = false) {
    if (!profile) return null;
    const clone = { ...profile };
    delete clone.sessionToken;
    if (!isOwner) {
        delete clone.email;
        delete clone.social;
    }
    return clone;
}

// Prune expired sessions every 5 minutes
setInterval(() => {
    try {
        db.pruneExpiredSessions();
    } catch (e) {
        console.error('Error pruning sessions:', e);
    }
}, 5 * 60 * 1000).unref();

const MIME_TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.ico': 'image/x-icon'
};

// Strict static file allowlist — never expose server source, db/, tests/, or config files
const STATIC_ALLOWLIST = new Set([
    '/index.html',
    '/bootstrap.js',
    '/game.js',
    '/ui.js',
    '/ai.js',
    '/audio.js',
    '/ranks.js',
    '/styles.css',
    '/manifest.json',
    '/sw.js',
    '/privacy.html'
]);

const DEFAULT_ALLOWED_ORIGINS = [
    'http://localhost',
    'https://localhost',
    'capacitor://localhost',
    'http://localhost:3000',
    'http://127.0.0.1:3000',
    'https://fortivex.onrender.com',
    'https://appassets.androidplatform.net',
    'file://'
];

const ENV_ALLOWED_ORIGINS = process.env.ALLOWED_ORIGINS
    ? process.env.ALLOWED_ORIGINS.split(',').map(s => s.trim()).filter(Boolean)
    : [];

function getAllowedCorsOrigin(req) {
    if (!req || !req.headers) return null;
    const origin = req.headers.origin;
    if (!origin) return null;

    const host = req.headers.host;
    if (host && (origin === `http://${host}` || origin === `https://${host}`)) {
        return origin;
    }

    if (ENV_ALLOWED_ORIGINS.length > 0) {
        return ENV_ALLOWED_ORIGINS.includes(origin) ? origin : null;
    }

    return DEFAULT_ALLOWED_ORIGINS.includes(origin) ? origin : null;
}

const CSP_POLICY = [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self' data:",
    "connect-src 'self' ws: wss: https://fortivex.onrender.com wss://fortivex.onrender.com",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "object-src 'none'"
].join('; ');

function getSecurityHeaders(req, extraHeaders = {}) {
    const headers = {
        'Content-Security-Policy': CSP_POLICY,
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
        'Referrer-Policy': 'no-referrer',
        ...extraHeaders
    };
    const allowedOrigin = getAllowedCorsOrigin(req);
    if (allowedOrigin) {
        headers['Access-Control-Allow-Origin'] = allowedOrigin;
        headers['Vary'] = 'Origin';
        headers['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS';
        headers['Access-Control-Allow-Headers'] = 'Content-Type, Authorization';
    }
    return headers;
}

// ==========================================
// REAL-TIME STATE ENGINE: CLIENTS & ROOMS
// ==========================================
const activeClients = new Map();  // clientId -> { lastSeen, ip, username, status, roomCode, ws }
const activeRooms = new Map();    // roomCode -> Room Object
const roomSockets = new Map();    // roomCode -> Set of { ws, clientId, username, role, isSpectator }

// Ranked Matchmaking Queue
const rankedQueue = [];           // Array of { clientId, userId, username, rating, mode, gameplayMode, breakCost, joinedAt, canOptInBot }
const matchedPairs = new Map();   // clientId -> match payload

// In-Memory IP Rate Limiter (Supports X-Forwarded-For only when TRUST_PROXY=1)
const ipRequestCounts = new Map();

function getClientIp(req) {
    if (process.env.TRUST_PROXY === '1' && req && req.headers && req.headers['x-forwarded-for']) {
        const forwarded = String(req.headers['x-forwarded-for']).split(',')[0].trim();
        if (forwarded) return forwarded;
    }
    return (req && req.socket && req.socket.remoteAddress) || 'unknown';
}

function checkRateLimit(ip, bucket = 'api', maxPerMin = 240) {
    const key = `${bucket}:${ip}`;
    const now = Date.now();
    let record = ipRequestCounts.get(key);
    if (!record || now - record.resetTime > 60000) {
        record = { count: 1, resetTime: now };
        ipRequestCounts.set(key, record);
        return true;
    }
    record.count++;
    return record.count <= maxPerMin;
}

// Input Validation & Sanitization Helpers
const ALLOWED_AVATARS = new Set(['💎', '👑', '⚡', '🛡️', '⚔️', '🎯', '🦁', '🐺', '🐲', '🚀', '🕹️', '🌟', '🤖', '🔥', '🏰', '♟️']);
const ALLOWED_COUNTRIES = new Set(['India', 'United States', 'United Kingdom', 'Canada', 'Germany', 'France', 'Japan', 'South Korea', 'Australia', 'Brazil', 'Spain', 'International']);

function stripControlChars(str, maxLen = 120) {
    if (typeof str !== 'string') return '';
    return str.replace(/[\x00-\x1F\x7F]/g, '').trim().slice(0, maxLen);
}

function clampInt(val, defaultVal, min, max) {
    const n = parseInt(val, 10);
    if (!Number.isFinite(n)) return defaultVal;
    return Math.min(max, Math.max(min, n));
}

function sanitizeRoomSettings(raw = {}) {
    const mode = raw && raw.mode === 'koth' ? 'koth' : 'classic';
    const gameplayMode = raw && raw.gameplayMode === 'breaking' ? 'breaking' : 'normal';
    const rawBreak = clampInt(raw && raw.breakCost, 5, 3, 7);
    const breakCost = gameplayMode === 'breaking' ? ([3, 5, 7].includes(rawBreak) ? rawBreak : 5) : 0;
    const defaultWalls = mode === 'koth' ? 5 : 10;
    const walls = clampInt(raw && raw.walls, defaultWalls, 1, 20);
    const timeSec = clampInt(raw && raw.timeSec, 180, 30, 1800);
    return {
        mode,
        gameplayMode,
        breakCost,
        walls,
        timeSec,
        isRanked: !!(raw && raw.isRanked)
    };
}

// Clean inactive sessions, rate-limit entries & flag bot opt-in eligibility
setInterval(() => {
    const now = Date.now();

    // 1. Clean stale clients (20s timeout)
    for (const [id, c] of activeClients.entries()) {
        if (now - c.lastSeen > 20000) {
            activeClients.delete(id);
        }
    }

    // 2. Clean stale rooms (waiting rooms expire after 2 min; playing rooms after 15 min)
    for (const [code, r] of activeRooms.entries()) {
        const maxIdleMs = (r.status === 'waiting') ? (2 * 60 * 1000) : (15 * 60 * 1000);
        if (now - r.lastUpdate > maxIdleMs) {
            activeRooms.delete(code);
            roomSockets.delete(code);
            db.removeActiveRoom(code);
        }
    }

    // 3. Prune expired IP rate-limit records
    for (const [key, record] of ipRequestCounts.entries()) {
        if (now - record.resetTime > 60000) {
            ipRequestCounts.delete(key);
        }
    }

    // 4. Human-First Ranked Matchmaking:
    for (const item of rankedQueue) {
        if (now - item.joinedAt >= 15000) {
            item.canOptInBot = true;
        }
    }
}, 2000).unref();

const ROOM_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

function generateRoomCode(prefix = 'FORT-') {
    let code = '';
    do {
        let suffix = '';
        for (let i = 0; i < 6; i++) {
            suffix += ROOM_CODE_ALPHABET[crypto.randomInt(0, ROOM_CODE_ALPHABET.length)];
        }
        code = prefix + suffix;
    } while (activeRooms.has(code));
    return code;
}

function hashRoomPassword(password) {
    if (!password) return null;
    const salt = crypto.randomBytes(16).toString('hex');
    const derived = crypto.scryptSync(String(password), salt, 32).toString('hex');
    return `${salt}:${derived}`;
}

function verifyRoomPassword(password, storedHash) {
    if (!storedHash) return true;
    if (!password || typeof password !== 'string') return false;
    const parts = String(storedHash).split(':');
    if (parts.length !== 2) return false;
    const [salt, hashHex] = parts;
    try {
        const derived = crypto.scryptSync(password, salt, 32);
        const storedBuf = Buffer.from(hashHex, 'hex');
        if (derived.length !== storedBuf.length) return false;
        return crypto.timingSafeEqual(derived, storedBuf);
    } catch (e) {
        return false;
    }
}

function getSeatForUser(room, userId) {
    if (!room || !userId || !room.playerUserIds) return null;
    for (let p = 1; p <= room.maxPlayers; p++) {
        if (room.playerUserIds[p] === userId) return p;
    }
    return null;
}

function getEffectiveTimers(room, now = Date.now()) {
    const out = { ...(room.timers || {}) };
    if (room.status === 'playing' && room.game && !room.game.winner && room.turnStartedAt) {
        const turn = room.game.turn;
        if (out[turn] !== undefined) {
            const elapsedSec = Math.max(0, (now - room.turnStartedAt) / 1000);
            out[turn] = Math.max(0, Math.round(out[turn] - elapsedSec));
        }
    }
    return out;
}

function advanceTurnPastForfeited(room) {
    if (!room || !room.game || !room.forfeitedRoles || room.forfeitedRoles.size === 0) return;
    let guard = 0;
    while (room.forfeitedRoles.has(room.game.turn) && guard < room.maxPlayers) {
        room.game.turn = (room.game.turn % room.maxPlayers) + 1;
        guard++;
    }
}

/**
 * Handles timeout or disconnect abandonment for both 2-player Classic/Breaking
 * and 4-player King of the Hill (KOTH).
 * In 4-player KOTH: forfeited player is eliminated and their turns are skipped;
 * when only 1 active player remains, that player wins immediately.
 */
function handlePlayerForfeit(room, forfeitedRole, reason) {
    if (!room || room.status === 'finished' || !room.game || room.game.winner) return;

    if (!room.forfeitedRoles) room.forfeitedRoles = new Set();
    room.forfeitedRoles.add(forfeitedRole);
    if (room.disconnectGraces) {
        delete room.disconnectGraces[forfeitedRole];
    }

    const activeRoles = [];
    for (let p = 1; p <= room.maxPlayers; p++) {
        if (!room.forfeitedRoles.has(p)) {
            activeRoles.push(p);
        }
    }

    if (activeRoles.length <= 1) {
        const winnerRole = activeRoles.length === 1 ? activeRoles[0] : (forfeitedRole === 1 ? 2 : 1);
        finalizeRoomMatch(room, winnerRole, reason);
        return;
    }

    // Multiple players remain (e.g. 4-player KOTH): skip forfeited player's turns
    if (room.game.turn === forfeitedRole) {
        room.game.turn = (room.game.turn % room.maxPlayers) + 1;
        advanceTurnPastForfeited(room);
        room.turnStartedAt = Date.now();
    }
    room.lastUpdate = Date.now();

    broadcastToRoom(room.code, {
        type: 'player_forfeited',
        roomCode: room.code,
        role: forfeitedRole,
        nextTurn: room.game.turn,
        timers: getEffectiveTimers(room),
        reason
    });
}

// ==========================================
// SERVER-AUTHORITATIVE DEADLINE TURN CLOCKS & GRACE TIMER (1s LOOP)
// ==========================================
setInterval(() => {
    const now = Date.now();
    for (const [code, room] of activeRooms.entries()) {
        if (room.status !== 'playing' || !room.game || room.game.winner) continue;

        // 1. Deadline-based clock check for current turn
        const currentTurn = room.game.turn;
        if (room.timers && room.timers[currentTurn] !== undefined && room.turnStartedAt) {
            const elapsedSec = (now - room.turnStartedAt) / 1000;
            const remaining = room.timers[currentTurn] - elapsedSec;

            if (remaining <= 0) {
                room.timers[currentTurn] = 0;
                handlePlayerForfeit(room, currentTurn, `Time out (Player ${currentTurn} ran out of time)`);
                continue;
            }
        }

        // 2. Disconnect Grace Period Check (45s grace period per role)
        if (room.disconnectGraces) {
            for (const [roleStr, grace] of Object.entries(room.disconnectGraces)) {
                if (grace && now >= grace.expiresAt) {
                    const disconnectedRole = parseInt(roleStr, 10);
                    handlePlayerForfeit(room, disconnectedRole, `Player ${disconnectedRole} disconnected (Abandonment timeout)`);
                    if (room.status === 'finished') break;
                }
            }
        }
    }
}, 1000).unref();

function createServerRoom({
    code,
    title = null,
    isPublic = true,
    password = null,
    hostName,
    hostUserId = null,
    hostRating = 1200,
    settings = {},
    p1,
    p2 = null,
    isBotMatch = false,
    botProfile = null
}) {
    if (activeRooms.has(code)) {
        throw new Error(`Room code collision: ${code}`);
    }

    const mode = settings.mode || 'classic';
    const maxPlayers = mode === 'koth' ? 4 : 2;
    const isTurnTimer = (mode === 'koth');
    const initialTime = settings.timeSec || (isTurnTimer ? 30 : 180);

    const game = new BarricadeGame({
        gameMode: mode,
        gameplayMode: settings.gameplayMode || 'normal',
        breakCost: (settings.gameplayMode === 'breaking') ? (settings.breakCost || 5) : 0,
        initialWalls: settings.walls || (mode === 'koth' ? 5 : 10),
        timeControl: { initialSec: initialTime, incrementSec: isTurnTimer ? 0 : 2, isTurnTimer }
    });

    const now = Date.now();
    const room = {
        code,
        title: title || `${hostName}'s Arena`,
        isPublic: isPublic !== false,
        passwordHash: hashRoomPassword(password),
        hasPassword: !!password,
        hostName,
        hostUserId,
        hostRating: hostRating || 1200,
        settings,
        maxPlayers,
        p1: p1 || hostName,
        p2: p2,
        p3: null,
        p4: null,
        playerUserIds: { 1: hostUserId, 2: null, 3: null, 4: null },
        status: p2 ? 'playing' : 'waiting',
        game,
        moves: [],
        createdAt: now,
        lastUpdate: now,
        turnStartedAt: p2 ? now : null,
        isRanked: !!settings.isRanked,
        isBotMatch,
        botProfile,
        spectators: 0,
        timers: { 1: initialTime, 2: initialTime, 3: initialTime, 4: initialTime },
        forfeitedRoles: new Set(),
        disconnectGraces: {}
    };

    activeRooms.set(code, room);
    if (!roomSockets.has(code)) {
        roomSockets.set(code, new Set());
    }

    // Persist active room state for crash recovery
    db.persistActiveRoom(code, serializeRoomForPersistence(room));

    return room;
}

function serializeRoomForPersistence(room) {
    if (!room) return null;
    return {
        code: room.code,
        title: room.title,
        isPublic: room.isPublic,
        hasPassword: !!room.hasPassword,
        hostName: room.hostName,
        hostUserId: room.hostUserId,
        hostRating: room.hostRating,
        settings: room.settings,
        maxPlayers: room.maxPlayers,
        p1: room.p1,
        p2: room.p2,
        p3: room.p3,
        p4: room.p4,
        playerUserIds: room.playerUserIds,
        status: room.status,
        moves: room.moves,
        createdAt: room.createdAt,
        lastUpdate: room.lastUpdate,
        turnStartedAt: room.turnStartedAt,
        isRanked: room.isRanked,
        isBotMatch: room.isBotMatch,
        botProfile: room.botProfile,
        spectators: room.spectators || 0,
        timers: room.timers,
        forfeitedRoles: room.forfeitedRoles ? Array.from(room.forfeitedRoles) : [],
        gameState: room.game ? room.game.serialize() : null
    };
}

function restoreActiveRoomsFromPersistence() {
    try {
        const persisted = db.loadActiveRooms();
        const codes = Object.keys(persisted);
        if (codes.length > 0) {
            console.log(`[Fortivex Recovery] Restoring ${codes.length} active rooms from persistent storage...`);
            for (const code of codes) {
                const r = persisted[code];
                if (!r || (r.status !== 'playing' && r.status !== 'waiting')) continue;

                const restoredMode = r.settings?.mode || 'classic';
                const restoredIsTurnTimer = (restoredMode === 'koth');
                const game = r.gameState
                    ? BarricadeGame.deserialize(r.gameState)
                    : new BarricadeGame({
                        gameMode: restoredMode,
                        gameplayMode: r.settings?.gameplayMode || 'normal',
                        breakCost: (r.settings?.gameplayMode === 'breaking') ? (r.settings?.breakCost || 5) : 0,
                        initialWalls: r.settings?.walls || (restoredMode === 'koth' ? 5 : 10),
                        timeControl: {
                            initialSec: r.settings?.timeSec || (restoredIsTurnTimer ? 30 : 180),
                            incrementSec: restoredIsTurnTimer ? 0 : 2,
                            isTurnTimer: restoredIsTurnTimer
                        }
                    });

                const restoredRoom = {
                    ...r,
                    game,
                    forfeitedRoles: new Set(Array.isArray(r.forfeitedRoles) ? r.forfeitedRoles : []),
                    disconnectGraces: {}
                };

                activeRooms.set(code, restoredRoom);
                if (!roomSockets.has(code)) {
                    roomSockets.set(code, new Set());
                }
            }
        }
    } catch (e) {
        console.error('[Fortivex Recovery] Error restoring active rooms:', e);
    }
}
restoreActiveRoomsFromPersistence();

function broadcastToRoom(roomCode, message, excludeWs = null) {
    const sockets = roomSockets.get(roomCode);
    if (!sockets) return;
    const payload = JSON.stringify(message);
    for (const client of sockets) {
        if (client.ws !== excludeWs && client.ws.readyState === WebSocket.OPEN) {
            try {
                client.ws.send(payload);
            } catch (e) {
                console.error('Error sending WS message:', e);
            }
        }
    }
}

function parseJsonBody(req, callback) {
    let body = '';
    let aborted = false;
    req.on('error', () => { aborted = true; });
    req.on('data', chunk => {
        if (aborted) return;
        body += chunk;
        if (body.length > 1e6) {
            aborted = true;
            req.destroy();
        }
    });
    req.on('end', () => {
        if (aborted) return;
        let data;
        try {
            data = body ? JSON.parse(body) : {};
        } catch (e) {
            try {
                callback(e);
            } catch (cbErr) {
                console.error('Unhandled error in JSON error callback:', cbErr);
            }
            return;
        }
        try {
            const maybePromise = callback(null, data);
            if (maybePromise && typeof maybePromise.catch === 'function') {
                maybePromise.catch(err => console.error('Unhandled async route error:', err));
            }
        } catch (cbErr) {
            console.error('Unhandled sync route error:', cbErr);
        }
    });
}

function sendJson(res, statusCode, data) {
    res.writeHead(statusCode, getSecurityHeaders(res._req, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-cache, no-store, must-revalidate, max-age=0',
        'Pragma': 'no-cache',
        'Expires': '0'
    }));
    res.end(JSON.stringify(data));
}

function serializeRoom(room) {
    return {
        code: room.code,
        title: room.title,
        isPublic: room.isPublic,
        hasPassword: !!room.hasPassword,
        hostName: room.hostName,
        hostRating: room.hostRating,
        settings: room.settings,
        maxPlayers: room.maxPlayers,
        currentPlayers: (room.p1 ? 1 : 0) + (room.p2 ? 1 : 0) + (room.p3 ? 1 : 0) + (room.p4 ? 1 : 0),
        p1: room.p1,
        p2: room.p2,
        p3: room.p3,
        p4: room.p4,
        status: room.status,
        totalMoves: room.moves.length
    };
}

// ==========================================
// HTTP SERVER & REST API
// ==========================================
const server = http.createServer((req, res) => {
    res._req = req;
    const clientIp = getClientIp(req);
    const parsedUrl = url.parse(req.url, true);
    const reqPath = parsedUrl.pathname;

    // Rate Limiting Protection (stricter limit on auth endpoints)
    if (!checkRateLimit(clientIp, 'api', 240)) {
        return sendJson(res, 429, { error: 'Rate limit exceeded. Please wait a moment.' });
    }
    if (reqPath.startsWith('/api/auth/') && !checkRateLimit(clientIp, 'auth', 20)) {
        return sendJson(res, 429, { error: 'Too many authentication requests. Please wait a minute.' });
    }

    if (req.method === 'OPTIONS') {
        res.writeHead(204, getSecurityHeaders(req));
        res.end();
        return;
    }

    // Health Endpoint for Cloud Deployment & Monitoring
    if (req.method === 'GET' && reqPath === '/health') {
        return sendJson(res, 200, {
            status: 'healthy',
            uptime: Math.round(process.uptime()),
            memory: process.memoryUsage().rss,
            activeRooms: activeRooms.size,
            activeClients: activeClients.size,
            timestamp: Date.now()
        });
    }

    // 1. Centralized Identity: Guest Creation
    if (req.method === 'POST' && reqPath === '/api/auth/guest') {
        parseJsonBody(req, (err, data) => {
            const user = db.createGuestUser();
            const token = user.sessionToken;
            sendJson(res, 200, { success: true, user: sanitizeUser(user, true), token });
        });
        return;
    }

    // 1b. Google Play Data Safety & Account Deletion Compliance
    if (req.method === 'POST' && reqPath === '/api/auth/delete-account') {
        const authUser = authenticate(req);
        if (!authUser) return sendJson(res, 401, { success: false, reason: 'Authentication required' });
        parseJsonBody(req, (err, data) => {
            if (err) return sendJson(res, 400, { success: false, reason: 'Invalid JSON body' });
            if (data && data.userId && data.userId !== authUser.id) {
                return sendJson(res, 403, { success: false, reason: 'Forbidden: cannot delete another user account' });
            }
            for (let i = rankedQueue.length - 1; i >= 0; i--) {
                if (rankedQueue[i].userId === authUser.id) {
                    rankedQueue.splice(i, 1);
                }
            }
            const result = db.deleteUserAccount(authUser.id);
            sendJson(res, result.success ? 200 : 404, result);
        });
        return;
    }

    // 2. Centralized Identity: Claim Custom Username
    if (req.method === 'POST' && reqPath === '/api/auth/custom-name') {
        const authUser = authenticate(req);
        if (!authUser) return sendJson(res, 401, { success: false, reason: 'Authentication required' });
        parseJsonBody(req, (err, data) => {
            if (err || !data.username) {
                return sendJson(res, 400, { success: false, reason: 'Missing username' });
            }
            if (data.userId && data.userId !== authUser.id) {
                return sendJson(res, 403, { success: false, reason: 'Forbidden: cannot modify another user' });
            }
            const result = db.claimCustomUsername(authUser.id, data.username);
            if (result.user) result.user = sanitizeUser(result.user, true);
            sendJson(res, result.success ? 200 : 400, result);
        });
        return;
    }

    // 3. Genuine Google OAuth 2.0 Token Verification & Account Binding
    if (req.method === 'POST' && reqPath === '/api/auth/google') {
        const authUser = authenticate(req);
        parseJsonBody(req, async (err, data) => {
            const idToken = (data && (data.idToken || data.credential || data.token));
            if (!idToken) {
                return sendJson(res, 400, { success: false, reason: 'Missing Google ID token' });
            }
            try {
                const verification = await verifyGoogleIdToken(idToken);
                if (!verification.valid) {
                    return sendJson(res, 401, { success: false, reason: verification.error || 'Invalid Google token' });
                }

                const { googleId, email, name, avatar } = verification.user;
                let user = db.getUserBySocial('google', googleId);
                if (!user && authUser) {
                    user = db.bindSocialAccount(authUser.id, 'google', googleId, email, name);
                }
                if (!user) {
                    user = db.createGuestUser();
                    user = db.bindSocialAccount(user.id, 'google', googleId, email, name);
                }

                if (avatar && (!user.avatar || user.avatar === '💎')) {
                    user.avatar = avatar;
                }

                const sessionToken = db.createSession(user.id);
                db.saveUsers();

                return sendJson(res, 200, {
                    success: true,
                    user: sanitizeUser(user, true),
                    token: sessionToken
                });
            } catch (authErr) {
                return sendJson(res, 500, { success: false, reason: 'Authentication verification failed: ' + authErr.message });
            }
        });
        return;
    }

    // 3b. Centralized Logout & Session Revocation
    if (req.method === 'POST' && reqPath === '/api/auth/logout') {
        parseJsonBody(req, (err, data) => {
            const token = extractBearerToken(req) || (data && data.token) || null;
            if (token) {
                db.invalidateSessionToken(token);
            }
            sendJson(res, 200, { success: true });
        });
        return;
    }

    // 4. User Profile & Stats Bundle (Public read-only, strips private fields for non-owners)
    if (req.method === 'GET' && reqPath === '/api/user/profile') {
        const authUser = authenticate(req);
        const userId = parsedUrl.query.userId || parsedUrl.query.username || (authUser ? authUser.id : null);
        const profile = db.getUserProfileData(userId);
        if (!profile) return sendJson(res, 404, { success: false, reason: 'User not found' });
        const isOwner = !!(authUser && authUser.id === profile.id);
        sendJson(res, 200, {
            success: true,
            profile: sanitizeProfile(profile, isOwner),
            user: {
                id: profile.id,
                username: profile.username,
                displayName: profile.displayName,
                avatar: profile.avatar,
                rating: profile.rating,
                streak: profile.mainStats.currentWinningStreak,
                isGuest: profile.isGuest
            },
            recentMatches: profile.recentMatches ? profile.recentMatches.matches : []
        });
        return;
    }

    // 4b. Update Profile Avatar
    if (req.method === 'POST' && reqPath === '/api/user/update-avatar') {
        const authUser = authenticate(req);
        if (!authUser) return sendJson(res, 401, { success: false, reason: 'Authentication required' });
        parseJsonBody(req, (err, data) => {
            if (err || !data.avatar) {
                return sendJson(res, 400, { success: false, reason: 'Missing avatar' });
            }
            if (data.userId && data.userId !== authUser.id) {
                return sendJson(res, 403, { success: false, reason: 'Forbidden: cannot modify another user' });
            }
            if (!ALLOWED_AVATARS.has(data.avatar)) {
                return sendJson(res, 400, { success: false, reason: 'Invalid avatar selection' });
            }
            const result = db.updateAvatar(authUser.id, data.avatar);
            if (result.user) result.user = sanitizeUser(result.user, true);
            sendJson(res, result.success ? 200 : 400, result);
        });
        return;
    }

    // 4c. Paginated Match History (Authenticated owner only)
    if (req.method === 'GET' && reqPath === '/api/user/matches') {
        const authUser = authenticate(req);
        if (!authUser) return sendJson(res, 401, { success: false, reason: 'Authentication required' });
        if ((parsedUrl.query.userId && parsedUrl.query.userId !== authUser.id) ||
            (parsedUrl.query.username && parsedUrl.query.username.toLowerCase() !== authUser.username.toLowerCase())) {
            return sendJson(res, 403, { success: false, reason: 'Forbidden: cannot access another user match history' });
        }
        const page = clampInt(parsedUrl.query.page, 1, 1, 1000);
        const limit = clampInt(parsedUrl.query.limit, 10, 1, 50);
        const filter = ['all', 'ranked', 'casual', 'koth'].includes(parsedUrl.query.filter) ? parsedUrl.query.filter : 'all';
        const history = db.getUserMatchHistory(authUser.id, page, limit, filter);
        sendJson(res, 200, { success: true, ...history });
        return;
    }

    // 4d. Rating Progression History Points (Authenticated owner only)
    if (req.method === 'GET' && reqPath === '/api/user/rating-history') {
        const authUser = authenticate(req);
        if (!authUser) return sendJson(res, 401, { success: false, reason: 'Authentication required' });
        if ((parsedUrl.query.userId && parsedUrl.query.userId !== authUser.id) ||
            (parsedUrl.query.username && parsedUrl.query.username.toLowerCase() !== authUser.username.toLowerCase())) {
            return sendJson(res, 403, { success: false, reason: 'Forbidden: cannot access another user rating history' });
        }
        const period = parsedUrl.query.period || 'all'; // '7d', '30d', 'all'
        const history = db.getRatingHistory(authUser.id, period);
        sendJson(res, 200, { success: true, history });
        return;
    }

    // 4f. Fetch Match Replay
    if (req.method === 'GET' && reqPath === '/api/replay') {
        const matchId = parsedUrl.query.matchId;
        if (!matchId) return sendJson(res, 400, { success: false, reason: 'Missing matchId' });
        const replay = db.getReplay(matchId);
        if (!replay) return sendJson(res, 404, { success: false, reason: 'Replay not found' });
        sendJson(res, 200, { success: true, replay });
        return;
    }

    // 4g. Centralized Competitive Ranks
    if (req.method === 'GET' && reqPath === '/api/ranks') {
        sendJson(res, 200, { success: true, ranks: FORTIVEX_RANKS });
        return;
    }

    // 4h. Update Profile (Avatar, Display Name, Country)
    if (req.method === 'POST' && reqPath === '/api/user/update-profile') {
        const authUser = authenticate(req);
        if (!authUser) return sendJson(res, 401, { success: false, reason: 'Authentication required' });
        parseJsonBody(req, (err, data) => {
            if (err) return sendJson(res, 400, { success: false, reason: 'Invalid JSON body' });
            if (data.userId && data.userId !== authUser.id) {
                return sendJson(res, 403, { success: false, reason: 'Forbidden: cannot modify another user' });
            }
            const user = db.getUser(authUser.id);
            if (!user) return sendJson(res, 404, { success: false, reason: 'User not found' });
            if (data.avatar) {
                if (!ALLOWED_AVATARS.has(data.avatar)) {
                    return sendJson(res, 400, { success: false, reason: 'Invalid avatar selection' });
                }
                user.avatar = data.avatar;
            }
            if (data.country) {
                const c = stripControlChars(String(data.country), 32);
                if (!ALLOWED_COUNTRIES.has(c) && !/^[A-Z]{2}$/.test(c)) {
                    return sendJson(res, 400, { success: false, reason: 'Invalid country value' });
                }
                user.country = c;
            }
            if (data.displayName !== undefined) {
                const clean = stripControlChars(String(data.displayName), 15);
                if (clean.length < 3 || !/^[a-zA-Z0-9 _-]+$/.test(clean)) {
                    return sendJson(res, 400, { success: false, reason: 'Display name must be 3-15 alphanumeric characters' });
                }
                if (!db.isUsernameTaken(clean, user.id)) {
                    user.displayName = clean;
                }
            }
            db.saveUsers();
            sendJson(res, 200, { success: true, user: sanitizeUser(user, true) });
        });
        return;
    }

    // 5. Global Leaderboard
    if (req.method === 'GET' && reqPath === '/api/leaderboard') {
        const leaderboard = db.getLeaderboard(25);
        sendJson(res, 200, { success: true, leaderboard });
        return;
    }

    // 6. Platform Statistics (Real connected clients only — bots excluded)
    if (req.method === 'POST' && reqPath === '/api/heartbeat') {
        parseJsonBody(req, (err, data) => {
            const clientId = stripControlChars(String((data && data.clientId) || clientIp), 64) || clientIp;
            activeClients.set(clientId, {
                lastSeen: Date.now(),
                ip: clientIp,
                username: stripControlChars(String((data && data.username) || 'Guest'), 24) || 'Guest',
                status: ['lobby', 'game', 'queue'].includes(data && data.status) ? data.status : 'lobby',
                roomCode: data && data.roomCode ? stripControlChars(String(data.roomCode), 20) : null
            });
            const inGameCount = Array.from(activeClients.values()).filter(c => c.status === 'game').length;
            const activeMatchesCount = Array.from(activeRooms.values()).filter(r => r.status === 'playing').length;
            const publicRoomsCount = Array.from(activeRooms.values()).filter(r => r.isPublic && r.status === 'waiting').length;

            const totalOnline = activeClients.size;
            sendJson(res, 200, {
                success: true,
                onlineCount: totalOnline,
                activeMatchesCount,
                publicRoomsCount,
                inGameCount,
                roomsCount: activeRooms.size,
                queueCount: rankedQueue.length
            });
        });
        return;
    }

    if (req.method === 'GET' && reqPath === '/api/stats') {
        const inGameCount = Array.from(activeClients.values()).filter(c => c.status === 'game').length;
        const activeMatchesCount = Array.from(activeRooms.values()).filter(r => r.status === 'playing').length;
        const publicRoomsCount = Array.from(activeRooms.values()).filter(r => r.isPublic && r.status === 'waiting').length;
        const totalOnline = activeClients.size;

        sendJson(res, 200, {
            onlineCount: totalOnline,
            activeMatchesCount,
            publicRoomsCount,
            inGameCount,
            roomsCount: activeRooms.size,
            queueCount: rankedQueue.length
        });
        return;
    }

    // 7. PUBLIC ROOM BROWSER ENDPOINT
    if (req.method === 'GET' && reqPath === '/api/rooms/public') {
        const publicList = [];
        const modeFilter = parsedUrl.query.mode;
        const gameplayFilter = parsedUrl.query.gameplay;

        for (const [code, r] of activeRooms.entries()) {
            if (r.isPublic && r.status === 'waiting' && !r.isBotMatch) {
                if (modeFilter && modeFilter !== 'all' && r.settings.mode !== modeFilter) continue;
                if (gameplayFilter && gameplayFilter !== 'all' && r.settings.gameplayMode !== gameplayFilter) continue;

                publicList.push({
                    code: r.code,
                    title: r.title,
                    hostName: r.hostName,
                    hostRating: r.hostRating || 1200,
                    mode: r.settings.mode || 'classic',
                    gameplayMode: r.settings.gameplayMode || 'breaking',
                    breakCost: r.settings.breakCost || 5,
                    walls: r.settings.walls || 10,
                    timeSec: r.settings.timeSec || 180,
                    hasPassword: !!r.hasPassword,
                    currentPlayers: (r.p1 ? 1 : 0) + (r.p2 ? 1 : 0) + (r.p3 ? 1 : 0) + (r.p4 ? 1 : 0),
                    maxPlayers: r.maxPlayers,
                    status: r.status,
                    createdAt: r.createdAt
                });
            }
        }
        sendJson(res, 200, { success: true, rooms: publicList });
        return;
    }

    // 8. Ranked Matchmaking Queue (Supports Mode Selection)
    if (req.method === 'POST' && reqPath === '/api/matchmaking/join') {
        const authUser = authenticate(req);
        if (!authUser) return sendJson(res, 401, { success: false, reason: 'Authentication required' });
        parseJsonBody(req, (err, data) => {
            if (err || !data.clientId) return sendJson(res, 400, { error: 'Missing clientId' });
            if (data.userId && data.userId !== authUser.id) {
                return sendJson(res, 403, { success: false, reason: 'Forbidden: cannot queue as another user' });
            }
            const clientId = stripControlChars(String(data.clientId), 64);
            if (!clientId) return sendJson(res, 400, { error: 'Invalid clientId' });
            const username = authUser.username;
            const userId = authUser.id;
            const rating = authUser.rating;
            const cleanSettings = sanitizeRoomSettings({ mode: data.mode, gameplayMode: data.gameplayMode, breakCost: data.breakCost });
            const mode = cleanSettings.mode;
            const gameplayMode = cleanSettings.gameplayMode;
            const breakCost = cleanSettings.breakCost;

            // Clean previous entry
            const idx = rankedQueue.findIndex(q => q.clientId === clientId);
            if (idx !== -1) rankedQueue.splice(idx, 1);

            // If another human is waiting in compatible mode, pair them immediately!
            const matchIdx = rankedQueue.findIndex(q => q.mode === mode && q.gameplayMode === gameplayMode);
            if (matchIdx !== -1) {
                const opp = rankedQueue.splice(matchIdx, 1)[0];
                const roomCode = generateRoomCode('FORT-R');

                const room = createServerRoom({
                    code: roomCode,
                    title: `Ranked Match: ${opp.username} vs ${username}`,
                    isPublic: false,
                    hostName: opp.username,
                    hostUserId: opp.userId,
                    hostRating: opp.rating,
                    settings: {
                        mode,
                        gameplayMode,
                        breakCost,
                        timeSec: 180,
                        walls: (mode === 'koth') ? 5 : 10,
                        isRanked: true
                    },
                    p1: opp.username,
                    p2: username,
                    isBotMatch: false
                });
                room.playerUserIds[2] = userId;

                matchedPairs.set(opp.clientId, {
                    matched: true,
                    roomCode,
                    role: 1,
                    opponent: { username, rating, isBot: false }
                });

                return sendJson(res, 200, {
                    matched: true,
                    roomCode,
                    role: 2,
                    opponent: { username: opp.username, rating: opp.rating, isBot: false }
                });
            } else {
                rankedQueue.push({ clientId, userId, username, rating, mode, gameplayMode, breakCost, joinedAt: Date.now(), canOptInBot: false });
                return sendJson(res, 200, { matched: false, queueLength: rankedQueue.length });
            }
        });
        return;
    }

    if ((req.method === 'GET' || req.method === 'POST') && reqPath === '/api/matchmaking/poll') {
        const handlePoll = (clientId) => {
            if (clientId && matchedPairs.has(clientId)) {
                const matchInfo = matchedPairs.get(clientId);
                matchedPairs.delete(clientId);
                return sendJson(res, 200, { matched: true, ...matchInfo });
            }
            const item = rankedQueue.find(q => q.clientId === clientId);
            const waitSec = item ? Math.floor((Date.now() - item.joinedAt) / 1000) : 0;
            const canOptInBot = item ? !!item.canOptInBot : false;
            return sendJson(res, 200, { matched: false, queueLength: rankedQueue.length, waitSec, canOptInBot });
        };

        if (req.method === 'POST') {
            parseJsonBody(req, (err, data) => {
                const cid = (data && data.clientId) || parsedUrl.query.clientId;
                handlePoll(cid);
            });
        } else {
            handlePoll(parsedUrl.query.clientId);
        }
        return;
    }

    // Explicit User Choice to practice against clearly labeled AI bot
    if (req.method === 'POST' && reqPath === '/api/matchmaking/optin-bot') {
        const authUser = authenticate(req);
        if (!authUser) return sendJson(res, 401, { success: false, reason: 'Authentication required' });
        parseJsonBody(req, (err, data) => {
            if (err || !data.clientId) return sendJson(res, 400, { error: 'Missing clientId' });
            if (data.userId && data.userId !== authUser.id) {
                return sendJson(res, 403, { success: false, reason: 'Forbidden' });
            }
            const idx = rankedQueue.findIndex(q => q.clientId === data.clientId && q.userId === authUser.id);
            let item;
            if (idx !== -1) {
                item = rankedQueue.splice(idx, 1)[0];
            } else {
                item = {
                    clientId: data.clientId,
                    userId: authUser.id,
                    username: authUser.username,
                    rating: authUser.rating,
                    mode: data.mode || 'classic',
                    gameplayMode: data.gameplayMode || 'normal',
                    breakCost: data.breakCost || 0
                };
            }
            const botProfile = db.getAiProfileForMatch(item.rating || 1200);
            const roomCode = generateRoomCode('FORT-R');
            const room = createServerRoom({
                code: roomCode,
                title: `Practice Match: ${item.username} vs [AI] ${botProfile.username}`,
                isPublic: false,
                hostName: item.username,
                hostUserId: item.userId,
                hostRating: item.rating || 1200,
                settings: {
                    mode: item.mode || 'classic',
                    gameplayMode: item.gameplayMode || 'normal',
                    breakCost: item.breakCost || 0,
                    timeSec: 180,
                    walls: (item.mode === 'koth') ? 5 : 10,
                    isRanked: true
                },
                p1: item.username,
                p2: botProfile.username,
                isBotMatch: true,
                botProfile
            });

            const matchInfo = {
                matched: true,
                roomCode,
                role: 1,
                settings: room.settings,
                opponent: {
                    username: botProfile.username,
                    displayName: `${botProfile.username} (AI Bot)`,
                    rating: botProfile.rating,
                    avatar: botProfile.avatar || '🤖',
                    isBot: true,
                    difficulty: botProfile.difficulty,
                    playstyle: botProfile.playstyle
                }
            };
            matchedPairs.set(item.clientId, matchInfo);
            sendJson(res, 200, matchInfo);
        });
        return;
    }

    if (req.method === 'POST' && reqPath === '/api/matchmaking/leave') {
        const authUser = authenticate(req);
        if (!authUser) return sendJson(res, 401, { success: false, reason: 'Authentication required' });
        parseJsonBody(req, (err, data) => {
            const clientId = data && data.clientId;
            for (let i = rankedQueue.length - 1; i >= 0; i--) {
                if (rankedQueue[i].userId === authUser.id || (clientId && rankedQueue[i].clientId === clientId && rankedQueue[i].userId === authUser.id)) {
                    rankedQueue.splice(i, 1);
                }
            }
            if (clientId) {
                matchedPairs.delete(clientId);
            }
            sendJson(res, 200, { success: true });
        });
        return;
    }

    // 9. Custom Room Creation (Server-generated code, scrypt-hashed password)
    if (req.method === 'POST' && reqPath === '/api/rooms/create') {
        const authUser = authenticate(req);
        if (!authUser) return sendJson(res, 401, { success: false, reason: 'Authentication required' });
        parseJsonBody(req, (err, data) => {
            if (err) return sendJson(res, 400, { error: 'Invalid JSON body' });
            if (data.userId && data.userId !== authUser.id) {
                return sendJson(res, 403, { success: false, reason: 'Forbidden' });
            }
            // Always generate room code server-side; ignore any client-supplied code
            const code = generateRoomCode('FORT-');
            const hostRating = authUser.rating;
            const cleanTitle = stripControlChars(String(data.title || ''), 40) || `${authUser.username}'s Arena`;
            const cleanSettings = sanitizeRoomSettings(data.settings || {});

            const room = createServerRoom({
                code,
                title: cleanTitle,
                isPublic: data.isPublic !== false,
                password: data.password ? String(data.password).slice(0, 64) : null,
                hostName: authUser.username,
                hostUserId: authUser.id,
                hostRating,
                settings: cleanSettings,
                p1: authUser.username,
                isBotMatch: false
            });
            sendJson(res, 200, { success: true, room: serializeRoom(room), role: 1 });
        });
        return;
    }

    // 10. Join Room (With scrypt Password Verification & Server Seat Assignment)
    if (req.method === 'POST' && reqPath === '/api/rooms/join') {
        const authUser = authenticate(req);
        if (!authUser) return sendJson(res, 401, { success: false, reason: 'Authentication required' });
        parseJsonBody(req, (err, data) => {
            if (err || !data.code) return sendJson(res, 400, { error: 'Missing room code' });
            if (data.userId && data.userId !== authUser.id) {
                return sendJson(res, 403, { success: false, reason: 'Forbidden' });
            }
            const code = String(data.code).toUpperCase();
            const room = activeRooms.get(code);

            if (!room) {
                return sendJson(res, 404, { success: false, reason: 'Room code not found or expired' });
            }

            // Host cannot join their own room
            if (room.hostUserId === authUser.id) {
                return sendJson(res, 403, { success: false, reason: 'You cannot join a room you created' });
            }

            // Idempotent re-join if already seated in this room (non-host)
            const existingSeat = getSeatForUser(room, authUser.id);
            if (existingSeat) {
                return sendJson(res, 200, { success: true, room: serializeRoom(room), role: existingSeat });
            }

            if (room.status !== 'waiting') {
                return sendJson(res, 403, { success: false, reason: 'Match is already in progress' });
            }

            // Password check (scrypt + timingSafeEqual)
            if (room.hasPassword) {
                if (!verifyRoomPassword(data.password, room.passwordHash)) {
                    return sendJson(res, 401, { success: false, reason: 'Incorrect room password' });
                }
            }

            const guestName = authUser.username;
            let assignedRole = null;

            if (!room.p2) {
                room.p2 = guestName;
                room.playerUserIds[2] = authUser.id;
                assignedRole = 2;
                if (room.maxPlayers === 2) {
                    room.status = 'playing';
                    room.turnStartedAt = Date.now();
                }
            } else if (room.maxPlayers === 4 && !room.p3) {
                room.p3 = guestName;
                room.playerUserIds[3] = authUser.id;
                assignedRole = 3;
            } else if (room.maxPlayers === 4 && !room.p4) {
                room.p4 = guestName;
                room.playerUserIds[4] = authUser.id;
                assignedRole = 4;
                room.status = 'playing';
                room.turnStartedAt = Date.now();
            } else {
                return sendJson(res, 403, { success: false, reason: 'Room is already full' });
            }

            room.lastUpdate = Date.now();
            db.persistActiveRoom(code, serializeRoomForPersistence(room));

            broadcastToRoom(code, {
                type: 'player_joined',
                role: assignedRole,
                username: guestName,
                status: room.status
            });

            sendJson(res, 200, { success: true, room: serializeRoom(room), role: assignedRole });
        });
        return;
    }

    // 10b. Close / Cancel Waiting Room (Host only)
    if (req.method === 'POST' && reqPath === '/api/rooms/close') {
        const authUser = authenticate(req);
        if (!authUser) return sendJson(res, 401, { success: false, reason: 'Authentication required' });
        parseJsonBody(req, (err, data) => {
            if (err || !data.code) return sendJson(res, 400, { error: 'Missing room code' });
            const code = String(data.code).toUpperCase();
            const room = activeRooms.get(code);
            if (!room) return sendJson(res, 200, { success: true, alreadyClosed: true });
            if (room.hostUserId !== authUser.id) {
                return sendJson(res, 403, { success: false, reason: 'Only the host can close this room' });
            }
            if (room.status !== 'waiting') {
                return sendJson(res, 400, { success: false, reason: 'Cannot close an active match via cancel' });
            }
            broadcastToRoom(code, { type: 'room_closed', code, reason: 'Host closed the room' });
            activeRooms.delete(code);
            roomSockets.delete(code);
            db.removeActiveRoom(code);
            sendJson(res, 200, { success: true });
        });
        return;
    }

    // 11. Authoritative Move Submission (HTTP Fallback - derives role from seat table)
    if (req.method === 'POST' && reqPath === '/api/rooms/move') {
        const authUser = authenticate(req);
        if (!authUser) return sendJson(res, 401, { success: false, reason: 'Authentication required' });
        parseJsonBody(req, (err, data) => {
            if (err || !data.code || !data.move) return sendJson(res, 400, { error: 'Missing move data' });
            const code = String(data.code).toUpperCase();
            const room = activeRooms.get(code);
            if (!room) return sendJson(res, 404, { success: false, reason: 'Room not found' });

            const seatRole = getSeatForUser(room, authUser.id);
            if (!seatRole) {
                return sendJson(res, 403, { success: false, reason: 'Forbidden: you are not a seated player in this room' });
            }

            const result = applyAuthoritativeMove(room, seatRole, data.move);
            sendJson(res, result.success ? 200 : 400, result);
        });
        return;
    }

    // 12. Room Polling (HTTP Fallback)
    if (req.method === 'GET' && reqPath === '/api/rooms/poll') {
        const code = (parsedUrl.query.code || '').toUpperCase();
        const since = parseInt(parsedUrl.query.since || '0', 10);
        const room = activeRooms.get(code);
        if (!room) return sendJson(res, 404, { success: false, reason: 'Room not found' });

        const newMoves = room.moves.slice(since);
        sendJson(res, 200, {
            success: true,
            status: room.status,
            maxPlayers: room.maxPlayers,
            p1: room.p1,
            p2: room.p2,
            p3: room.p3,
            p4: room.p4,
            moves: newMoves,
            totalMoves: room.moves.length,
            turn: room.game.turn,
            winner: room.game.winner,
            winReason: room.game.winReason
        });
        return;
    }

    // 13. Spectator Active Rooms List (Public, non-passworded playing rooms only)
    if (req.method === 'GET' && reqPath === '/api/spectate/rooms') {
        const list = [];
        for (const [code, r] of activeRooms.entries()) {
            if (r.status === 'playing' && r.isPublic && !r.hasPassword) {
                list.push({
                    code,
                    title: r.title,
                    mode: r.settings.mode || 'classic',
                    gameplayMode: r.settings.gameplayMode || 'breaking',
                    p1: r.p1,
                    p2: r.p2,
                    p3: r.p3,
                    p4: r.p4,
                    moveCount: r.moves.length,
                    spectators: r.spectators || 0
                });
            }
        }
        sendJson(res, 200, { success: true, rooms: list });
        return;
    }

    // 14. Replay Retrieval
    if (req.method === 'GET' && reqPath.startsWith('/api/replays/')) {
        const matchId = reqPath.split('/api/replays/')[1];
        const replay = db.getReplay(matchId);
        if (!replay) return sendJson(res, 404, { success: false, reason: 'Replay not found' });
        sendJson(res, 200, { success: true, replay });
        return;
    }

    // ==========================================
    // STATIC FILE SERVING (Strict Allowlist)
    // ==========================================
    const mappedPath = reqPath === '/' ? '/index.html' : reqPath;
    if (req.method !== 'GET' || !STATIC_ALLOWLIST.has(mappedPath)) {
        res.writeHead(404, getSecurityHeaders(req, { 'Content-Type': 'text/plain; charset=utf-8' }));
        res.end('404 Not Found');
        return;
    }

    const filePath = path.join(DIR, mappedPath.slice(1));

    fs.stat(filePath, (err, stats) => {
        if (err || !stats.isFile()) {
            res.writeHead(404, getSecurityHeaders(req, { 'Content-Type': 'text/plain; charset=utf-8' }));
            res.end('404 Not Found');
            return;
        }

        const ext = path.extname(filePath).toLowerCase();
        const contentType = MIME_TYPES[ext] || 'application/octet-stream';

        const headers = getSecurityHeaders(req, {
            'Content-Type': contentType,
            'Cache-Control': 'no-cache, no-store, must-revalidate, max-age=0',
            'Pragma': 'no-cache',
            'Expires': '0'
        });
        if (filePath.endsWith('index.html') || filePath.endsWith('sw.js')) {
            headers['Clear-Site-Data'] = '"cache"';
        }
        res.writeHead(200, headers);

        const stream = fs.createReadStream(filePath);
        stream.pipe(res);
    });
});

// ==========================================
// SERVER-AUTHORITATIVE ENGINE VALIDATION
// ==========================================
function finalizeRoomMatch(room, winnerRole, winReason) {
    if (room.status === 'finished') return null;
    room.status = 'finished';
    room.game.winner = winnerRole;
    room.game.winReason = winReason;
    room.lastUpdate = Date.now();

    // Record Ranked progression (+30 Win / -30 Loss)
    let eloUpdates = {};
    if (room.isRanked) {
        for (let p = 1; p <= room.maxPlayers; p++) {
            const uId = room.playerUserIds[p];
            if (uId) {
                const isWin = (p === winnerRole);
                const update = db.recordMatchResult(uId, isWin);
                if (update) eloUpdates[p] = update;
            }
        }

        // Update persistent AI rating if bot match
        if (room.isBotMatch && room.botProfile) {
            const isBotWin = (winnerRole === 2);
            db.recordAiMatchResult(room.botProfile.username, isBotWin, isBotWin ? 30 : -30);
        }
    }

    // Save match and replay to persistent DB (record all maxPlayers seats)
    const matchPlayers = [];
    for (let p = 1; p <= room.maxPlayers; p++) {
        matchPlayers.push({
            role: p,
            username: room[`p${p}`] || `Player ${p}`,
            userId: room.playerUserIds ? room.playerUserIds[p] : null
        });
    }

    const savedMatch = db.saveMatch({
        roomCode: room.code,
        mode: room.settings.mode || 'classic',
        gameplayMode: room.settings.gameplayMode || 'breaking',
        breakCost: room.settings.breakCost || 5,
        isRanked: room.isRanked,
        players: matchPlayers,
        winner: winnerRole,
        winReason: winReason,
        moveCount: room.moves.length,
        durationSec: Math.round((Date.now() - room.createdAt) / 1000),
        replay: {
            initialState: {
                mode: room.settings.mode,
                walls: room.settings.walls
            },
            moves: room.moves,
            history: room.game.history
        }
    });

    const matchFinalResult = {
        winner: winnerRole,
        winReason: winReason,
        matchId: savedMatch.id,
        eloUpdates
    };

    // Remove finished match from crash recovery store
    db.removeActiveRoom(room.code);

    broadcastToRoom(room.code, {
        type: 'match_finished',
        roomCode: room.code,
        winner: winnerRole,
        winReason: winReason,
        matchFinalResult
    });

    return matchFinalResult;
}

function executeServerBotMove(room) {
    if (!room || room.status !== 'playing' || !room.game || room.game.winner || room.game.turn !== 2) return;
    try {
        const difficulty = (room.botProfile && room.botProfile.difficulty) || 'medium';
        const ai = new BarricadeAI(difficulty);
        const botAction = ai.chooseMove(room.game, 2);
        if (botAction) {
            applyAuthoritativeMove(room, 2, botAction);
        }
    } catch (e) {
        console.error('[Server AI] Error computing bot move:', e);
    }
}

function applyAuthoritativeMove(room, playerRole, move) {
    if (room.game.winner) {
        return { success: false, reason: 'Match already finished' };
    }
    if (room.forfeitedRoles && room.forfeitedRoles.has(playerRole)) {
        return { success: false, reason: 'Player has already forfeited this match' };
    }
    if (room.game.turn !== playerRole) {
        return { success: false, reason: `Not your turn (Current turn: P${room.game.turn})` };
    }

    // Protection against duplicate replayed move
    if (move.clientMoveIndex !== undefined && move.clientMoveIndex < room.moves.length) {
        return { success: false, reason: 'Duplicate move already executed' };
    }

    let result = { success: false };
    if (move.type === 'move') {
        result = room.game.makePawnMove(move.x, move.y);
    } else if (move.type === 'wall') {
        result = room.game.placeWall(move.gx, move.gy, move.orientation);
    } else if (move.type === 'break') {
        result = room.game.breakWall(move.wallIndex, playerRole);
    } else {
        return { success: false, reason: 'Unknown move type' };
    }

    if (!result.success) {
        return { success: false, reason: result.reason || 'Illegal move' };
    }

    const now = Date.now();
    // KOTH uses a per-turn timer that resets after every move; Classic/Breaking use a whole-game clock
    if (room.timers && room.timers[playerRole] !== undefined) {
        if (room.game.gameMode === 'koth' || room.game.timeControl?.isTurnTimer) {
            room.timers[playerRole] = room.game.timeControl?.initialSec || room.settings?.timeSec || 30;
        } else {
            const elapsedSec = room.turnStartedAt ? Math.max(0, (now - room.turnStartedAt) / 1000) : 0;
            const inc = room.game.timeControl?.incrementSec || 0;
            room.timers[playerRole] = Math.max(0, Math.round(room.timers[playerRole] - elapsedSec)) + inc;
        }
    }

    // Skip any forfeited players in 4-player KOTH
    advanceTurnPastForfeited(room);
    room.turnStartedAt = now;

    const moveRecord = {
        player: playerRole,
        move,
        index: room.moves.length,
        timestamp: now
    };
    room.moves.push(moveRecord);
    room.lastUpdate = now;

    // Check if match ended by goal reached
    let matchFinalResult = null;
    if (room.game.winner) {
        matchFinalResult = finalizeRoomMatch(room, room.game.winner, room.game.winReason);
    } else {
        // Persist updated game state for crash recovery
        db.persistActiveRoom(room.code, serializeRoomForPersistence(room));
    }

    const effectiveTimers = getEffectiveTimers(room, now);

    // Broadcast verified move to all room members over WebSockets
    broadcastToRoom(room.code, {
        type: 'move_broadcast',
        roomCode: room.code,
        player: playerRole,
        move,
        moveIndex: room.moves.length,
        turn: room.game.turn,
        timers: effectiveTimers,
        winner: room.game.winner,
        winReason: room.game.winReason,
        matchFinalResult
    });

    // Server-side AI turn execution for bot matches (never trust client-submitted bot moves)
    if (room.isBotMatch && !room.game.winner && room.game.turn === 2) {
        setTimeout(() => executeServerBotMove(room), 400);
    }

    return {
        success: true,
        moveIndex: room.moves.length,
        turn: room.game.turn,
        winner: room.game.winner,
        matchFinalResult
    };
}

// ==========================================
// WEBSOCKET SERVER IMPLEMENTATION
// ==========================================
const wss = new WebSocketServer({ server, maxPayload: 16 * 1024 });
const wsIpConnections = new Map();
const MAX_WS_PER_IP = 20;
const MAX_WS_MSGS_PER_SEC = 20;

wss.on('connection', (ws, req) => {
    ws.on('error', (err) => {
        if (err && err.code === 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH') {
            try { ws.close(1009, 'Message too big'); } catch (e) { try { ws.terminate(); } catch (_) {} }
        } else {
            try { ws.terminate(); } catch (e) {}
        }
    });

    const clientIp = getClientIp(req);
    const currentIpCount = wsIpConnections.get(clientIp) || 0;
    if (currentIpCount >= MAX_WS_PER_IP) {
        try {
            ws.close(1008, 'Too many connections from this IP');
        } catch (e) {}
        return;
    }
    wsIpConnections.set(clientIp, currentIpCount + 1);
    let ipDecremented = false;

    const headerToken = extractBearerToken(req);
    let msgWindowStart = Date.now();
    let msgCountInWindow = 0;

    let clientSession = {
        ws,
        clientId: null,
        userId: null,
        roomCode: null,
        role: null,
        username: 'Guest',
        isSpectator: false
    };

    ws.on('message', (messageRaw, isBinary) => {
        const now = Date.now();
        if (now - msgWindowStart > 1000) {
            msgWindowStart = now;
            msgCountInWindow = 1;
        } else {
            msgCountInWindow++;
            if (msgCountInWindow > MAX_WS_MSGS_PER_SEC) {
                try {
                    ws.send(JSON.stringify({ type: 'error', reason: 'Message rate limit exceeded' }));
                    ws.close(1008, 'Rate limit exceeded');
                } catch (e) {}
                return;
            }
        }

        if (isBinary) {
            try {
                ws.send(JSON.stringify({ type: 'error', reason: 'Binary frames are not supported' }));
                ws.close(1003, 'Unsupported data');
            } catch (e) {}
            return;
        }

        try {
            const data = JSON.parse(messageRaw);
            if (!data || typeof data !== 'object' || Array.isArray(data)) {
                return ws.send(JSON.stringify({ type: 'error', reason: 'Invalid message payload' }));
            }

            // 1. Join Room channel (Server assigns seat from authenticated token; ignores client role)
            if (data.type === 'join_room') {
                const code = (data.code || '').toUpperCase();
                const room = activeRooms.get(code);
                if (!room) {
                    return ws.send(JSON.stringify({ type: 'error', reason: 'Room not found' }));
                }

                const token = data.token || headerToken;
                const authUser = token ? db.validateSessionToken(token) : null;
                const seatRole = authUser ? getSeatForUser(room, authUser.id) : null;

                // Private or passworded rooms cannot be joined as a spectator without seat/password
                if (!seatRole) {
                    if (room.hasPassword) {
                        if (!verifyRoomPassword(data.password, room.passwordHash)) {
                            return ws.send(JSON.stringify({ type: 'error', reason: 'Incorrect room password' }));
                        }
                    } else if (!room.isPublic) {
                        return ws.send(JSON.stringify({ type: 'error', reason: 'Private room requires a valid seated player token' }));
                    }
                }

                const isSpectator = !seatRole || !!data.isSpectator;
                clientSession.clientId = data.clientId || null;
                clientSession.userId = authUser ? authUser.id : null;
                clientSession.roomCode = code;
                clientSession.role = isSpectator ? null : seatRole;
                clientSession.username = authUser ? authUser.username : 'Spectator';
                clientSession.isSpectator = isSpectator;

                if (!roomSockets.has(code)) roomSockets.set(code, new Set());
                roomSockets.get(code).add(clientSession);

                if (clientSession.isSpectator) {
                    room.spectators = (room.spectators || 0) + 1;
                } else if (room.disconnectGraces && room.disconnectGraces[seatRole]) {
                    delete room.disconnectGraces[seatRole];
                }

                ws.send(JSON.stringify({
                    type: 'room_joined',
                    role: clientSession.role,
                    isSpectator: clientSession.isSpectator,
                    room: serializeRoom(room),
                    state: room.game.serialize(),
                    moves: room.moves,
                    timers: getEffectiveTimers(room)
                }));

                broadcastToRoom(code, {
                    type: 'presence_update',
                    spectators: room.spectators || 0
                });
            }

            // 1b. Reconnect to ongoing match (Requires valid token matching a seated player)
            else if (data.type === 'reconnect_room') {
                const code = (data.code || '').toUpperCase();
                const room = activeRooms.get(code);
                if (!room) {
                    return ws.send(JSON.stringify({ type: 'reconnect_error', reason: 'Room expired or not found' }));
                }

                const token = data.token || headerToken;
                const authUser = token ? db.validateSessionToken(token) : null;
                if (!authUser) {
                    return ws.send(JSON.stringify({ type: 'reconnect_error', reason: 'Authentication required to reconnect' }));
                }

                const seatRole = getSeatForUser(room, authUser.id);
                if (!seatRole) {
                    return ws.send(JSON.stringify({ type: 'reconnect_error', reason: 'You are not a seated player in this room' }));
                }

                clientSession.clientId = data.clientId || null;
                clientSession.userId = authUser.id;
                clientSession.roomCode = code;
                clientSession.role = seatRole;
                clientSession.username = authUser.username;
                clientSession.isSpectator = false;

                if (!roomSockets.has(code)) roomSockets.set(code, new Set());
                roomSockets.get(code).add(clientSession);

                // Cancel disconnect grace if matching role reconnected!
                if (room.disconnectGraces && room.disconnectGraces[seatRole]) {
                    delete room.disconnectGraces[seatRole];
                }

                ws.send(JSON.stringify({
                    type: 'room_reconnected',
                    role: seatRole,
                    room: serializeRoom(room),
                    state: room.game.serialize(),
                    moves: room.moves,
                    timers: getEffectiveTimers(room),
                    turn: room.game.turn,
                    status: room.status
                }));

                broadcastToRoom(code, {
                    type: 'player_reconnected',
                    role: seatRole,
                    username: clientSession.username
                }, ws);
            }

            // 2. Authoritative Move
            else if (data.type === 'make_move') {
                const code = clientSession.roomCode;
                const room = activeRooms.get(code);
                if (!room) return ws.send(JSON.stringify({ type: 'move_error', reason: 'Room not found' }));

                if (clientSession.isSpectator || !clientSession.role) {
                    return ws.send(JSON.stringify({ type: 'move_error', reason: 'Spectators cannot make moves' }));
                }

                if (!room.playerUserIds || room.playerUserIds[clientSession.role] !== clientSession.userId) {
                    return ws.send(JSON.stringify({ type: 'move_error', reason: 'Seat ownership changed' }));
                }

                // Strictly enforce session role to eliminate role spoofing
                const playerRole = clientSession.role;
                const result = applyAuthoritativeMove(room, playerRole, data.move);
                if (!result.success) {
                    ws.send(JSON.stringify({ type: 'move_error', reason: result.reason }));
                }
            }

            // 3. In-Game Real-Time Chat (Human-to-Human ONLY, never bot matches!)
            else if (data.type === 'chat') {
                const code = clientSession.roomCode;
                const room = activeRooms.get(code);
                if (!code || !data.text) return;

                // Explicit Requirement: AI matches have chat strictly disabled
                if (room && room.isBotMatch) {
                    return;
                }

                const cleanText = stripControlChars(String(data.text), 120);
                if (!cleanText) return;
                broadcastToRoom(code, {
                    type: 'chat_broadcast',
                    sender: clientSession.username,
                    role: clientSession.role,
                    text: cleanText,
                    timestamp: Date.now()
                });
            }

            // 4. Heartbeat / Ping
            else if (data.type === 'ping') {
                ws.send(JSON.stringify({ type: 'pong', timestamp: Date.now() }));
            }
        } catch (e) {
            console.error('Error handling WS message:', e);
        }
    });

    ws.on('close', () => {
        if (!ipDecremented) {
            ipDecremented = true;
            const count = wsIpConnections.get(clientIp) || 0;
            if (count <= 1) wsIpConnections.delete(clientIp);
            else wsIpConnections.set(clientIp, count - 1);
        }

        if (clientSession.roomCode) {
            const sockets = roomSockets.get(clientSession.roomCode);
            if (sockets) {
                sockets.delete(clientSession);
                const room = activeRooms.get(clientSession.roomCode);
                if (room) {
                    if (clientSession.isSpectator) {
                        room.spectators = Math.max(0, (room.spectators || 1) - 1);
                    } else if (room.status === 'waiting' && clientSession.userId === room.hostUserId) {
                        // Host left while waiting -> close room immediately
                        activeRooms.delete(clientSession.roomCode);
                        roomSockets.delete(clientSession.roomCode);
                        db.removeActiveRoom(clientSession.roomCode);
                        return;
                    } else if (room.status === 'playing' && !room.game.winner && !room.isBotMatch && clientSession.role) {
                        // Start 45-second reconnect grace period per role
                        if (!room.disconnectGraces) room.disconnectGraces = {};
                        room.disconnectGraces[clientSession.role] = {
                            role: clientSession.role,
                            username: clientSession.username,
                            expiresAt: Date.now() + 45000
                        };
                        broadcastToRoom(clientSession.roomCode, {
                            type: 'player_disconnected',
                            role: clientSession.role,
                            username: clientSession.username,
                            graceSeconds: 45
                        });
                        return;
                    }
                }
                broadcastToRoom(clientSession.roomCode, {
                    type: 'player_left',
                    role: clientSession.role,
                    username: clientSession.username
                });
            }
        }
    });
});

// Graceful Process Termination
function gracefulShutdown(signal) {
    console.log(`\nReceived ${signal}. Gracefully shutting down Fortivex server...`);
    for (const [code, sockets] of roomSockets.entries()) {
        for (const client of sockets) {
            if (client.ws.readyState === WebSocket.OPEN) {
                try {
                    client.ws.send(JSON.stringify({ type: 'server_shutdown', message: 'Server restarting' }));
                    client.ws.close(1001, 'Server shutting down');
                } catch (e) {}
            }
        }
    }
    try {
        db.saveUsers();
        db.saveMatches();
        db.saveReplays();
        db.saveSessions();
    } catch (e) {
        console.error('Error saving DB during shutdown:', e);
    }
    server.close(() => {
        console.log('HTTP and WebSocket server closed.');
        process.exit(0);
    });
    setTimeout(() => {
        process.exit(0);
    }, 3000);
}

server.on('clientError', (err, socket) => {
    if (err && err.code === 'ECONNRESET') return;
    try {
        if (socket && socket.writable) {
            socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
        }
        if (socket) socket.destroy();
    } catch (e) {}
});

process.on('uncaughtException', (e) => console.error('[uncaught]', e));
process.on('unhandledRejection', (e) => console.error('[unhandled]', e));

if (require.main === module) {
    process.on('SIGINT', () => gracefulShutdown('SIGINT'));
    process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));

    server.listen(PORT, HOST, () => {
        console.log('====================================================');
        console.log('🎮 FORTIVEX SERVER ACTIVE (WebSockets + Authoritative Engine)');
        console.log(`📡 Listening on:   http://${HOST}:${PORT}`);
        console.log(`🌐 Local URL:       http://localhost:${PORT}`);
        console.log('====================================================');
    });
}

module.exports = {
    server,
    wss,
    activeRooms,
    activeClients,
    createServerRoom,
    handlePlayerForfeit,
    finalizeRoomMatch
};
