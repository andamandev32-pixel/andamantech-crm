/**
 * MCP server ของ CRM — ให้ ChatGPT / Claude อ่านและแก้ข้อมูลผ่าน connector
 *
 * stateless: ทุก HTTP request สร้าง McpServer + transport ใหม่ (Workers ไม่มี memory ข้าม request)
 * ทุกการเขียนผ่าน store.push() ตัวเดียวกับหน้าเว็บ → ได้ seq ใหม่ หน้าเว็บของทีมเห็นภายในรอบ poll (20 วินาที)
 * ชนกันระดับ record = ใครส่งทีหลังชนะ เหมือนหน้าเว็บ
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { CfWorkerJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/cfworker-provider.js';
import { z } from 'zod';
import store from '../services/doc-store.js';
import {
    ENUMS, CLOSED_STAGES, PREFIX, UserError, blank, validateFields, jobSideEffects, nowISO, today, uid,
} from './model.js';

const COLLS = ['customers', 'contacts', 'jobs', 'activities', 'plans'];

/* ── อ่านสถานะ ──────────────────────────────────────────────── */

async function loadState(db) {
    const doc = await store.loadDoc(db);
    if (!doc) throw new UserError('ยังไม่มีข้อมูล CRM บน server');
    const byId = {};
    for (const c of COLLS) byId[c] = new Map((doc.records[c] || []).map(r => [r.id, r]));
    return { doc, r: doc.records, byId };
}

const norm = s => String(s || '').toLowerCase().replace(/\s+/g, '');
const ownerNames = st => (st.r.owners || []).filter(o => o.active !== false).map(o => o.short || o.name);
const defaultOwner = st => (st.doc.settings && st.doc.settings.defaultOwner) || ownerNames(st)[0] || '';
const custName = (st, id) => (id && st.byId.customers.get(id) || {}).name || null;

function custSummary(c) {
    return {
        id: c.id, name: c.name, province: c.province, customerGroup: c.customerGroup, priority: c.priority,
        leadStatus: c.leadStatus, salesOwner: c.salesOwner, lastContactAt: c.lastContactAt,
        nextActionAt: c.nextActionAt, nextActionNote: c.nextActionNote, active: c.active,
    };
}
function jobSummary(j, st) {
    return {
        id: j.id, customerName: j.customerName, customerId: j.customerId, product: j.product,
        productGroup: j.productGroup, value: j.value, stage: j.stage, stageTH: ENUMS.stage[j.stage],
        workStatus: j.workStatus, interest: j.interest, budgetCode: j.budgetCode, budgetYear: j.budgetYear,
        assignedTo: j.assignedTo, waitingFor: j.waitingFor || undefined, blockReason: j.blockReason || undefined,
        updatedAt: j.updatedAt,
    };
}
const actSummary = (a, st) => ({ ...a, customerName: custName(st, a.customerId) });
const planSummary = (p, st) => {
    const { cal, ...rest } = p;
    return { ...rest, customerName: custName(st, p.customerId) };
};

/* ── เขียน ─────────────────────────────────────────────────── */

async function commit(db, st, by, upserts, deletes) {
    const out = await store.push(db, { docId: st.doc.docId, since: st.doc.seq, by, upserts, deletes });
    return out.seq;
}

/** สร้างหรือแก้ record หนึ่งตัว: ไม่มี id = สร้าง, มี id = patch เฉพาะฟิลด์ที่ส่งมา */
function upsert(st, coll, id, fields, by) {
    const errs = validateFields(coll, fields, st);
    if (id && !st.byId[coll].has(id)) errs.unshift(`ไม่พบ ${coll} id=${id}`);
    if (errs.length) throw new UserError(errs.join('\n'));
    const old = id ? st.byId[coll].get(id) : null;
    const rec = old ? { ...old, ...fields, updatedAt: nowISO() } : { ...blank(coll), ...fields, id: uid(PREFIX[coll]) };
    return { old, rec };
}

/* ── ผลลัพธ์ tool ──────────────────────────────────────────── */

const ok = data => ({ content: [{ type: 'text', text: JSON.stringify(data) }] });
const err = msg => ({ isError: true, content: [{ type: 'text', text: msg }] });

/** ห่อ handler: เปิด DB ต่อ call, error ทุกแบบกลายเป็นข้อความให้ AI อ่าน ไม่ใช่ 500 */
function tool(deps, fn) {
    return async args => {
        try { return ok(await deps.withDb(db => fn(db, args))); }
        catch (e) {
            if (!(e instanceof UserError) && !e.status) console.error('[mcp]', e);
            return err(e.message || 'ทำรายการไม่สำเร็จ');
        }
    };
}

const fieldsArg = (coll, extra) => z.record(z.string(), z.any()).describe(
    `ฟิลด์ของ ${coll} ที่จะตั้ง (ส่งเฉพาะที่ต้องการเปลี่ยน) ดูชื่อฟิลด์และค่า enum ได้จาก crm_overview` + (extra ? ' · ' + extra : ''));
const READ = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };

/* ── สร้าง server ──────────────────────────────────────────── */

export function buildServer(deps) {
    const by = deps.by;
    const server = new McpServer(
        { name: 'andamantech-crm', version: '1.0.0' },
        {
            jsonSchemaValidator: new CfWorkerJsonSchemaValidator(),
            instructions:
                'CRM งานขายของ AndamanTech (ลูกค้า = โรงพยาบาลเขต กทม. และปริมณฑล) ' +
                'เรียก crm_overview ก่อนเพื่อดูค่า enum, ชื่อเจ้าของงาน และวันนี้ ' +
                'การแก้ทุกครั้งทีมเห็นในหน้าเว็บภายใน 20 วินาที · ก่อนลบอะไรต้องยืนยันกับผู้ใช้ก่อนเสมอ · ตอบผู้ใช้เป็นภาษาไทย',
        });

    /* ---------- อ่าน ---------- */

    server.registerTool('crm_overview', {
        title: 'ภาพรวม CRM',
        description: 'ภาพรวม: จำนวนลูกค้า/งาน/กิจกรรม, งานแยกตาม stage, การติดตามที่เลยกำหนด, รายชื่อเจ้าของงาน (owner) และค่า enum ทุกฟิลด์ พร้อมความหมายภาษาไทย · เรียกก่อน tool อื่น',
        inputSchema: {},
        annotations: READ,
    }, tool(deps, async db => {
        const st = await loadState(db);
        const t = today();
        const count = (arr, k) => arr.reduce((m, x) => (m[x[k]] = (m[x[k]] || 0) + 1, m), {});
        const fieldNames = Object.fromEntries(COLLS.map(c => [c, Object.keys(blank(c))]));
        return {
            today: t,
            owners: ownerNames(st), defaultOwner: defaultOwner(st),
            counts: Object.fromEntries(COLLS.map(c => [c, st.r[c].length])),
            customersByLeadStatus: count(st.r.customers.filter(c => c.active !== false), 'leadStatus'),
            jobsByStage: count(st.r.jobs, 'stage'),
            overdueFollowUps: st.r.activities.filter(a => a.status !== 'done' && a.followUpAt && a.followUpAt.slice(0, 10) < t).length,
            openPlansThisWeek: st.r.plans.filter(p => !p.done && p.bucket === 'W1').length,
            enums: ENUMS, fieldNames,
        };
    }));

    server.registerTool('search_customers', {
        title: 'ค้นหาลูกค้า',
        description: 'ค้นหาลูกค้า (โรงพยาบาล) ด้วยชื่อ/ชื่อย่อ/จังหวัด/หมายเหตุ และกรองตาม priority, leadStatus, salesOwner, customerGroup · คืนรายการย่อ ใช้ get_customer ดูรายละเอียด',
        inputSchema: {
            query: z.string().optional().describe('คำค้น เช่น "ภัทร" หรือ "นนทบุรี"'),
            priority: z.enum(['A', 'B', 'C']).optional(),
            leadStatus: z.enum(['new', 'contacted', 'presented']).optional(),
            salesOwner: z.string().optional(),
            customerGroup: z.string().optional(),
            includeInactive: z.boolean().optional(),
            limit: z.number().int().min(1).max(200).optional().describe('ค่าเริ่มต้น 30'),
        },
        annotations: READ,
    }, tool(deps, async (db, a) => {
        const st = await loadState(db);
        const q = norm(a.query);
        const hits = st.r.customers.filter(c =>
            (a.includeInactive || c.active !== false) &&
            (!a.priority || c.priority === a.priority) &&
            (!a.leadStatus || c.leadStatus === a.leadStatus) &&
            (!a.salesOwner || c.salesOwner === a.salesOwner) &&
            (!a.customerGroup || c.customerGroup === a.customerGroup) &&
            (!q || [c.name, ...(c.aliases || []), c.province, c.zone, c.remark, c.approachNote].some(s => norm(s).includes(q))));
        const limit = a.limit || 30;
        return { total: hits.length, shown: Math.min(limit, hits.length), customers: hits.slice(0, limit).map(custSummary) };
    }));

    server.registerTool('get_customer', {
        title: 'ดูลูกค้า',
        description: 'รายละเอียดลูกค้าหนึ่งราย พร้อมผู้ติดต่อ, ประวัติการติดต่อ (ใหม่สุดก่อน), แผนงาน และงานขาย (jobs) ที่ผูกอยู่',
        inputSchema: { id: z.string().describe('id ลูกค้า เช่น C-xxxx (หาได้จาก search_customers)') },
        annotations: READ,
    }, tool(deps, async (db, { id }) => {
        const st = await loadState(db);
        const c = st.byId.customers.get(id);
        if (!c) throw new UserError(`ไม่พบลูกค้า id=${id}`);
        const byDate = (x, y) => String(y.date || y.dueDate || '').localeCompare(String(x.date || x.dueDate || ''));
        return {
            customer: c,
            contacts: st.r.contacts.filter(k => k.customerId === id),
            activities: st.r.activities.filter(x => x.customerId === id).sort(byDate),
            plans: st.r.plans.filter(p => p.customerId === id).sort(byDate).map(p => planSummary(p, st)),
            jobs: st.r.jobs.filter(j => j.customerId === id).map(j => jobSummary(j, st)),
        };
    }));

    server.registerTool('list_jobs', {
        title: 'รายการงานขาย',
        description: 'งานขาย (pipeline) กรองตาม stage, workStatus, ผู้รับผิดชอบ, คำค้น · ค่าเริ่มต้นไม่รวมงานที่ปิดแล้ว (S9 แพ้, S10 พักไว้)',
        inputSchema: {
            stage: z.string().optional().describe('เช่น S4'),
            workStatus: z.enum(['active', 'waiting', 'blocked', 'hold', 'done']).optional(),
            assignedTo: z.string().optional(),
            query: z.string().optional().describe('ค้นในชื่อลูกค้า สินค้า รายละเอียด'),
            includeClosed: z.boolean().optional(),
        },
        annotations: READ,
    }, tool(deps, async (db, a) => {
        const st = await loadState(db);
        const q = norm(a.query);
        const jobs = st.r.jobs.filter(j =>
            (a.includeClosed || a.stage || !CLOSED_STAGES.includes(j.stage)) &&
            (!a.stage || j.stage === a.stage) &&
            (!a.workStatus || j.workStatus === a.workStatus) &&
            (!a.assignedTo || (j.assignedTo || []).includes(a.assignedTo)) &&
            (!q || [j.customerName, j.product, j.detail, j.remark, j.intel].some(s => norm(s).includes(q))));
        const value = jobs.reduce((s, j) => s + (Number(j.value) || 0), 0);
        return { total: jobs.length, totalValue: value, jobs: jobs.map(j => jobSummary(j, st)) };
    }));

    server.registerTool('get_job', {
        title: 'ดูงานขาย',
        description: 'รายละเอียดงานขายหนึ่งงานครบทุกฟิลด์ รวมประวัติการเปลี่ยน stage และแผนงานที่ผูกอยู่',
        inputSchema: { id: z.string().describe('id งาน เช่น J-xxxx') },
        annotations: READ,
    }, tool(deps, async (db, { id }) => {
        const st = await loadState(db);
        const j = st.byId.jobs.get(id);
        if (!j) throw new UserError(`ไม่พบงาน id=${id}`);
        return { job: j, plans: st.r.plans.filter(p => p.jobId === id).map(p => planSummary(p, st)) };
    }));

    server.registerTool('list_activities', {
        title: 'รายการการติดต่อ',
        description: 'บันทึกการติดต่อลูกค้า (activities) กรองตามลูกค้า, สถานะ, ผู้รับผิดชอบ, ช่วงวันที่ติดต่อ · overdueOnly=true = ยังไม่ปิดและ followUpAt เลยกำหนดแล้ว (ใช้ตอบ "ต้องตามใครบ้าง")',
        inputSchema: {
            customerId: z.string().optional(),
            status: z.enum(['todo', 'waiting', 'done']).optional(),
            owner: z.string().optional(),
            from: z.string().optional().describe('วันที่ติดต่อตั้งแต่ YYYY-MM-DD'),
            to: z.string().optional().describe('ถึง YYYY-MM-DD'),
            overdueOnly: z.boolean().optional(),
            limit: z.number().int().min(1).max(300).optional().describe('ค่าเริ่มต้น 50'),
        },
        annotations: READ,
    }, tool(deps, async (db, a) => {
        const st = await loadState(db);
        const t = today();
        const list = st.r.activities.filter(x =>
            (!a.customerId || x.customerId === a.customerId) &&
            (!a.status || x.status === a.status) &&
            (!a.owner || x.owner === a.owner) &&
            (!a.from || String(x.date || '') >= a.from) &&
            (!a.to || String(x.date || '') <= a.to) &&
            (!a.overdueOnly || (x.status !== 'done' && x.followUpAt && x.followUpAt.slice(0, 10) < t)))
            .sort((x, y) => String(y.date || '').localeCompare(String(x.date || '')));
        const limit = a.limit || 50;
        return { today: t, total: list.length, activities: list.slice(0, limit).map(x => actSummary(x, st)) };
    }));

    server.registerTool('list_plans', {
        title: 'รายการแผนงาน',
        description: 'แผนงาน/งานที่ต้องทำ (plans) กรองตามช่วงวันที่ (ใช้ dueDate ถ้ามี ไม่งั้น startDate), ผู้รับผิดชอบ, ลูกค้า, ถัง (W1/M0/M1), ทำแล้วหรือยัง',
        inputSchema: {
            from: z.string().optional().describe('YYYY-MM-DD'),
            to: z.string().optional().describe('YYYY-MM-DD'),
            owner: z.string().optional(),
            customerId: z.string().optional(),
            bucket: z.enum(['W1', 'M0', 'M1']).optional(),
            done: z.boolean().optional(),
        },
        annotations: READ,
    }, tool(deps, async (db, a) => {
        const st = await loadState(db);
        const when = p => String(p.dueDate || p.startDate || '');
        const list = st.r.plans.filter(p =>
            (!a.owner || p.owner === a.owner) &&
            (!a.customerId || p.customerId === a.customerId) &&
            (!a.bucket || p.bucket === a.bucket) &&
            (a.done === undefined || !!p.done === a.done) &&
            (!a.from || (when(p) && when(p) >= a.from)) &&
            (!a.to || (when(p) && when(p) <= a.to)))
            .sort((x, y) => when(x).localeCompare(when(y)));
        return { today: today(), total: list.length, plans: list.map(p => planSummary(p, st)) };
    }));

    /* ---------- เขียน ---------- */

    server.registerTool('save_customer', {
        title: 'เพิ่ม/แก้ลูกค้า',
        description: 'ไม่ใส่ id = เพิ่มลูกค้าใหม่ (ต้องมี fields.name) · ใส่ id = แก้เฉพาะฟิลด์ที่ส่งมา · ก่อนเพิ่มใหม่ให้ search_customers ก่อนว่ามีอยู่แล้วหรือไม่ กันทะเบียนซ้ำ',
        inputSchema: { id: z.string().optional(), fields: fieldsArg('customers') },
        annotations: WRITE,
    }, tool(deps, async (db, { id, fields }) => {
        const st = await loadState(db);
        if (!id && !String(fields.name || '').trim()) throw new UserError('ลูกค้าใหม่ต้องมี fields.name');
        const { rec } = upsert(st, 'customers', id, fields, by);
        const seq = await commit(db, st, by, { customers: [rec] });
        return { saved: rec, seq };
    }));

    server.registerTool('save_contact', {
        title: 'เพิ่ม/แก้ผู้ติดต่อ',
        description: 'ผู้ติดต่อของลูกค้า · ไม่ใส่ id = เพิ่มใหม่ (ต้องมี fields.customerId และ fields.name; คนแรกของลูกค้าเป็นผู้ติดต่อหลักอัตโนมัติ) · ใส่ id = แก้เฉพาะฟิลด์ที่ส่งมา',
        inputSchema: { id: z.string().optional(), fields: fieldsArg('contacts') },
        annotations: WRITE,
    }, tool(deps, async (db, { id, fields }) => {
        const st = await loadState(db);
        if (!id && (!fields.customerId || !String(fields.name || '').trim())) throw new UserError('ผู้ติดต่อใหม่ต้องมี fields.customerId และ fields.name');
        const { rec } = upsert(st, 'contacts', id, fields, by);
        if (!id && !('isPrimary' in fields)) rec.isPrimary = !st.r.contacts.some(k => k.customerId === rec.customerId);
        const seq = await commit(db, st, by, { contacts: [rec] });
        return { saved: rec, seq };
    }));

    server.registerTool('save_job', {
        title: 'เพิ่ม/แก้งานขาย',
        description: 'งานขายใน pipeline · ไม่ใส่ id = เพิ่มใหม่ (ควรมี customerName, product, customerId ถ้ามีในทะเบียน) · ใส่ id = แก้เฉพาะฟิลด์ที่ส่งมา · เปลี่ยน stage ระบบบันทึกประวัติให้เอง · workStatus waiting/blocked/hold ควรใส่ waitingFor หรือ blockReason ด้วย',
        inputSchema: { id: z.string().optional(), fields: fieldsArg('jobs', 'value เป็นบาท (ตัวเลข) · assignedTo เป็น array ชื่อ owner') },
        annotations: WRITE,
    }, tool(deps, async (db, { id, fields }) => {
        const st = await loadState(db);
        const { old, rec } = upsert(st, 'jobs', id, fields, by);
        if (old) {
            jobSideEffects(old, rec, fields, st.doc.meta || {}, by);
        } else {
            if (!rec.customerName && rec.customerId) rec.customerName = custName(st, rec.customerId) || '';
            if (!rec.customerName) throw new UserError('งานใหม่ต้องมี fields.customerName หรือ fields.customerId');
            if (!('assignedTo' in fields) && defaultOwner(st)) rec.assignedTo = [defaultOwner(st)];
            rec.seedBatch = 'manual';
            rec.isNewThisWeek = true; rec.newSince = nowISO();
            rec.stageHistory = [{ stage: rec.stage, from: null, at: nowISO(), weekOf: (st.doc.meta || {}).weekOf || null, note: 'สร้างผ่าน ' + by }];
            if (rec.budgetCode === 'Level 1' && !rec.budgetYear) rec.budgetYear = '2569';
            if (['waiting', 'blocked', 'hold'].includes(rec.workStatus)) rec.statusSince = nowISO();
        }
        const seq = await commit(db, st, by, { jobs: [rec] });
        return { saved: rec, seq };
    }));

    server.registerTool('log_activity', {
        title: 'บันทึก/แก้การติดต่อ',
        description: 'บันทึกการติดต่อลูกค้า (โทร, LINE, เข้าพบ, เดโม ...) · ไม่ใส่ id = บันทึกใหม่ (ต้องมี fields.customerId และ fields.topic; date ว่าง = วันนี้) · ใส่ id = แก้ · tasks = งานต่อเนื่องที่จะสร้างเป็นแผนงานผูกกับการติดต่อนี้ (เช่น "ส่งใบเสนอราคา" dueDate 2026-12-20) · ลูกค้าที่ยังเป็น new จะขยับเป็น contacted ให้เอง',
        inputSchema: {
            id: z.string().optional(),
            fields: fieldsArg('activities', 'channel: walkin/call/line/email/meet/demo/other · status: todo/waiting/done'),
            tasks: z.array(z.object({
                action: z.string().describe('สิ่งที่ต้องทำ'),
                dueDate: z.string().optional().describe('YYYY-MM-DD'),
                startDate: z.string().optional(), startTime: z.string().optional().describe('HH:MM'),
                endTime: z.string().optional(), owner: z.string().optional(),
                bucket: z.enum(['W1', 'M0', 'M1']).optional(), notes: z.string().optional(), location: z.string().optional(),
            })).optional(),
        },
        annotations: WRITE,
    }, tool(deps, async (db, { id, fields, tasks }) => {
        const st = await loadState(db);
        if (!id && (!fields.customerId || !String(fields.topic || '').trim())) throw new UserError('การติดต่อใหม่ต้องมี fields.customerId และ fields.topic');
        const { rec } = upsert(st, 'activities', id, fields, by);
        if (!id) {
            if (!rec.date) rec.date = today();
            if (!rec.owner) rec.owner = defaultOwner(st);
            if (rec.status === 'done' && !rec.doneDate) rec.doneDate = today();
        }
        const upserts = { activities: [rec] };
        // SP.Act.noteContact — มีเนื้อหาแล้ว = ไม่ใช่ lead ใหม่ (ขยับขาเดียว new → contacted)
        const c = rec.customerId && st.byId.customers.get(rec.customerId);
        if (c && c.leadStatus === 'new' && String(rec.topic || '').trim()) {
            upserts.customers = [{ ...c, leadStatus: 'contacted', updatedAt: nowISO() }];
        }
        // SP.Act.spawnTasks
        const plans = (tasks || []).filter(t => String(t.action || '').trim()).map(t => {
            for (const k of ['dueDate', 'startDate']) if (t[k] && !/^\d{4}-\d{2}-\d{2}$/.test(t[k])) throw new UserError(`tasks.${k} ต้องเป็น YYYY-MM-DD`);
            return {
                ...blank('plans'), id: uid('P'),
                jobId: rec.jobId || null, customerId: rec.customerId || null, activityId: rec.id,
                action: String(t.action).trim(), owner: t.owner || rec.owner || defaultOwner(st),
                bucket: t.bucket || 'W1', startDate: t.startDate || null, dueDate: t.dueDate || null,
                startTime: t.startTime || null, endTime: t.endTime || null, allDay: !t.startTime,
                notes: t.notes || '', location: t.location || custName(st, rec.customerId) || '',
            };
        });
        if (plans.length) upserts.plans = plans;
        const seq = await commit(db, st, by, upserts);
        return { saved: rec, leadStatusChanged: !!upserts.customers, plansCreated: plans, seq };
    }));

    server.registerTool('mark_activity_done', {
        title: 'ปิดการติดต่อ',
        description: 'ทำเครื่องหมายว่าการติดต่อนี้ทำแล้ว (status=done) และบันทึกวันที่ทำจริง (ค่าเริ่มต้น = วันนี้)',
        inputSchema: { id: z.string(), doneDate: z.string().optional().describe('YYYY-MM-DD'), result: z.string().optional().describe('ผลที่ได้ (ถ้ามี)') },
        annotations: WRITE,
    }, tool(deps, async (db, { id, doneDate, result }) => {
        const st = await loadState(db);
        const a = st.byId.activities.get(id);
        if (!a) throw new UserError(`ไม่พบการติดต่อ id=${id}`);
        const fields = { status: 'done', doneDate: doneDate || a.doneDate || today() };
        if (result !== undefined) fields.result = result;
        const { rec } = upsert(st, 'activities', id, fields, by);
        const seq = await commit(db, st, by, { activities: [rec] });
        return { saved: rec, seq };
    }));

    server.registerTool('save_plan', {
        title: 'เพิ่ม/แก้แผนงาน',
        description: 'แผนงาน/สิ่งที่ต้องทำ · ไม่ใส่ id = เพิ่มใหม่ (ต้องมี fields.action) · ใส่ id = แก้ · ทำเสร็จแล้วส่ง fields.done=true · bucket W1=สัปดาห์นี้ M0=เดือนนี้ M1=ระยะต่อไป',
        inputSchema: { id: z.string().optional(), fields: fieldsArg('plans', 'startTime/endTime เป็น HH:MM') },
        annotations: WRITE,
    }, tool(deps, async (db, { id, fields }) => {
        const st = await loadState(db);
        if (!id && !String(fields.action || '').trim()) throw new UserError('แผนงานใหม่ต้องมี fields.action');
        const { rec } = upsert(st, 'plans', id, fields, by);
        if (!id) {
            rec.seedBatch = 'manual';
            if (!rec.owner) rec.owner = defaultOwner(st);
            if (!rec.location && rec.customerId) rec.location = custName(st, rec.customerId) || '';
            if (!('allDay' in fields)) rec.allDay = !rec.startTime;
        }
        const seq = await commit(db, st, by, { plans: [rec] });
        return { saved: rec, seq };
    }));

    server.registerTool('delete_record', {
        title: 'ลบข้อมูล',
        description: 'ลบ record ถาวร — ต้องยืนยันกับผู้ใช้ก่อนเรียกทุกครั้ง · ลบลูกค้า = ลบผู้ติดต่อและบันทึกการติดต่อของลูกค้านั้นด้วย แต่งานขายและแผนงานยังอยู่ (ตัดการผูกออก) · ลบการติดต่อ = แผนงานที่แตกออกมายังอยู่',
        inputSchema: {
            collection: z.enum(['customers', 'contacts', 'jobs', 'activities', 'plans']),
            id: z.string(),
        },
        annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    }, tool(deps, async (db, { collection, id }) => {
        const st = await loadState(db);
        const target = st.byId[collection].get(id);
        if (!target) throw new UserError(`ไม่พบ ${collection} id=${id}`);
        const t = nowISO();
        const deletes = { [collection]: [id] };
        const upserts = {};
        const unlink = (coll, field) => {
            const hit = st.r[coll].filter(x => x[field] === id && !(deletes[coll] || []).includes(x.id));
            if (hit.length) upserts[coll] = (upserts[coll] || []).concat(hit.map(x => ({ ...x, [field]: null, updatedAt: t })));
        };
        // ล้อ SP.Cust.removeCustomer / removeContact, SP.Act.remove
        if (collection === 'customers') {
            deletes.contacts = st.r.contacts.filter(k => k.customerId === id).map(k => k.id);
            deletes.activities = st.r.activities.filter(a => a.customerId === id).map(a => a.id);
            unlink('jobs', 'customerId'); unlink('plans', 'customerId');
        }
        if (collection === 'contacts') unlink('activities', 'contactId');
        if (collection === 'activities') unlink('plans', 'activityId');
        const seq = await commit(db, st, by, upserts, deletes);
        return {
            deleted: { collection, id, name: target.name || target.customerName || target.topic || target.action },
            alsoDeleted: Object.fromEntries(Object.entries(deletes).filter(([c]) => c !== collection).map(([c, ids]) => [c, ids.length])),
            unlinked: Object.fromEntries(Object.entries(upserts).map(([c, xs]) => [c, xs.length])),
            seq,
        };
    }));

    return server;
}

/** รับ HTTP request ที่ /mcp (ผ่าน OAuth มาแล้ว) */
export async function handleMcp(request, deps) {
    const server = buildServer(deps);
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    return transport.handleRequest(request);
}

