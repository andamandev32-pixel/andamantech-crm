# AndamanTech CRM — Sales Pipeline

เว็บแอป Sales Pipeline ที่เก็บข้อมูลลงฐานข้อมูลกลาง เปิดจาก URL ไหนก็เห็นข้อมูลชุดเดียวกัน

- **หน้าเว็บ:** `public/index.html` (มาจาก `sale-pipeline.html` + บล็อก SYNC)
- **API:** Cloudflare Worker `src/worker.js` (หน้าเว็บกับ API อยู่ใน Worker ตัวเดียว)
- **ฐานข้อมูล:** MariaDB `141.98.17.115` database `andamantech_crm` (เซิร์ฟเวอร์เดียวกับ VMS คนละ database)

## ตั้งเครื่อง

```bash
npm install
cp .env.example .env     # ใส่ DB_PASSWORD — ใช้กับ migrate / import เท่านั้น
npm run migrate          # สร้าง database + ตาราง (รันซ้ำได้)
```

เปิดแอปในเครื่องดูหัวข้อ "รันในเครื่อง" ใต้ Deploy

## ย้ายข้อมูล / กู้จากสำรอง

ในแอปเดิมกด "ดาวน์โหลด JSON" (หรือใช้ไฟล์ HTML ที่ export ไว้) แล้ว:

```bash
node scripts/import-json.js <ไฟล์.json|.html>          # ดูตัวเลขก่อน ยังไม่เขียน
node scripts/import-json.js <ไฟล์.json|.html> --yes    # แทนที่ข้อมูลบน server ทั้งชุด
```

## วิธีเก็บข้อมูล

- `crm_doc` = meta + settings ของเอกสาร และเลข `seq` ล่าสุด
- `crm_records` = record ละแถว (`coll`, `id`, `data` JSON, `deleted`, `seq`, `updated_by`)
- หน้าเว็บจำภาพล่าสุดที่ server รับแล้ว ทุก autosave จะส่งเฉพาะ record ที่ต่าง (`POST /api/sync`)
  และ poll ของคนอื่นทุก 20 วินาที ชนกันระดับ record = ใครส่งทีหลังชนะ
- เน็ตหลุด: แก้ต่อได้ เก็บในเครื่องก่อน แล้วส่งขึ้นเองเมื่อกลับมาออนไลน์ (รอดการรีโหลด)
- "บันทึกเป็นไฟล์ HTML" ยังใช้ได้ ได้ไฟล์สำรองที่เปิดแบบออฟไลน์ได้ (ไม่ต่อ server)

## Deploy (Cloudflare Workers)

หน้าเว็บ (`public/`) + API (`src/worker.js`) อยู่ใน Worker ตัวเดียว ไม่หลับเครื่อง
ฐานข้อมูลยังเป็น MariaDB เดิม ต่อผ่าน **Hyperdrive** · ปิดการเข้าถึงด้วย **Cloudflare Access** (OTP ทางอีเมล) แล้วค่อยใส่ PIN

URL: https://andamantech-crm.andamantech-crm.workers.dev · ตั้งค่าทั้งหมดอยู่ที่ `wrangler.jsonc`

### ตั้งครั้งแรก

1. `npx wrangler login`
2. ที่ MariaDB สร้าง user เฉพาะแอป (ไม่ใช้ root):
   ```sql
   CREATE USER 'crm_app'@'%' IDENTIFIED BY '<รหัสยาว ๆ>';
   GRANT SELECT, INSERT, UPDATE, DELETE ON andamantech_crm.* TO 'crm_app'@'%';
   ```
3. สร้าง Hyperdrive (ต้อง `--caching-disabled` — แอป poll ทุก 20 วินาที ถ้าได้ผลจาก cache จะไม่เห็นการแก้ของคนอื่น)
   ```bash
   npx wrangler hyperdrive create andamantech-crm-db --caching-disabled \
     --connection-string="mysql://crm_app:<รหัส>@141.98.17.115:3306/andamantech_crm"
   ```
   สร้างแล้ว 2026-12-13: `andamantech-crm-db` id `7e054085323346199ec7ce31b66badb1` (ใส่ใน `wrangler.jsonc` แล้ว) · origin connection limit 5
4. secret — `CRM_PIN` คือ PIN ที่ทีมใช้เข้า · เปลี่ยน `JWT_SECRET` เมื่อไหร่ทุกคนต้องใส่ PIN ใหม่
   ```bash
   npx wrangler secret put JWT_SECRET
   npx wrangler secret put CRM_PIN
   ```
5. `npm run deploy`
6. Cloudflare Access: dashboard → Workers → `andamantech-crm` → Settings → Domains & Routes → workers.dev → เปิด Cloudflare Access
   แล้วไปที่ Zero Trust → Access → Applications แก้ policy เป็น Allow เฉพาะอีเมลทีม · login method = One-time PIN
   (เพิ่ม/ลบคนในทีม = แก้รายชื่ออีเมลใน policy นี้)
7. Google Cloud Console → OAuth client ของปฏิทิน → เพิ่ม Authorized JavaScript origin เป็น URL workers.dev
8. (แนะนำ) Workers → Settings → Builds → ต่อ GitHub repo นี้ ให้ push `main` แล้ว deploy เอง

### รันในเครื่อง

```bash
# ชี้ Hyperdrive ไปที่ MariaDB ที่จะทดสอบ (อย่าชี้ฐานจริงถ้าจะลองเขียนข้อมูล)
export CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE="mysql://user:pass@127.0.0.1:3306/andamantech_crm"
npx wrangler dev --var JWT_SECRET:dev_secret --var CRM_PIN:12345    # http://127.0.0.1:8787
```

`npm run migrate` และ `npm run import` ยังรันจากเครื่องตรงเข้า DB ผ่าน `.env` เหมือนเดิม

### หมายเหตุ

- จำกัดการเดา PIN ด้วย Rate Limiting binding: 10 ครั้ง / 60 วินาที / IP · ด่านแรกคือ Cloudflare Access
- header ของไฟล์ static อยู่ใน `public/_headers` · ของ `/api/*` ใส่ใน `src/worker.js`
- ไม่ได้ตั้ง `JWT_SECRET`/`CRM_PIN` → API ตอบ 500 `SERVER_CONFIG`

## ประวัติ: Render (ปิดแล้ว)

ก่อน 13 ธ.ค. 2569 รันเป็น Express บน Render (web service `andamantech-sales` + static site `andamantech-crm`)
ทั้งสองตัว suspend ไว้ ยังไม่ได้ลบ · โค้ด Express ดูได้จาก git history ก่อน commit ที่ลบออก
