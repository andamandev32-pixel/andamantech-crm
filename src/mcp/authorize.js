/**
 * หน้า /authorize ของ OAuth — ChatGPT / Claude ส่งผู้ใช้มาที่นี่ตอนเพิ่ม connector
 * ผู้ใช้ใส่ PIN ทีม (CRM_PIN ตัวเดียวกับหน้าเว็บ) แล้วกดอนุญาต → ได้ token ที่ใช้เรียก /mcp
 *
 * ตาม docs/consent-page.md ของ @cloudflare/workers-oauth-provider:
 *   แสดงชื่อแอป, hostname ที่ token จะถูกส่งไป, เตือนถ้าเป็นแอปในเครื่อง, escape ทุกค่าที่มาจาก client
 *   ฟอร์มส่งแค่ handle (ใช้ได้ครั้งเดียว ผูกกับเบราว์เซอร์) ไม่ส่งรายละเอียดคำขอ
 */
import { AuthorizationError, CimdFetchError } from '@cloudflare/workers-oauth-provider';

export const SCOPE = 'crm';

const esc = v => String(v == null ? '' : v).replace(/[&<>"']/g, ch => `&#${ch.charCodeAt(0)};`);

function page({ title, body, status = 200, headers }) {
    const h = headers || new Headers();
    h.set('Content-Type', 'text/html; charset=utf-8');
    h.set('Cache-Control', 'no-store');
    h.set('X-Frame-Options', 'DENY');
    h.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
    h.set('Referrer-Policy', 'no-referrer');
    h.set('X-Robots-Tag', 'noindex, nofollow');
    return new Response(`<!doctype html>
<html lang="th"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} · AndamanTech CRM</title>
<link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Anuphan:wght@400;500;600;700&display=swap" rel="stylesheet">
<style>
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;background:#F5F5F5;color:#111111;
  font-family:'Anuphan','Leelawadee UI',Tahoma,system-ui,sans-serif;font-size:15px;line-height:1.6}
.card{width:100%;max-width:420px;background:#FFFFFF;border:0.8px solid #DFDFDF;border-radius:12px;padding:28px}
.brand{margin-bottom:20px}
.brand img{height:28px;width:auto;display:block}
h1{font-size:20px;font-weight:700;margin:0 0 8px}
p{margin:0 0 12px;color:#444444}
.facts{border:0.8px solid #DFDFDF;border-radius:8px;padding:12px 14px;margin:16px 0;font-size:14px}
.facts div{display:flex;justify-content:space-between;gap:12px;padding:3px 0}
.facts dt{color:#666666}.facts dd{margin:0;font-weight:600;text-align:right;word-break:break-all}
.warn{border:0.8px solid #FEDF89;background:#FFFAEB;color:#7A2E0E;border-radius:8px;padding:10px 12px;font-size:14px;margin:12px 0}
.err{border:0.8px solid #FECDCA;background:#FEF3F2;color:#B42318;border-radius:8px;padding:10px 12px;font-size:14px;margin:12px 0}
label{display:block;font-weight:600;font-size:14px;margin:16px 0 6px}
input[type=password]{width:100%;font:inherit;font-size:20px;letter-spacing:.4em;text-align:center;padding:10px 12px;
  border:0.8px solid #DFDFDF;border-radius:8px;background:#FFFFFF;color:#111111;font-variant-numeric:tabular-nums}
input[type=password]:focus{outline:2px solid #3579EA;outline-offset:1px;border-color:#3579EA}
.row{display:flex;gap:10px;margin-top:18px}
button{flex:1;font:inherit;font-weight:600;padding:10px 14px;border-radius:8px;cursor:pointer;transition:background-color .15s,border-color .15s}
.ok{background:#06C755;border:0.8px solid #06C755;color:#FFFFFF}.ok:hover{background:#05B34C;border-color:#05B34C}
.no{background:#FFFFFF;border:0.8px solid #DFDFDF;color:#111111}.no:hover{background:#F5F5F5}
.small{font-size:12.5px;color:#666666;margin-top:16px}
</style></head><body><main class="card">
<div class="brand"><img src="/brand/andamantech-logo.png" alt="AndamanTech Smart Operations"></div>
${body}
</main></body></html>`, { status, headers: h });
}

function errorPage(message, status = 400) {
    return page({
        title: 'เชื่อมต่อไม่สำเร็จ', status,
        body: `<h1>เชื่อมต่อไม่สำเร็จ</h1><div class="err">${esc(message)}</div>
<p>กลับไปที่ ChatGPT หรือ Claude แล้วกดเชื่อมต่อ connector ใหม่อีกครั้ง</p>`,
    });
}

function consentBody(details, handle, query, pinError) {
    const name = esc(details.clientName || 'แอปที่ไม่ระบุชื่อ');
    return `<h1>อนุญาตให้ ${name} ใช้ CRM?</h1>
<p>${name} จะ<b>อ่านและแก้ไข</b>ข้อมูล CRM ได้ทั้งหมด ทั้งลูกค้า ผู้ติดต่อ งานขาย การติดต่อ และแผนงาน ในนามทีม
การแก้ทุกครั้งทีมเห็นในหน้าเว็บ</p>
<dl class="facts">
  <div><dt>แอป</dt><dd>${name}</dd></div>
  <div><dt>ส่งสิทธิ์ไปที่</dt><dd>${esc(details.redirectHost)}</dd></div>
  ${details.clientDomain ? `<div><dt>ผู้เผยแพร่</dt><dd>${esc(details.clientDomain)}</dd></div>` : ''}
</dl>
${details.clientDomain ? '' : '<p class="small">แอปนี้ลงทะเบียนตัวเอง ชื่อแอปยังไม่ได้รับการยืนยัน ดูชื่อเว็บที่ "ส่งสิทธิ์ไปที่" ให้ตรงกับแอปที่คุณกำลังเชื่อมต่อ</p>'}
${details.redirectIsLoopback ? '<div class="warn">สิทธิ์จะถูกส่งไปที่โปรแกรมในเครื่องนี้ กดอนุญาตเฉพาะเมื่อคุณเพิ่งเริ่มเชื่อมต่อจากโปรแกรมนั้นเอง</div>' : ''}
${pinError ? `<div class="err" role="alert">${esc(pinError)}</div>` : ''}
<form method="post" action="/authorize">
  <input type="hidden" name="handle" value="${esc(handle)}">
  <input type="hidden" name="q" value="${esc(query)}">
  <label for="pin">รหัสเข้าใช้งาน CRM (PIN ทีม)</label>
  <input id="pin" name="pin" type="password" inputmode="numeric" autocomplete="off" maxlength="12" required autofocus>
  <div class="row">
    <button class="no" type="submit" name="decision" value="deny" formnovalidate>ไม่อนุญาต</button>
    <button class="ok" type="submit" name="decision" value="approve">อนุญาต</button>
  </div>
</form>
<p class="small">ยกเลิกสิทธิ์ได้ภายหลังจากหน้าตั้งค่า connector ของแอปนั้น</p>`;
}

function handleOAuthError(e) {
    if (e instanceof AuthorizationError && e.redirectTo) return Response.redirect(e.redirectTo, 302);
    if (e instanceof AuthorizationError) {
        return errorPage('คำขอเชื่อมต่อไม่ถูกต้องหรือหมดอายุ (' + (e.description || e.message) + ')');
    }
    if (e instanceof CimdFetchError) return errorPage('ตรวจสอบแอปที่ขอเชื่อมต่อไม่ได้');
    throw e;
}

/** GET /authorize */
export async function authorizeGet(request, env) {
    try {
        const oauth = env.OAUTH_PROVIDER;
        const authReq = await oauth.parseAuthRequest(request);
        const details = await oauth.describeConsent(authReq);
        const consent = await oauth.beginConsent(authReq);
        const url = new URL(request.url);
        const pinError = url.searchParams.get('pin_error') === 'many' ? 'ใส่รหัสผิดหลายครั้งเกินไป รอสักครู่แล้วลองใหม่'
                       : url.searchParams.has('pin_error') ? 'รหัสไม่ถูกต้อง ลองอีกครั้ง' : '';
        url.searchParams.delete('pin_error');
        return page({ title: 'เชื่อมต่อแอปกับ CRM', body: consentBody(details, consent.handle, url.searchParams.toString(), pinError), headers: consent.headers });
    } catch (e) { return handleOAuthError(e); }
}

/**
 * POST /authorize
 * checkPin(request, pin) → 'ok' | 'bad' | 'many' — ใช้ samePin + PIN_LIMITER ตัวเดียวกับ /api/auth/pin
 */
export async function authorizePost(request, env, checkPin) {
    try {
        const oauth = env.OAUTH_PROVIDER;
        const form = await request.formData();
        const handle = String(form.get('handle') || '');
        if (form.get('decision') !== 'approve') {
            const denied = await oauth.denyConsent(request, handle);
            return new Response(null, { status: 302, headers: denied.headers });
        }
        const pin = await checkPin(request, String(form.get('pin') || ''));
        if (pin !== 'ok') {
            // PIN ผิด: ยังไม่แตะ handle — เริ่มหน้าใหม่จากคำขอเดิม (handle ใหม่) พร้อมข้อความ
            const q = new URLSearchParams(String(form.get('q') || ''));
            q.set('pin_error', pin);
            return new Response(null, { status: 303, headers: { Location: '/authorize?' + q.toString() } });
        }
        // ให้ scope crm เสมอ (แอปบางตัวไม่ขอ scope มา) + offline_access ถ้าแอปขอ refresh token
        const asked = (new URLSearchParams(String(form.get('q') || '')).get('scope') || '').split(' ');
        const approved = await oauth.approveConsent(request, handle, {
            scope: asked.includes('offline_access') ? [SCOPE, 'offline_access'] : [SCOPE],
        });
        const client = await oauth.lookupClient(approved.request.clientId);
        const clientName = String((client && client.clientName) || 'AI').slice(0, 40);
        const { redirectTo } = await oauth.completeAuthorization({
            request: approved.request,
            userId: 'team',
            metadata: { clientName },
            scope: approved.request.scope,
            props: { clientName },
        });
        approved.headers.set('Location', redirectTo);
        return new Response(null, { status: 302, headers: approved.headers });
    } catch (e) { return handleOAuthError(e); }
}
