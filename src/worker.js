/**
 * AndamanTech CRM บน Cloudflare Workers
 *
 * หน้าเว็บ (public/) เสิร์ฟจาก Workers Static Assets — ไม่ผ่านไฟล์นี้
 * ไฟล์นี้รับ /api/* (หน้าเว็บ), /mcp (connector ของ ChatGPT / Claude) และ OAuth
 * (/authorize, /oauth/*, /.well-known/*) — wrangler.jsonc → assets.run_worker_first
 *
 * OAuthProvider ห่อทั้ง Worker: /mcp ต้องมี OAuth token (ได้จากหน้า /authorize ที่ถาม PIN ทีม)
 * ส่วน /api/* ใช้ JWT จาก PIN แบบเดิม ไม่เกี่ยวกับ OAuth
 *
 * ข้อความ error และ code ห้ามเปลี่ยน เพราะหน้าเว็บอ่าน code อยู่ (NO_TOKEN, TOKEN_EXPIRED, NO_DOC ...)
 *
 * ฐานข้อมูล: MariaDB เดิม ผ่าน Hyperdrive (binding HYPERDRIVE)
 * Workers ใช้ I/O object ข้าม request ไม่ได้ จึงเปิด connection ต่อ request แล้วปิดตอนจบ
 * Hyperdrive ทำ pooling ให้ฝั่ง DB เอง
 */
import { Hono } from 'hono';
import { sign, verify } from 'hono/jwt';
import mysql from 'mysql2/promise';
import { env as bootEnv } from 'cloudflare:workers';
import { OAuthProvider, insufficientScope } from '@cloudflare/workers-oauth-provider';
import store from './services/doc-store.js';
import { handleMcp } from './mcp/server.js';
import { authorizeGet, authorizePost, SCOPE } from './mcp/authorize.js';

const app = new Hono();

// header ของ /api/* (ฝั่งไฟล์ static อยู่ใน public/_headers)
app.use('*', async (c, next) => {
    await next();
    c.header('X-Robots-Tag', 'noindex, nofollow');
    c.header('Referrer-Policy', 'no-referrer');
    c.header('Cache-Control', 'no-store');
});

/* ── ฐานข้อมูล ─────────────────────────────────────────────── */

async function openDb(env) {
    const h = env.HYPERDRIVE;
    return mysql.createConnection({
        host: h.host, port: h.port, user: h.user, password: h.password, database: h.database,
        charset: 'utf8mb4',
        disableEval: true,          // Workers ห้าม eval/new Function — mysql2 ต้องปิด codegen ของ row parser
    });
}

/** เปิด connection ให้ handler แล้วปิดหลังส่งคำตอบ (ไม่ทำให้ผู้ใช้รอ) */
async function runDb(env, ctx, fn) {
    const db = await openDb(env);
    try { return await fn(db); }
    finally { ctx.waitUntil(db.end().catch(() => {})); }
}
const withDb = (c, fn) => runDb(c.env, c.executionCtx, fn);

/* ── auth ──────────────────────────────────────────────────── */

/** '30d' / '12h' / '45m' / '3600' → วินาที (ค่า JWT_EXPIRES ใน wrangler.jsonc) */
function seconds(s) {
    const m = String(s || '30d').trim().match(/^(\d+)\s*([smhd]?)$/i);
    if (!m) return 30 * 86400;
    return Number(m[1]) * ({ s: 1, m: 60, h: 3600, d: 86400 }[(m[2] || 's').toLowerCase()]);
}

/** เทียบ PIN แบบเวลาคงที่ ไม่ให้เดาทีละหลักจากเวลาตอบ */
function samePin(got, pin) {
    if (!pin) return false;
    const enc = new TextEncoder();
    const a = enc.encode(String(got || ''));
    const b = enc.encode(pin);
    if (a.length !== b.length) return false;
    let diff = 0;
    for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
    return diff === 0;
}

function configError(c) {
    // Worker ไม่มี process ให้หยุดตอนเริ่ม จึงตอบ 500 ทุก request จนกว่าจะตั้ง secret
    if (!c.env.JWT_SECRET) return c.json({ error: 'server ยังไม่ได้ตั้ง JWT_SECRET', code: 'SERVER_CONFIG' }, 500);
    if (!c.env.CRM_PIN) return c.json({ error: 'server ยังไม่ได้ตั้ง CRM_PIN', code: 'SERVER_CONFIG' }, 500);
    return null;
}

async function requireAuth(c, next) {
    const bad = configError(c);
    if (bad) return bad;
    const h = c.req.header('Authorization') || '';
    if (!h.startsWith('Bearer ')) return c.json({ error: 'กรุณาใส่รหัสเข้าใช้งาน', code: 'NO_TOKEN' }, 401);
    try {
        // iat: false — Hono ตรวจ iat ในอนาคตเป็นค่าเริ่มต้น ถ้าเปิดไว้ token ที่ออกจาก
        // เครื่องที่นาฬิกาเร็วกว่า Cloudflare แม้ 1 วินาทีจะถูกปฏิเสธ (เจอตอนทดสอบบน workers.dev 13 ธ.ค. 69)
        c.set('user', await verify(h.slice(7), c.env.JWT_SECRET, { alg: 'HS256', iat: false }));
    } catch (err) {
        const expired = err && err.name === 'JwtTokenExpired';
        return c.json({ error: expired ? 'หมดอายุการเข้าใช้งาน' : 'Token ไม่ถูกต้อง',
                        code: expired ? 'TOKEN_EXPIRED' : 'INVALID_TOKEN' }, 401);
    }
    await next();
}

/* ── routes ────────────────────────────────────────────────── */

// health ไม่ติด auth
app.get('/api/health', async c => {
    let ok = false;
    try { ok = await withDb(c, async db => { await db.query('SELECT 1'); return true; }); }
    catch (e) { console.error('[health] database:', e.message); }
    return c.json({ status: ok ? 'ok' : 'database_error', timestamp: new Date().toISOString() }, ok ? 200 : 503);
});

/**
 * ตรวจ PIN ทีม → 'ok' | 'bad' | 'many' — ใช้ทั้ง /api/auth/pin (หน้าเว็บ) และ /authorize (connector)
 * PIN 5 หลักมีแค่ 100,000 แบบ ต้องจำกัดการเดา — ใช้ Rate Limiting binding เพราะ Map ในหน่วยความจำ
 * ไม่แชร์กันระหว่าง isolate บน Workers · นับรวมกันทั้งสองทาง (key เดียวกันต่อ IP)
 */
async function checkPin(env, request, pin) {
    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    if (env.PIN_LIMITER) {
        const { success } = await env.PIN_LIMITER.limit({ key: 'pin:' + ip });
        if (!success) return 'many';
    }
    return samePin(pin, env.CRM_PIN) ? 'ok' : 'bad';
}

app.post('/api/auth/pin', async c => {
    const bad = configError(c);
    if (bad) return bad;
    let body = {};
    try { body = await c.req.json(); } catch (e) { /* body ว่าง = PIN ผิด */ }
    const pin = await checkPin(c.env, c.req.raw, body && body.pin);
    if (pin === 'many') return c.json({ error: 'ใส่รหัสผิดหลายครั้งเกินไป ลองใหม่ในอีกสักครู่', code: 'TOO_MANY' }, 429);
    if (pin !== 'ok') return c.json({ error: 'รหัสไม่ถูกต้อง', code: 'BAD_PIN' }, 401);
    const now = Math.floor(Date.now() / 1000);
    const token = await sign({ sub: 'team', iat: now, exp: now + seconds(c.env.JWT_EXPIRES) }, c.env.JWT_SECRET, 'HS256');
    return c.json({ token });
});

app.use('/api/doc', requireAuth);
app.use('/api/sync', requireAuth);

function fail(c, e) {
    if (!e.status) console.error('[sync]', e);
    return c.json({ error: e.status ? e.message : 'บันทึกลงฐานข้อมูลไม่สำเร็จ', code: e.code || 'SERVER_ERROR' }, e.status || 500);
}

// เอกสารทั้งก้อน — ใช้ตอนเปิดหน้า
app.get('/api/doc', async c => {
    try {
        const doc = await withDb(c, db => store.loadDoc(db, c.req.query('docId')));
        if (!doc) return c.json({ error: 'ยังไม่มีข้อมูลบน server', code: 'NO_DOC' }, 404);
        return c.json(doc);
    } catch (e) { return fail(c, e); }
});

// ของใหม่ตั้งแต่ since — ใช้ตอน poll
app.get('/api/sync', async c => {
    try {
        const out = await withDb(c, db =>
            store.pull(db, String(c.req.query('docId') || ''), Number(c.req.query('since')) || 0));
        if (!out) return c.json({ error: 'ไม่พบเอกสาร', code: 'NO_DOC' }, 404);
        return c.json(out);
    } catch (e) { return fail(c, e); }
});

// ส่งการแก้ไขขึ้นไป + รับของคนอื่นกลับมาในรอบเดียว
app.post('/api/sync', async c => {
    let body = {};
    try { body = await c.req.json(); } catch (e) { /* ว่าง → push() ตอบ 400 ไม่มี docId */ }
    try { return c.json(await withDb(c, db => store.push(db, body || {}))); }
    catch (e) { return fail(c, e); }
});

app.all('/api/*', c => c.json({ error: 'ไม่พบ API นี้', code: 'NOT_FOUND' }, 404));

/* ── connector (MCP) ───────────────────────────────────────── */

// หน้าอนุญาตของ OAuth — ใส่ PIN ทีมแล้ว ChatGPT / Claude ได้ token ไปเรียก /mcp
app.get('/authorize', c => {
    if (!c.env.CRM_PIN) return c.text('server ยังไม่ได้ตั้ง CRM_PIN', 500);
    return authorizeGet(c.req.raw, c.env);
});
app.post('/authorize', c => {
    if (!c.env.CRM_PIN) return c.text('server ยังไม่ได้ตั้ง CRM_PIN', 500);
    return authorizePost(c.req.raw, c.env, (req, pin) => checkPin(c.env, req, pin));
});

/** /mcp — OAuthProvider ตรวจ token แล้วก่อนถึงนี่ · ctx.props = ที่ /authorize เก็บไว้ ({ clientName }) */
const mcpHandler = {
    async fetch(request, env, ctx) {
        if (!(ctx.auth && ctx.auth.scope.includes(SCOPE))) return insufficientScope(ctx.auth, [SCOPE]);
        const clientName = (ctx.props && ctx.props.clientName) || 'AI';
        return handleMcp(request, {
            by: clientName,                                   // crm_records.updated_by — ดูย้อนหลังได้ว่า AI ตัวไหนแก้
            withDb: fn => runDb(env, ctx, fn),
        });
    },
};

// URL สาธารณะของ Worker — OAuth ต้องรู้ resource ของตัวเองตั้งแต่ตอนโหลด (รันในเครื่อง: --var PUBLIC_URL:http://localhost:8787)
const PUBLIC_URL = String(bootEnv.PUBLIC_URL || '').replace(/\/+$/, '');

export default new OAuthProvider({
    apiRoute: '/mcp',
    apiHandler: mcpHandler,
    defaultHandler: app,
    authorizeEndpoint: '/authorize',
    tokenEndpoint: '/oauth/token',
    clientRegistrationEndpoint: '/oauth/register',   // ChatGPT / Claude ลงทะเบียนตัวเองตอนเพิ่ม connector
    scopesSupported: [SCOPE, 'offline_access'],
    requiredScopes: [SCOPE],
    resourceMetadata: { resource: PUBLIC_URL + '/mcp', authorization_servers: [PUBLIC_URL] },
});
