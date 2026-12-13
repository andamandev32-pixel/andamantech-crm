/**
 * กฎข้อมูล CRM ฝั่ง server — ล้อตาม public/index.html เพื่อให้ record ที่ AI สร้าง/แก้
 * หน้าตาเหมือนที่หน้าเว็บสร้างเองทุกอย่าง (ฟิลด์ครบ, id รูปแบบเดิม, ผลข้างเคียงเดิม)
 *
 * แหล่งอ้างอิงใน public/index.html:
 *   enum      → STAGES, WORK_STATUS, INTERESTS, BUDGET_CODES, PRODUCT_GROUPS, BUCKETS, LEAD_STATUS, PRIORITIES, ACT_CHANNELS, ACT_STATUS
 *   blank*()  → SP.Norm.blankJob / blankCustomer / blankContact / blankActivity, SP.Act.spawnTasks (plan)
 *   ผลข้างเคียง → SP.Hooks.before ของ jobs (stageHistory, statusSince, newSince, budgetYear),
 *               SP.Act.noteContact (lead new → contacted), SP.Act.markDone, SP.Cust.removeCustomer ...
 * แก้ enum หรือฟิลด์ในหน้าเว็บเมื่อไหร่ ต้องแก้ที่นี่ด้วย
 */

export const ENUMS = {
    stage: {
        S0: 'ระบุเป้าหมาย (Lead ยังไม่ได้ติดต่อ)', S1: 'สำรวจความต้องการ', S2: 'รอสาธิตระบบ (Trial)',
        S3: 'กำลังสาธิตระบบ (Trial)', S4: 'ร่าง TOR / ใบเสนอราคา', S5: 'พิจารณาใบเสนอราคา',
        S6: 'อยู่ในกระบวนการจัดซื้อ / e-bidding', S7: 'โครงการที่กำลังดำเนินงาน (ชนะแล้ว)',
        S8: 'ส่งมอบแล้ว', S9: 'ไม่สำเร็จ / สูญเสียโครงการ', S10: 'ไม่ได้ทำต่อ / รอไม่มีกำหนด',
    },
    workStatus: { active: 'ดำเนินการปกติ', waiting: 'รอ', blocked: 'หยุด', hold: 'Hold — ยังไม่มีข้อสรุป', done: 'จบงานแล้ว' },
    interest: { hot: 'สนใจมาก', warm: 'สนใจ', cold: 'ยังเย็น' },
    budgetCode: {
        'Level 1': 'มีงบปี 69 รอประมูล', 'Level 2': 'อยู่ในแผนงบประมาณจริงแล้ว', 'Level 3': 'ตั้งเป้า Push เข้าแผนงบปี',
        'Level 4': 'มีความต้องการ ยังไม่วางแผน', 'Level 5': 'จัดหาด่วน ไม่อยู่ในแผน',
    },
    productGroup: { MEDIQ: 'MediQ / ระบบคิว', HIS: 'MediCore / HIS', ERP: 'ERP', Custom: 'Customize', KIOSK: 'ตู้คีออส / ฮาร์ดแวร์' },
    customerGroup: { 'ทหารบก': 'ทหารบก', 'รพ.รัฐ': 'รพ.รัฐ', 'รพ.เอกชน': 'รพ.เอกชน' },
    leadStatus: { new: 'ยังไม่ติดต่อ', contacted: 'ติดต่อแล้ว', presented: 'นำเสนอแล้ว' },
    priority: { A: 'A — เข้าก่อน', B: 'B — รองลงมา', C: 'C — ไว้ทีหลัง' },
    channel: { walkin: 'Walk-in', call: 'โทร', line: 'LINE', email: 'อีเมล', meet: 'เข้าพบ/นัด', demo: 'สาธิตระบบ', other: 'อื่นๆ' },
    activityStatus: { todo: 'ยังไม่ทำ', waiting: 'รอตอบ', done: 'ทำแล้ว' },
    bucket: { W1: 'แผนสัปดาห์นี้', M0: 'แผนเดือนนี้', M1: 'แผนในระยะต่อไป' },
};
export const CLOSED_STAGES = ['S9', 'S10'];
const NEEDS_REASON = ['waiting', 'blocked', 'hold'];

/** ฟิลด์ไหนต้องเป็นค่าใน enum ไหน */
const ENUM_FIELDS = {
    customers: { leadStatus: 'leadStatus', priority: 'priority', customerGroup: 'customerGroup' },
    jobs: { stage: 'stage', workStatus: 'workStatus', interest: 'interest', budgetCode: 'budgetCode',
            productGroup: 'productGroup', customerGroup: 'customerGroup' },
    activities: { channel: 'channel', status: 'activityStatus' },
    plans: { bucket: 'bucket' },
    contacts: {},
};
/** ฟิลด์วันที่ (YYYY-MM-DD) */
const DATE_FIELDS = {
    customers: ['lastContactAt', 'nextActionAt'],
    jobs: ['trialRequestedAt', 'trialPlannedDate', 'trialStart', 'trialEnd', 'deliveredAt', 'paidAt', 'parkedAt', 'reviveOn'],
    activities: ['date', 'doneDate', 'followUpAt'],
    plans: ['startDate', 'dueDate'],
    contacts: [],
};
/** ฟิลด์ที่อ้าง id ของ collection อื่น */
export const REF_FIELDS = {
    customers: {},
    contacts: { customerId: 'customers' },
    jobs: { customerId: 'customers' },
    activities: { customerId: 'customers', contactId: 'contacts', jobId: 'jobs' },
    plans: { customerId: 'customers', jobId: 'jobs', activityId: 'activities' },
};
/** ระบบเป็นคนดูแล — AI ส่งมาก็ไม่รับ */
const SYSTEM_FIELDS = ['id', 'seedBatch', 'importKey', 'createdAt', 'updatedAt', 'stageHistory', 'statusSince', 'newSince', 'cal'];

/** error ที่เกิดจากข้อมูลที่ส่งมา — ตอบกลับให้ AI แก้เอง ไม่ต้อง log เป็นบั๊ก */
export class UserError extends Error {}

export const nowISO = () => new Date().toISOString();
/** วันนี้ตามเวลาไทย — Worker รันเป็น UTC แต่ทีมนับวันแบบไทย */
export const today = () => new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10);
/** รูปแบบเดียวกับ SP.U.uid ของหน้าเว็บ */
export const uid = prefix => prefix + '-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
export const PREFIX = { customers: 'C', contacts: 'K', jobs: 'J', activities: 'A', plans: 'P' };

/** record เปล่าที่มีทุกฟิลด์ — ค่าเริ่มต้นเดียวกับ SP.Norm.blank*() */
export function blank(coll) {
    const t = nowISO();
    switch (coll) {
        case 'customers': return {
            id: '', seedBatch: '', name: '', aliases: [],
            zone: '', province: '', hospitalType: '', ownerType: '', ownerGroup: '', schemes: '',
            approachDept: '', approachNote: '', fitProducts: '', productGroups: [],
            customerGroup: 'รพ.รัฐ', priority: 'B', bedSize: null,
            leadStatus: 'new', salesOwner: '',
            lastContactAt: null, nextActionAt: null, nextActionNote: '',
            lineNote: '', sourceUrl: '', remark: '',
            registry: { action: '', similarity: '', reason: '', reviewedAt: null },
            active: true, createdAt: t, updatedAt: t,
        };
        case 'contacts': return {
            id: '', customerId: '', name: '', role: '', phone: '', email: '', line: '',
            isPrimary: false, note: '', active: true, createdAt: t, updatedAt: t,
        };
        case 'jobs': return {
            id: '', seedBatch: '',
            customerName: '', customerGroup: 'รพ.รัฐ', province: '', sectionLabel: '', bedSize: null,
            trialRequestedAt: null, trialPlannedDate: null, trialStart: null, trialEnd: null,
            contacts: [], incumbent: '', intel: '', relatedTo: [], egpProjectId: '',
            product: '', productGroup: 'Custom', value: 0,
            stage: 'S0', budgetCode: 'Level 4', budgetYear: '',
            expectedRevenue: null, salesStatus: '', detail: '', remark: '',
            assignedTo: [], interest: 'cold',
            isNewThisWeek: false, newSince: null, workStatus: 'active',
            blockReason: '', waitingFor: '', waitingOn: '', statusSince: null,
            deliveredAt: null, paid: false, paidAt: null,
            parkedAt: null, parkReason: '', reviveOn: null,
            presentVisible: true, presentOrder: null, highlight: false, weekNote: '',
            stageHistory: [], customerId: null, createdAt: t, updatedAt: t,
        };
        case 'activities': return {
            id: '', seedBatch: '', importKey: '',
            customerId: null, contactId: null, jobId: null,
            date: null, doneDate: null, channel: 'other', channelNote: '',
            topic: '', result: '', nextAction: '', followUpAt: null, followUpNote: '',
            status: 'todo', owner: '', lineNote: '', createdAt: t, updatedAt: t,
        };
        case 'plans': return {
            id: '', seedBatch: '', jobId: null, customerId: null, activityId: null,
            kind: 'task', action: '', owner: '', bucket: 'W1',
            startDate: null, dueDate: null, startTime: null, endTime: null, allDay: true,
            notes: '', location: '', done: false,
            cal: { eventId: null, calendarId: null, etag: null, syncedAt: null, syncHash: null, state: 'none' },
            createdAt: t, updatedAt: t,
        };
    }
    throw new UserError('ไม่รู้จัก collection ' + coll);
}

const typeOf = v => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);

/**
 * ตรวจ fields ที่ AI ส่งมาเทียบกับ record เปล่าของ collection นั้น
 * คืน array ข้อความ error (ว่าง = ผ่าน) — เขียนให้ AI อ่านแล้วแก้ต่อเองได้
 */
export function validateFields(coll, fields, state) {
    const errs = [];
    const shape = blank(coll);
    for (const [k, v] of Object.entries(fields)) {
        if (SYSTEM_FIELDS.includes(k)) { errs.push(`ฟิลด์ ${k} ระบบดูแลเอง ห้ามส่งมา`); continue; }
        if (!(k in shape)) { errs.push(`ไม่มีฟิลด์ ${k} ใน ${coll} (ฟิลด์ที่ใช้ได้: ${Object.keys(shape).filter(x => !SYSTEM_FIELDS.includes(x)).join(', ')})`); continue; }
        const want = typeOf(shape[k]), got = typeOf(v);
        // ค่าเริ่มต้น null = ฟิลด์ที่ว่างได้ (วันที่, ตัวเลข, id อ้างอิง)
        const ok = want === 'null' ? ['null', 'string', 'number'].includes(got)
                 : want === 'number' ? ['number', 'null'].includes(got)
                 : want === 'string' ? got === 'string'
                 : want === got;
        if (!ok) { errs.push(`${k} ต้องเป็น ${want === 'null' ? 'string/number หรือ null' : want} แต่ได้ ${got}`); continue; }
        const en = ENUM_FIELDS[coll][k];
        if (en && v !== null && !(v in ENUMS[en])) errs.push(`${k} ต้องเป็นหนึ่งใน ${Object.keys(ENUMS[en]).join(', ')}`);
        if (DATE_FIELDS[coll].includes(k) && v !== null && !/^\d{4}-\d{2}-\d{2}/.test(String(v))) errs.push(`${k} ต้องเป็นวันที่ YYYY-MM-DD`);
        const ref = REF_FIELDS[coll][k];
        if (ref && v && !state.byId[ref].has(v)) errs.push(`${k}=${v} ไม่มีอยู่ใน ${ref}`);
    }
    return errs;
}

/**
 * ผลข้างเคียงของการแก้ job — เหมือน SP.Hooks.before ใน public/index.html
 * old = record ก่อนแก้, rec = record หลังรวม fields แล้ว (แก้ใน rec ตรง ๆ)
 */
export function jobSideEffects(old, rec, fields, meta, by) {
    if ('workStatus' in fields && fields.workStatus !== old.workStatus) {
        rec.statusSince = NEEDS_REASON.includes(fields.workStatus) ? nowISO() : null;
    }
    if ('stage' in fields && fields.stage !== old.stage) {
        rec.stageHistory = (old.stageHistory || []).concat([{
            stage: fields.stage, from: old.stage, at: nowISO(), weekOf: meta.weekOf || null, note: 'แก้ไขผ่าน ' + by,
        }]);
    }
    if ('isNewThisWeek' in fields && fields.isNewThisWeek !== old.isNewThisWeek) {
        rec.newSince = fields.isNewThisWeek ? nowISO() : null;
    }
    if (fields.budgetCode === 'Level 1' && !rec.budgetYear) rec.budgetYear = '2569';
}
