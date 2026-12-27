// automation.js — กรอกฟอร์มจอง DNP แทนเรา หยุดที่หน้าสรุปก่อนจ่ายเงิน
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const { PARK, VEHICLE_TYPES, TRAVELER_TYPES } = require('./config');
const { pickDate } = require('./datepicker');
const { thaiNames, interNames } = require('./names');
const { inFindVm, inFastTravelers, inCheckBooked, inShowSummary, fastError } = require('./fast-fill');

const STATE_PATH = path.join(__dirname, '..', 'auth', 'storageState.json');
const SHOT = (n) => path.join(__dirname, '..', 'auth', n);

// สคริปต์ปริ้นใบเสร็จ — ก๊อปจากโปรเจค dnp-eticket-receipt (content script ล้วน ไม่ใช้ chrome.* API)
// ฉีดเข้าหน้า DNP ที่ Playwright เปิด เพราะ Chromium ของ Playwright ไม่มี Chrome extension → ปุ่มปริ้นเดิมไม่ขึ้น
// ⚠️ แก้ logic ปริ้นที่ ~/dnp-eticket-receipt แล้วก๊อปทับ src/receipt-inject/ (ดู CLAUDE.md)
const RECEIPT_SCRIPT = (() => {
  try {
    const dir = path.join(__dirname, 'receipt-inject');
    const core = fs.readFileSync(path.join(dir, 'receipt-core.js'), 'utf8');
    const content = fs.readFileSync(path.join(dir, 'content.js'), 'utf8');
    return `(function(){\n${core}\n${content}\n})()`; // ห่อ IIFE ให้ evaluate เป็น expression เดียว
  } catch {
    return null; // ไม่มีไฟล์ = ข้ามการฉีด (ระบบจองยังทำงานปกติ แค่ไม่มีปุ่มปริ้น)
  }
})();

// ฉีดปุ่มปริ้นเข้าหน้า DNP ตอน load — เรียกผ่าน context.on('page') ครอบ "ทุกหน้าต่าง" ที่ DNP เปิดใหม่
// (หน้าตั๋ว QR เข้าอุทยาน = จุดที่ต้องปริ้นจริง เด้งเป็น window.open ใหม่ ซึ่ง addInitScript ครอบไม่ถึง)
// เช็ค host กันปุ่มโผล่หน้าจ่ายเงินคนละ domain + กันฉีดซ้ำในเอกสารเดิม (window.DNPReceipt มี = เคยฉีด;
// document ใหม่ค่าหาย → ฉีดใหม่). SPA re-render พึ่ง setInterval ในสคริปต์เอง
let receiptWidth = 80; // ขนาดใบเสร็จ (mm) — server ตั้งผ่าน setReceiptWidth ตามที่ จนท.เลือกตอนเปิดระบบ
function setReceiptWidth(w) { receiptWidth = w === 57 ? 57 : 80; }

async function injectReceiptButton(page) {
  if (!RECEIPT_SCRIPT) return;
  try {
    if (new URL(page.url()).hostname !== 'e-ticket.dnp.go.th') return;
    // ตั้งขนาดกระดาษปัจจุบันก่อน (receipt-core อ่าน window.__DNP_RECEIPT_WIDTH ตอนสร้างใบ) — อัปเดตทุกครั้งเผื่อเปลี่ยนค่า
    await page.evaluate((w) => { window.__DNP_RECEIPT_WIDTH = w; }, receiptWidth).catch(() => {});
    const already = await page.evaluate(() => !!window.DNPReceipt).catch(() => false);
    if (!already) await page.evaluate(RECEIPT_SCRIPT);
  } catch {
    // best-effort — ฉีดไม่ได้ก็ไม่กระทบ flow จอง
  }
}

// แปลงชื่อไทย -> อังกฤษ สำหรับโชว์ใน console (Windows cmd วาดไทยไม่ได้) — ไม่เจอก็คืนค่าเดิม
const enVehicle = (m) => VEHICLE_TYPES.find((x) => x.match === m)?.en || m;
const enTraveler = (m) => TRAVELER_TYPES.find((x) => x.match === m)?.en || m;

// เลือก option ใน el-select (Element UI) ตัวที่ index — คลิกเปิด คลิกตัวเลือก
// แล้ว verify ค่าที่เลือก ถ้ายังไม่โหลด/ผิด จะลองใหม่ (กัน race condition ตอน options โหลดช้า)
async function selectOption(page, placeholder, index, matchText, { exact = false } = {}) {
  const input = page.locator(`input[placeholder="${placeholder}"]`).nth(index);
  const matcher = exact ? new RegExp(`^\\s*${matchText}\\s*$`) : matchText;

  for (let attempt = 0; attempt < 3; attempt++) {
    await input.scrollIntoViewIfNeeded();
    await input.click();
    const popper = page.locator('.el-select-dropdown:visible').last();
    // รอ dropdown โผล่จริง แทนการรอเผื่อเวลา (ไปต่อทันทีที่ตัวเลือกพร้อม)
    await popper.waitFor({ state: 'visible', timeout: 3000 }).catch(() => {});
    const item = popper.locator('.el-select-dropdown__item', { hasText: matcher }).first();
    // ตัวเลือกมีอยู่ "แต่ DNP ปิดรับ" (is-disabled) — คลิกไปก็ไม่ติด (Vue ไม่ commit)
    // เคยทำให้บอทค้าง: คลิก disabled → verify ไม่ผ่าน → retry 3 ครั้งเสียเวลา dropdown ค้างเปิด
    // เจอ disabled = ฟ้องชัดทันที ไม่เสียเวลา (getAttribute throw ถ้า item ยังไม่โหลด → ปล่อยให้ retry ปกติ)
    const cls = await item.getAttribute('class').catch(() => null);
    if (cls && cls.includes('is-disabled')) {
      await page.keyboard.press('Escape').catch(() => {});
      const err = new Error(`ตัวเลือก "${matchText}" ถูกปิดรับแล้ว`);
      err.disabledOption = true;
      throw err;
    }
    try {
      await item.scrollIntoViewIfNeeded({ timeout: 3000 });
      await item.click({ timeout: 3000 });
    } catch (e) {
      // ตัวเลือกยังไม่โหลด — ปิด dropdown รอแล้วลองใหม่
      await page.keyboard.press('Escape').catch(() => {});
      await page.waitForTimeout(900);
      continue;
    }
    // รอจนค่าที่เลือกโชว์ในช่องจริง (poll แทนรอเวลาตายตัว 200+600) — ผ่านทันทีที่ Vue commit
    // เน็ตไว = ~50-150ms, เน็ตช้า = รอสูงสุด ~1 วิ/รอบ แล้วค่อยลองเปิด dropdown ใหม่
    let ok = false;
    for (let i = 0; i < 20; i++) {
      const val = (await input.inputValue().catch(() => '')).trim();
      if (val && (exact ? val === matchText : val.includes(matchText))) { ok = true; break; }
      await page.waitForTimeout(50);
    }
    if (ok) return;
  }
  throw new Error(`เลือก "${matchText}" ไม่สำเร็จ (ลอง 3 ครั้งแล้ว) — ระบบอาจช้า ลองกดใหม่นะคะ`);
}

// ซุกหน้าต่างเล็กๆ มุมล่างขวาตอนกรอก — render ยังทำงาน (ไม่ minimize) เลยเร็ว + รบกวนสายตาน้อย
// (minimize ทำให้ Chrome throttle ช้า 5 เท่า / ดันนอกจอ Mac ดึงกลับ — เลยใช้ "เล็ก+มุม" แทน)
// เลือกค่าใน el-select ตรงผ่าน Vue (ไม่เปิด dropdown) — ตัวเลือกทั้งหมดอยู่ใน .el-select.__vue__.options แล้ว
// (สัญชาติ 249 ประเทศ) · วัดกับ DNP จริง 28/10/69: เปิด dropdown ~0.5-2.5 วิ/ช่อง → ตรงนี้ ~0.05 วิ
// ยกมาจากแอปมือถือ (dnp-eticket-mobile v1.4) · หาไม่เจอ/ค่าไม่ติด → ถอยไป selectOption (คลิกจริง) แบบเดิม
async function pickDirect(page, placeholder, index, matchText, { exact = false } = {}) {
  const args = { placeholder, index, matchText, exact };
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = await page.evaluate(({ placeholder, index, matchText, exact }) => {
      const el = document.querySelectorAll(`input[placeholder="${placeholder}"]`)[index];
      const vm = el && el.closest('.el-select') && el.closest('.el-select').__vue__;
      if (!vm || !vm.options || !vm.options.length) return 'notready';
      const opt = vm.options.find((o) => {
        const t = String(o.currentLabel || '').trim();
        return exact ? t === matchText : t.includes(matchText);
      });
      if (!opt) return 'notfound';
      if (opt.disabled || opt.groupDisabled) return 'disabled';
      vm.handleOptionSelect(opt, true);
      return 'ok';
    }, args).catch(() => 'error');
    if (r === 'ok') {
      const ok = await page.waitForFunction(({ placeholder, index }) => {
        const el = document.querySelectorAll(`input[placeholder="${placeholder}"]`)[index];
        const vm = el && el.closest('.el-select') && el.closest('.el-select').__vue__;
        return !!(vm && vm.value);
      }, args, { timeout: 800, polling: 30 }).then(() => true).catch(() => false);
      if (ok) return;
    }
    if (r === 'notfound' || r === 'error') break;
    // disabled = DNP ปิดรอบ — ฟ้องเฉพาะถ้ายัง disabled หลังรอ (กันโควต้าโหลดไม่ทันชั่วครู่)
    if (r === 'disabled' && attempt === 2) {
      const err = new Error(`ตัวเลือก "${matchText}" ถูกปิดรับแล้ว`);
      err.disabledOption = true;
      throw err;
    }
    await page.waitForTimeout(r === 'notready' ? 300 : 700);
  }
  return selectOption(page, placeholder, index, matchText, { exact });
}

// DNP ล้างค่า row ใหม่ (ผู้เดินทาง/ยานพาหนะ) ทิ้งเองครั้งเดียว ~1.53 วิหลังกด "เพิ่ม..." (timer ในหน้า ไม่มี network
// — วัด 8 row กับระบบจริง 28/10/69) = ที่มาของ "sel_type ~2.5 วิ/คน" เดิม (คลิกรอแถวพร้อม) → รอให้พ้นแล้วค่อยใส่ทีเดียว
const ROW_SETTLE_MS = 1700;

// ค่า row ผู้เดินทาง i ติด model ครบไหม → { t, n, name } (true = มีค่าแล้ว)
function travelerState(page, i) {
  return page.evaluate((i) => {
    const vm = (ph) => {
      const el = document.querySelectorAll(`input[placeholder="${ph}"]`)[i];
      return el && el.closest('.el-select') && el.closest('.el-select').__vue__;
    };
    const t = vm('ประเภทผู้เดินทาง'), n = vm('สัญชาติ');
    const nm = document.querySelectorAll('input[placeholder="ชื่อ - นามสกุล"]')[i];
    return { t: !!(t && t.value), n: !!(n && n.value), name: !!(nm && nm.value) };
  }, i);
}

async function tuckWindow(page) {
  try {
    const cdp = await page.context().newCDPSession(page);
    const { windowId } = await cdp.send('Browser.getWindowForTarget');
    await cdp.send('Browser.setWindowBounds', { windowId, bounds: { left: 1180, top: 720, width: 380, height: 260 } });
  } catch (e) {
    // best-effort — ถ้าย้ายไม่ได้ หน้าต่างยังโผล่ปกติแต่ระบบทำงานต่อได้
  }
}

// เด้งหน้าต่างที่ย่อไว้กลับขึ้นมาให้พี่วินเห็น + โฟกัส — ใช้ CDP (cross-platform)
async function revealWindow(page) {
  try {
    const cdp = await page.context().newCDPSession(page);
    const { windowId } = await cdp.send('Browser.getWindowForTarget');
    const set = (bounds) => cdp.send('Browser.setWindowBounds', { windowId, bounds });
    const isWin = process.platform === 'win32';
    // 1) minimize→restore: บังคับ OS เด้งหน้าต่างมา foreground (ทับ Chrome หน้ากาก) — bringToFront
    //    อย่างเดียวดึงแค่ "แท็บ" ในตัว Chromium ไม่ยกตัวหน้าต่างมาทับ
    await set({ windowState: 'minimized' });
    if (isWin) {
      // Windows: หน้าต่างถูกดันนอกจอ (-32000) — normal+bounds ดึงกลับเข้าจอ (Windows apply ขนาดได้)
      // ⚠️ ต้อง "ยืนยัน" ว่า normal apply จริง (อ่าน getWindowBounds) ก่อนไป maximized — ไม่งั้น race
      //    ทำให้ restore bounds ค้างที่ -32000 → พอ จนท.กด restore-down/ย่อ หน้าต่างเด้งหายนอกจอ
      for (let i = 0; i < 10; i++) {
        await set({ left: 60, top: 40, width: 1400, height: 1000, windowState: 'normal' }).catch(() => {});
        const b = await cdp.send('Browser.getWindowBounds', { windowId })
          .then((r) => r.bounds).catch(() => null);
        if (b && b.left >= 0 && b.top >= 0) break; // restore bounds อยู่บนจอจริงแล้ว
        await page.waitForTimeout(120);
      }
    } else {
      // Mac: tuck เล็กอยู่ในจอแล้ว — restore normal "ล้วนๆ" (ใส่ bounds คู่ normal บน Mac จะไม่ apply ขนาด)
      await set({ windowState: 'normal' });
    }
    // 2) maximized เต็มจอ work area (Mac normal+bounds ขยายไม่ขึ้น ต้องใช้ maximized) — retry เพราะ
    //    setWindowBounds(normal) ตอบกลับ "ก่อน" OS ออกจาก minimized จริง (race) → ยิง maximized เร็วไป
    //    จะ error "restore to normal first" → วนรอจน OS พร้อมแล้วค่อยสำเร็จ (สูงสุด ~1 วิ)
    for (let i = 0; i < 8; i++) {
      await page.waitForTimeout(120);
      const ok = await set({ windowState: 'maximized' }).then(() => true).catch(() => false);
      if (ok) break;
    }
    await page.bringToFront();
  } catch (e) {
    // best-effort — ถ้าดึงไม่ได้ หน้าต่างยังย่ออยู่แต่ระบบยังทำงานต่อได้
  }
}

// แปลงวันที่ "วันนี้" ตามเวลาท้องถิ่นเป็น YYYY-MM-DD (กัน timezone เพี้ยนช่วงเช้ามืด)
function todayISO() {
  const d = new Date();
  d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
  return d.toISOString().slice(0, 10);
}

// วันเป้าหมายที่ควรจอง/อุ่น pool = "วันนี้" เสมอ — นทท.ที่ด่านคือ walk-in เข้าวันนี้
// (เลิกเด้งพรุ่งนี้อัตโนมัติหลัง cutoff — เคยทำให้ นทท.จ่ายเงินผิดวันโดยไม่ตั้งใจ)
// ถ้าวันนี้ DNP ปิดทุกรอบ หน้ากากจะให้ จนท.กดยืนยัน "จองล่วงหน้าพรุ่งนี้" เอง
function bookDate() {
  return todayISO();
}

// เปิด chromium + flags กัน throttle, Windows ดันนอกจอ (ซ่อนสนิท) — ดู note บน tuckWindow
function launchBrowser(headless = false) {
  const isWin = process.platform === 'win32';
  return chromium.launch({
    headless,
    args: headless ? [] : [
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--disable-background-timer-throttling',
      // Windows (เครื่องด่าน): ดันนอกจอ + ปริ้นเงียบไม่เด้ง dialog (เดิมตั้งที่ Chrome ปกติ
      // แต่หน้าสรุป/QR อยู่ใน Chromium ตัวนี้ ต้องใส่ flag ที่ launch นี้แทน) — ตั้ง thermal เป็น default printer
      ...(isWin ? ['--window-position=-32000,-32000', '--kiosk-printing'] : []),
    ],
  });
}

// เข้าหน้าเว็บพร้อม retry — เน็ตที่ด่านวูบบ่อย (DNS/TCP timeout สลับกันเป็นวินาที)
// goto เดิมไม่มี retry → วูบครั้งเดียวกลายเป็น "ค้าง". ลองใหม่สูงสุด 3 รอบ backoff (1.5s,3s)
// เน็ตกระตุกชั่วขณะมักผ่านตั้งแต่รอบ 2 — ล้มจริงทั้ง 3 รอบค่อยโยน error เดิมออกไป
async function gotoWithRetry(page, url, opts = {}, tries = 3) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      return await page.goto(url, opts);
    } catch (e) {
      lastErr = e;
      if (i < tries - 1) await page.waitForTimeout(1500 * (i + 1));
    }
  }
  throw lastErr;
}

// อ่านรอบเวลาจริงจาก DNP (หลังเลือกวันแล้ว) — คืน [{ text, disabled }] ตามที่ระบบโชว์
// DNP ไม่ได้เอารอบออกจาก dropdown แต่ทำเป็น is-disabled (สีเทาคลิกไม่ติด) เมื่อใกล้/เลยเวลาปิด
// หน้ากากเอาค่านี้ไปโชว์เฉพาะรอบที่เปิดจริง → ไม่ต้องเดา buffer เวลาอีก (single source = DNP เอง)
async function readTimeSlots(page) {
  const re = /\d{1,2}:\d{2}\s*-\s*\d{1,2}:\d{2}/; // เฉพาะ option ที่เป็นช่วงเวลา (ข้าม dropdown อื่น)
  try {
    const input = page.locator('input[placeholder="เลือกเวลา"]').first();
    await input.click();
    await page.locator('.el-select-dropdown:visible').last()
      .waitFor({ state: 'visible', timeout: 3000 }).catch(() => {});
    const items = page.locator('.el-select-dropdown__item');
    // poll รอจนรอบเวลาโผล่จริง (options โหลดจาก API หลังเปิด dropdown — เร็วไม่เท่ากันแต่ละครั้ง)
    let out = [];
    for (let attempt = 0; attempt < 20; attempt++) {
      out = [];
      const n = await items.count();
      for (let i = 0; i < n; i++) {
        const text = (await items.nth(i).innerText().catch(() => '')).trim().replace(/\s+/g, ' ');
        if (!re.test(text)) continue;
        const cls = (await items.nth(i).getAttribute('class').catch(() => '')) || '';
        out.push({ text, disabled: cls.includes('is-disabled') });
      }
      if (out.length) break;
      await page.waitForTimeout(150);
    }
    await page.keyboard.press('Escape').catch(() => {}); // ปิด dropdown กลับสู่ standby
    return out;
  } catch {
    return []; // อ่านไม่ได้ = ปล่อยว่าง หน้ากาก fallback โชว์ทุกรอบ (ให้ DNP ตัดสินตอนกรอก)
  }
}

// ===== โควต้าต่อวันของ DNP (อ่านโค้ดหน้าจอง DNP 6/12/69 — ละเอียดใน dnp-eticket-mobile docs/notes/form-fill.md) =====
// เลือกวัน → DNP ดึง quota-remaining เก็บใน vm.quotaRemaining ("เหลืออีก N คน") · กลุ่มเกิน N = ไม่เพิ่มแถว/ไม่ไปต่อ
// เรียก method getQuotaRemaining ของหน้าเอง (token ของหน้า) ส่งวันที่อื่นเข้าไป — ไม่แตะฟอร์ม · ตรรกะเดียวกับแอปมือถือ
// คืน { short: 'account'|'day'|null, account, left, found, unknown } หรือ null (อ่านไม่ได้ = ไม่ขวาง ให้ DNP ตัดสินเอง)
async function quotaPlan(page, base, need, search) {
  return page.evaluate(async ({ base, need, search }) => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const toNum = (v) => (v === null || v === undefined || v === '' || isNaN(Number(v)) ? null : Number(v));
    let n = document.querySelector('input[placeholder="เลือกวันเข้าพื้นที่"]');
    while (n && !n.__vue__) n = n.parentElement;
    let vm = n && n.__vue__;
    while (vm && !('quotaRemaining' in vm && vm.nationalData)) vm = vm.$parent;
    if (!vm) return null;
    const fn = vm.$options && vm.$options.methods && vm.$options.methods.getQuotaRemaining;
    const quotaOf = async (iso) => {
      if (!fn) return null;
      const ctx = { nationalData: vm.nationalData, ticketForm: { dateOfEntryData: iso }, quotaRemaining: null };
      try { await Promise.race([fn.call(ctx), sleep(5000)]); } catch (e) {}
      return toNum(ctx.quotaRemaining);
    };
    const account = toNum(vm.nationalData.quota); // "โควต้าคงเหลือ N คน/เดือน" (localStorage คู่กับข้อมูลอุทยาน — ยังไม่รู้ว่าของบัญชีหรืออุทยาน)
    const left = await quotaOf(base);
    const plan = { account, left, found: null, unknown: false,
      short: account !== null && need > account ? 'account' : (left !== null && need > left ? 'day' : null) };
    if (search) {
      const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      const avail = Array.isArray(vm.listDateAvailable) ? vm.listDateAvailable.filter((d) => d > base).sort() : [];
      const days = avail.length ? avail.slice(0, 7) : [1, 2, 3, 4, 5, 6, 7].map((i) => {
        const d = new Date(`${base}T12:00:00`); d.setDate(d.getDate() + i); return iso(d);
      });
      const qs = await Promise.all(days.map(quotaOf));
      const i = qs.findIndex((q) => q !== null && q >= need);
      if (i >= 0) plan.found = days[i];
      else if (qs.every((q) => q === null) && days.length) { plan.found = days[0]; plan.unknown = true; }
    }
    return plan;
  }, { base, need, search }).catch(() => null);
}

// แจ้งเตือนโควต้าของ DNP (มุมขวาบน .el-notification) — ตัวสำรองเมื่อโควต้าหมดระหว่างกรอก
const quotaNotified = (page) => page.evaluate(() => [...document.querySelectorAll('.el-notification')]
  .some((n) => /โควต้า/.test(n.textContent))).catch(() => false);

// โควต้าไม่พอ → error ที่หน้ากากเอาไปเด้งถามเลื่อนวัน (err.quota) · ข้อความขึ้นต้น "โควต้าไม่พอ" ให้ตัวตรวจ 19:00 แยกนับ
// วันนี้/วันที่ระบบเลือกให้ (quotaMoved) → หาวันถัดไปที่ว่างพอใส่ found ด้วย (พี่วินสั่ง 6/12/69) · วันที่ จนท.เลือกเอง = แจ้งเฉยๆ
async function quotaError(page, params, need, plan) {
  const auto = params.date === todayISO() || !!params.quotaMoved;
  const q = { ...plan, need, date: params.date, auto };
  let msg;
  if (q.short === 'account') {
    msg = `โควต้าไม่พอ — "โควต้าคงเหลือ ${q.account} คน/เดือน" ใน DNP ไม่พอสำหรับกลุ่ม ${need} คน — แจ้งหัวหน้านะคะ`;
  } else if (!auto) {
    msg = `โควต้าไม่พอ — วันที่ ${params.date} เหลือ ${q.left === null ? '?' : q.left} คน ไม่พอสำหรับกลุ่ม ${need} คน — เลือกวันอื่นนะคะ`;
  } else {
    const s = (await quotaPlan(page, params.date, need, true)) || {};
    if (s.left !== null && s.left !== undefined) q.left = s.left;
    q.found = s.found || null; q.unknown = !!s.unknown;
    msg = q.found
      ? `โควต้าไม่พอ — วันที่ ${params.date} เหลือ ${q.left === null ? '?' : q.left} คน (กลุ่มนี้ ${need} คน) วันที่ใกล้สุดที่ว่างพอ ${q.found}`
      : `โควต้าไม่พอ — เต็มทุกวันใน 7 วันข้างหน้า (วันที่ ${params.date} เหลือ ${q.left === null ? '?' : q.left} คน · กลุ่มนี้ ${need} คน) — แจ้งหัวหน้าเรื่องขอขยายโควต้านะคะ`;
  }
  const err = new Error(msg);
  err.quota = q;
  return err;
}

/**
 * warmTab(date, opts) — Phase A "อุ่นเครื่อง": เปิด browser → คลิกการ์ด → เลือกวัน
 * คืน { browser, context, page, date, warmedAt } พร้อมให้ fillBooking กรอกต่อ (ซ่อนนอกจอ)
 * ถ้า session หมด/วัน disabled → ปิด browser แล้ว throw (ไม่ทิ้ง browser ค้าง)
 */
async function warmTab(date, opts = {}) {
  const { headless = false, log = console.log } = opts;
  const isWin = process.platform === 'win32';
  const browser = await launchBrowser(headless);
  const context = await browser.newContext({ storageState: STATE_PATH, viewport: { width: 1400, height: 1000 } });
  // ดักทุกหน้าที่เปิดใน context (หน้าหลัก + popup จ่าย/ตั๋ว) แล้วฉีดปุ่มปริ้นตอน load
  context.on('page', (p) => {
    p.on('domcontentloaded', () => injectReceiptButton(p));
    p.on('load', () => injectReceiptButton(p));
    // Windows: popup จ่ายเงิน/ตั๋ว QR เปิดเป็น "หน้าต่างใหม่" → เกิดที่ตำแหน่ง default -32000 ตาม launch flag
    // = โผล่นอกจอ จนท.มองไม่เห็น/ปิดไม่ได้ → ดึงกลับเข้าจอ+โฟกัส. หน้าหลัก (opener=null) ไม่แตะ ปล่อยซ่อนตอนกรอก
    if (isWin) p.opener().then((opener) => { if (opener) revealWindow(p); }).catch(() => {});
  });
  const page = await context.newPage();
  if (!headless && !isWin) await tuckWindow(page); // Mac: ซุกเล็กมุมจอ (Windows ดันนอกจอผ่าน arg แล้ว)

  try {
    // 1) เข้าหน้าแรก → คลิกการ์ดอุทยาน (ต้องผ่าน path นี้ ไม่งั้นโควต้า=0)
    log('Opening home page...');
    await gotoWithRetry(page, PARK.homeUrl, { waitUntil: 'domcontentloaded' });
    // รอจน login พร้อม (เจอ "ออกจากระบบ") แทนการรอเผื่อเวลา
    const loggedIn = await page.getByText('ออกจากระบบ').first()
      .waitFor({ state: 'visible', timeout: 10000 }).then(() => true).catch(() => false);
    if (!loggedIn) {
      throw new Error('ดูเหมือน session หมดอายุ — รัน "npm run login" เพื่อ login ใหม่นะคะ');
    }
    await page.locator(`text=${PARK.name}`).first().click();
    // รอ context อุทยานโหลดเสร็จ (API) + ช่องวันที่พร้อม — ไปต่อทันทีที่พร้อม
    await page.waitForLoadState('networkidle').catch(() => {});
    await page.locator('input[placeholder="เลือกวันเข้าพื้นที่"]').first().waitFor({ state: 'visible', timeout: 10000 });

    // 2) เลือกวัน (ปฏิทินจริง) — โยน error ถ้าวัน disabled
    log(`Selecting date ${date}...`);
    await pickDate(page, 'เลือกวันเข้าพื้นที่', date);
    // รอตัวเลือก (เวลา/รถ/ผู้เดินทาง) โหลดจาก API หลังเลือกวัน — จบ warm พร้อม standby
    await page.waitForLoadState('networkidle').catch(() => {});

    // อ่านรอบเวลาจริง (disabled/enabled) ไว้ให้หน้ากากโชว์ตามจริง — ไม่ต้องเดาเวลา
    const timeSlots = await readTimeSlots(page);

    return { browser, context, page, date, warmedAt: Date.now(), timeSlots };
  } catch (err) {
    await browser.close().catch(() => {}); // warm พลาด — ไม่ทิ้ง browser ค้าง
    throw err;
  }
}

/**
 * fillBooking(page, params, opts) — Phase B "กรอกจริง" บน page ที่ warm มาแล้ว (เลือกวันเสร็จ)
 * params = { timeSlot, vehicles:[{match,plate}], travelers:[{match,nationality,count}] }
 * opts   = { dryRun=false, log=console.log, slow=false (true = ทางเดิม ไม่ใช้ทางด่วน) }
 * คืน { ok, total, screenshot, fast } — ไม่ปิด browser ถ้าสำเร็จ (ให้พี่วินตรวจ+จ่ายต่อ)
 */
async function fillBooking(page, params, opts = {}) {
  const { dryRun = false, log = console.log, timing = null, onProgress = null, slow = false } = opts;
  // ห่อ step วัดเวลา — ไม่ส่ง timing = เรียก fn ตรงๆ (no-op, ไม่กระทบ path อื่น/เทส)
  const T = (step, idx, fn) => (timing ? timing.wrap(step, idx, fn) : fn());
  // รายงานความคืบหน้าให้ server → หน้ากากโชว์ "คนที่ 3/7" + รีเซ็ต watchdog กันโดนตัดตอนกลุ่มใหญ่
  const prog = (data) => { try { onProgress?.(data); } catch {} };

  try {
    // 2.5) โควต้าต่อวัน — แท็บ warm เลือกวันไว้นานแล้ว ถามสด (log 6/12/69 พลาด 6 ครั้งที่ "เพิ่มผู้เดินทาง")
    //      ยิงคู่กับเลือกรอบ+รถ (DNP จริง ~0.5 วิ/ครั้ง วัด 7/12/69) แล้วค่อยรอผลก่อนกรอกผู้เดินทาง → ไม่เพิ่มเวลา
    const need = (params.travelers || []).reduce((s, t) => s + (t.count || 0), 0);
    const quotaP = params.date ? quotaPlan(page, params.date, need, false) : Promise.resolve(null);

    // 3) เลือกเวลา
    prog({ stage: 'time' });
    log(`Selecting time slot ${params.timeSlot}...`);
    try {
      await T('time_slot', '', () => pickDirect(page, 'เลือกเวลา', 0, params.timeSlot));
    } catch (e) {
      // เลือกเวลาไม่ได้ = รอบนี้หายจาก dropdown (DNP ปิดรอบ/ใกล้หมดเวลา) ไม่ใช่ "ระบบช้า" — บอกให้ชัด
      throw new Error(`เลือกรอบเวลา "${params.timeSlot}" ไม่ได้ — รอบนี้อาจปิดรับแล้ว (ใกล้/เลยเวลาสิ้นสุดรอบ) ลองเลือกรอบอื่นนะคะ`);
    }

    // 4) ยานพาหนะ — กรอกคันปัจจุบันครบก่อน ค่อยกด "เพิ่มประเภทยานพาหนะ" คันถัดไป
    const vehicles = params.vehicles || [];
    if (vehicles.length === 0) throw new Error('ยังไม่ได้เลือกยานพาหนะเลยค่ะ');
    prog({ stage: 'vehicle' });
    log(`Vehicles: ${vehicles.length}`);
    for (let i = 0; i < vehicles.length; i++) {
      if (i > 0) {
        await T('add_vehicle', i + 1, async () => {
          await page.getByRole('button', { name: 'เพิ่มประเภทยานพาหนะ' }).click();
          const tAdd = Date.now();
          // รอช่องคันใหม่ render แทนรอเวลาตายตัว (auto-wait) + รอพ้นจังหวะ DNP ล้างค่า row ใหม่
          await page.locator('input[placeholder="เลือกประเภทยานพาหนะ"]').nth(i).waitFor({ state: 'visible', timeout: 3000 });
          await page.waitForTimeout(Math.max(0, ROW_SETTLE_MS - (Date.now() - tAdd)));
        });
      }
      log(`  Vehicle #${i + 1}: ${enVehicle(vehicles[i].match)} (${vehicles[i].plate})`);
      await T('vehicle_type', i + 1, () => pickDirect(page, 'เลือกประเภทยานพาหนะ', i, vehicles[i].match));
      // พิมพ์ทะเบียนแบบ type จริง เพื่อให้ Vue รับค่า (เหมือนช่องชื่อ)
      const plateInput = page.locator('input[placeholder="เลขทะเบียน"]').nth(i);
      await T('vehicle_plate', i + 1, async () => {
        await plateInput.click();
        await plateInput.pressSequentially(vehicles[i].plate || '-', { delay: 5 });
        await plateInput.press('Tab');
      });
    }

    const plan = await T('quota', '', () => quotaP);
    if (plan && plan.short) throw await quotaError(page, params, need, plan);

    // 5) ผู้เดินทาง — กระจายเป็นรายคน
    const flat = [];
    for (const t of params.travelers) {
      for (let i = 0; i < t.count; i++) flat.push(t);
    }
    const total = flat.length;
    if (total === 0) throw new Error('ยังไม่ได้ระบุจำนวนผู้เดินทางเลยค่ะ');
    log(`Travelers: ${total}`);

    // กรอกทีละคน — กรอกคนปัจจุบันให้ครบก่อน ค่อยกด "เพิ่มผู้เดินทาง" สร้างคนถัดไป
    const names = flat.map((t) => (t.nationality === 'Thai' ? thaiNames(1)[0] : interNames(1)[0]));
    const typeName = async (i) => {
      const nameInput = page.locator('input[placeholder="ชื่อ - นามสกุล"]').nth(i);
      await nameInput.click();
      await nameInput.fill(''); // กันชื่อซ้อน ตอนกรอกซ้ำ field ที่หาย
      await nameInput.pressSequentially(names[i], { delay: 5 }); // พิมพ์แบบ type จริง Vue ถึงรับค่า (fill เฉยๆ ไม่ trigger)
      await nameInput.press('Tab');
    };
    // เช็คค่า row i ติดจริง — หาย (เครื่องช้า timer ล้าง row มาช้ากว่าที่รอ) = กรอกเฉพาะ field ที่หาย
    // ต้องครบก่อนกดเพิ่มคนถัดไป ไม่งั้น DNP ไม่ยอมเพิ่มแถว
    const fixRow = async (i) => {
      for (let retry = 0; retry < 3; retry++) {
        const st = await travelerState(page, i);
        if (st.t && st.n && st.name) return;
        log(`  Traveler #${i + 1} not committed (${JSON.stringify(st)}) - refilling missing fields`);
        await page.waitForTimeout(300);
        if (!st.t) await pickDirect(page, 'ประเภทผู้เดินทาง', i, flat[i].match);
        if (!st.n) await pickDirect(page, 'สัญชาติ', i, flat[i].nationality, { exact: true });
        if (!st.name) await typeName(i);
      }
      const st = await travelerState(page, i);
      if (!(st.t && st.n && st.name)) throw new Error(`กรอกผู้เดินทางคนที่ ${i + 1} ไม่สำเร็จ — ระบบอาจช้า ลองกดใหม่นะคะ`);
    };

    // ทางด่วน: ทั้งกลุ่มในครั้งเดียว (src/fast-fill.js) — โครงหน้า DNP ไม่ตรงที่อ่านไว้ = ลูปทางเดิมข้างล่าง
    const list = flat.map((t, i) => ({ match: t.match, nationality: t.nationality, name: names[i] }));
    const vmOk = await page.evaluate(inFindVm).catch(() => false);
    const fast = vmOk && !slow;
    if (fast) {
      prog({ current: 0, total, stage: 'traveler' });
      const r = await T('fast_travelers', '', () => page.evaluate(inFastTravelers, { list, settleMs: ROW_SETTLE_MS })
        .catch((e) => ({ error: e.message })));
      if (r.quota) throw await quotaError(page, params, need, { short: 'day', account: null, left: null });
      if (!r.ok) throw fastError(r.error);
      log(`  Fast fill: ${total} travelers`);
    }

    for (let i = 0; i < total && !fast; i++) {
      prog({ current: i, total, stage: 'traveler' }); // เริ่มกรอกคนที่ i+1 (เสร็จแล้ว i คน)
      if (i > 0) {
        await T('add_traveler', i + 1, async () => {
          await fixRow(i - 1); // เช็คคนก่อนหน้าอีกรอบก่อนกดเพิ่ม (เครื่องช้า timer ล้างค่าอาจมาหลัง verify)
          await page.getByRole('button', { name: 'เพิ่มผู้เดินทาง' }).click();
          const tAdd = Date.now();
          // รอช่องคนใหม่ render (auto-wait) + รอพ้นจังหวะ DNP ล้างค่า row ใหม่ (~1.53 วิหลังกด)
          // แถวไม่ขึ้นเพราะ DNP แจ้งโควต้าไม่พอ (โควต้าหมดระหว่างกรอก) → เด้งถามเลื่อนวันแทน error locator
          await page.locator('input[placeholder="ประเภทผู้เดินทาง"]').nth(i).waitFor({ state: 'visible', timeout: 3000 })
            .catch(async (e) => {
              if (await quotaNotified(page)) throw await quotaError(page, params, need, { short: 'day', account: null, left: null });
              throw e;
            });
          await page.waitForTimeout(Math.max(0, ROW_SETTLE_MS - (Date.now() - tAdd)));
        });
      }
      const t = flat[i];
      log(`  Traveler #${i + 1}: ${enTraveler(t.match)} (${t.nationality})`);
      await T('sel_type', i + 1, () => pickDirect(page, 'ประเภทผู้เดินทาง', i, t.match));
      await T('sel_nat', i + 1, () => pickDirect(page, 'สัญชาติ', i, t.nationality, { exact: true }));
      await T('type_name', i + 1, () => typeName(i));
      await T('verify', i + 1, () => fixRow(i));
    }

    // 6) กรอกครบ — screenshot ต้องทำหลัง revealWindow เสมอ
    //    (ตอนหน้าต่างถูกย่อ Chrome หยุด render → page.screenshot จะค้างรอ fonts จน timeout)
    prog({ current: total, total, stage: 'summary' }); // กรอกครบแล้ว กำลังไปหน้าสรุป
    log('All fields filled.');

    if (dryRun) {
      log('Dry-run mode: stopping before the Next button.');
      await T('reveal', '', () => revealWindow(page)); // เด้งหน้าต่างกลับมา (render ทำงาน) ก่อนถ่ายภาพ
      await T('screenshot', '', () => page.screenshot({ path: SHOT('shot-filled.png'), fullPage: true }));
      log('Saved screenshot: shot-filled.png');
      return { ok: true, total, screenshot: SHOT('shot-filled.png'), dryRun: true, fast };
    }

    // 7) กด "ต่อไป" ไปหน้าสรุป แล้วหยุด (ให้พี่วินตรวจ+จ่ายเอง)
    log('Clicking Next -> summary page...');
    await page.getByRole('button', { name: 'ต่อไป' }).click();
    // รอจน "หน้าสรุป" พร้อมจริง — poll ปุ่ม "เช็คเอาท์" (มีเฉพาะหน้าสรุปตอนพร้อมจ่าย) แทน fixed 3วิ
    // selector มาจาก shot-summary.png จริง. timeout 8วิ + catch = ถ้า DNP เปลี่ยน UI ก็ยังถ่ายภาพต่อ ไม่พัง
    const reached = await page.getByRole('button', { name: /เช็คเอาท์/ })
      .waitFor({ state: 'visible', timeout: 8000 }).then(() => true)
      .catch(() => { log('Summary checkout button not detected in 8s; capturing anyway.'); return false; });
    // DNP เช็คโควต้าซ้ำตอนกด "ต่อไป" — ไม่ไปหน้าสรุปเพราะโควต้า = เด้งถามเลื่อนวัน
    if (!reached && await quotaNotified(page)) throw await quotaError(page, params, need, { short: 'day', account: null, left: null });
    if (!reached && fast) throw fastError('summary page not reached');
    // เทียบคน/ประเภท/รถ/วัน/รอบ กับที่สั่ง (ทั้ง 2 ทาง) — เดิมถึงหน้าสรุป = สำเร็จ โดยไม่เคยเทียบ
    const bad = reached ? await page.evaluate(inCheckBooked, { list, vehicles, date: params.date, timeSlot: params.timeSlot }).catch(() => null) : null;
    if (bad) {
      const err = fastError(`ยอดหน้าสรุปไม่ตรงกับที่สั่ง: ${bad} — ลองกดจองใหม่อีกครั้งนะคะ`);
      err.fastRetry = fast;
      err.mismatch = true;
      throw err;
    }
    await page.evaluate(inShowSummary).catch(() => {}); // ก่อนเด้งหน้าต่าง — เด้งขึ้นมาเห็นยอด+วิธีจ่ายเลย · เลื่อนไม่ได้ = เลื่อนเอง ไม่ล้มใบ
    await revealWindow(page); // เด้งหน้าต่างขึ้นมาให้พี่วินตรวจ+จ่าย (ก่อนถ่ายภาพ)
    await page.screenshot({ path: SHOT('shot-summary.png'), fullPage: true });
    log('Reached summary page (shot-summary.png). Please review and pay.');

    return { ok: true, total, screenshot: SHOT('shot-summary.png'), fast };
  } catch (err) {
    if (err.fastRetry || err.mismatch) throw err; // จะกรอกใหม่ด้วยทางเดิม / ยอดผิด = ห้ามเด้งหน้าสรุปให้เผลอจ่าย
    if (err.quota) throw err; // โควต้าไม่พอ — หน้ากากเด้ง popup เอง ห้ามดึงหน้าต่าง DNP ขึ้นมาบัง
    await revealWindow(page).catch(() => {}); // เกิดข้อผิดพลาด — เด้งหน้าต่างให้พี่วินเห็นสถานะ
    await page.screenshot({ path: SHOT('shot-error.png'), fullPage: true }).catch(() => {});
    err.screenshot = SHOT('shot-error.png');
    throw err;
  }
}

/**
 * runBooking(params, opts) — warm + fill ในชุดเดียว (cold path / สคริปต์เทส)
 * server ปกติใช้ pool.acquire() + fillBooking() แทน เพื่อข้าม ~6 วิแรก
 * params = { date, timeSlot, vehicles, travelers }, opts = { headless, dryRun, log }
 * คืน { ok, total, screenshot, browser, page } — ไม่ปิด browser ถ้าสำเร็จ
 */
async function runBooking(params, opts = {}) {
  const warm = await warmTab(params.date, opts);
  try {
    const r = await fillBooking(warm.page, params, opts);
    return { ...r, browser: warm.browser, page: warm.page };
  } catch (err) {
    if (err.fastRetry) { // เหมือน server: แท็บใหม่ + ทางเดิม 1 รอบ
      await warm.browser.close().catch(() => {});
      return runBooking(params, { ...opts, slow: true });
    }
    err.browser = warm.browser; // ให้ caller ปิด browser ที่ค้าง (สคริปต์เทส/cold path)
    throw err;
  }
}

/**
 * checkLogin() — เช็กเงียบๆ (headless) ว่า session ยังเข้าระบบ DNP อยู่ไหม
 * คืนสถานะ 3 แบบ (แยก "เน็ตมีปัญหา" ออกจาก "ออกจากระบบจริง" — กันแบนเนอร์หลอกที่ด่าน):
 *   'in'       = เจอปุ่ม "ออกจากระบบ" ในหน้าแรก → login อยู่
 *   'out'      = โหลดหน้าได้ แต่ไม่เจอ = session หลุด/ไม่มี → ต้อง login ใหม่
 *   'neterror' = โหลดหน้า DNP ไม่ขึ้น (timeout/เน็ตหลุด) → ตัดสิน login ไม่ได้ ไม่ใช่ logout
 */
async function checkLogin() {
  let browser;
  try {
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ storageState: STATE_PATH });
    const page = await context.newPage();
    try {
      await gotoWithRetry(page, PARK.homeUrl, { waitUntil: 'domcontentloaded' });
    } catch {
      return 'neterror'; // page.goto ล้มครบ 3 รอบ = โหลดหน้า DNP ไม่ขึ้น (เน็ต) — ไม่ใช่ session หลุด
    }
    const inside = await page.getByText('ออกจากระบบ').first()
      .waitFor({ state: 'visible', timeout: 12000 }).then(() => true).catch(() => false);
    return inside ? 'in' : 'out';
  } catch {
    return 'out'; // ไม่มีไฟล์ session / เปิด browser ไม่ได้ = ถือว่ายังไม่ login
  } finally {
    await browser?.close().catch(() => {});
  }
}

module.exports = { runBooking, warmTab, fillBooking, checkLogin, todayISO, bookDate, readTimeSlots, setReceiptWidth };
