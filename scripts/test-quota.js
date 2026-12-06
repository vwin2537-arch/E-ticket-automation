// เทส "โควต้าไม่พอ → เด้งถามเลื่อนวัน" ฝั่งคอม บนหน้าจำลองทั้งหมด (ไม่แตะ DNP จริง ไม่เปิด server จริง)
//  ส่วน 1: fillBooking/quotaPlan กับหน้าจองปลอม (vm แบบ DNP: quotaRemaining + methods.getQuotaRemaining)
//  ส่วน 2: หน้ากาก public/index.html กับ API ปลอม — popup ขึ้น + ยืนยันแล้วส่งจองใหม่ วันใหม่ รอบเช้า quotaMoved
// รัน: node scripts/test-quota.js   (⚠️ fillBooking ถ่าย auth/shot-error.png ทับ — สคริปต์สำรองแล้วคืนให้)
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');
const { fillBooking, todayISO } = require('../src/automation');

const T0 = todayISO();
const D = (n) => { const d = new Date(`${T0}T12:00:00`); d.setDate(d.getDate() + n); return d.toISOString().slice(0, 10); };
const bookingPage = ({ quotas, account = null }) => `<!doctype html><meta charset="utf-8"><body>
  <div id="w"><input placeholder="เลือกวันเข้าพื้นที่"></div>
  <div class="el-select" id="slot"><input placeholder="เลือกเวลา"></div>
  <div class="el-select" id="veh"><input placeholder="เลือกประเภทยานพาหนะ"></div><input placeholder="เลขทะเบียน">
  <script>
    // el-select ปลอม (รอบเวลา/รถ) — โควต้าเช็คคู่กับขั้นนี้ แล้วรอผลก่อนกรอกผู้เดินทาง
    const sel = (label) => ({ options: [{ currentLabel: label }], value: '', handleOptionSelect(o) { this.value = o.currentLabel; } });
    document.getElementById('slot').__vue__ = sel('08:00 - 11:45');
    document.getElementById('veh').__vue__ = sel('รถยนต์ 4 ล้อ');
    const Q = ${JSON.stringify(quotas)};
    const formVm = { quotaRemaining: 0, nationalData: { board_token: 'tok', quota: ${account === null ? 'null' : `'${account}'`} },
      listDateAvailable: ${JSON.stringify([0, 1, 2, 3, 4, 5, 6, 7].map(D))},
      $options: { methods: { getQuotaRemaining: async function () {
        await new Promise((r) => setTimeout(r, 50));
        if (this.ticketForm.dateOfEntryData in Q) this.quotaRemaining = Q[this.ticketForm.dateOfEntryData];
      } } } };
    document.getElementById('w').__vue__ = { $parent: formVm };
  </script></body>`;
const params = (n, extra = {}) => ({ date: T0, timeSlot: '08:00 - 11:45', vehicles: [{ match: 'รถยนต์', plate: '-' }],
  travelers: [{ match: 'ผู้ใหญ่', nationality: 'Thai', count: n }], ...extra });

(async () => {
  let ok = true; const check = (c, msg) => { console.log((c ? '  ✅ ' : '  ❌ ') + msg); if (!c) ok = false; };
  const shot = path.join(__dirname, '..', 'auth', 'shot-error.png');
  const shotBak = fs.existsSync(shot) ? fs.readFileSync(shot) : null;
  const browser = await chromium.launch({ headless: true });
  const run = async (opts, p) => {
    const ctx = await browser.newContext();
    await ctx.route('**/*', (r) => r.fulfill({ contentType: 'text/html', body: bookingPage(opts) }));
    const page = await ctx.newPage();
    await page.goto('https://e-ticket.dnp.go.th/homePage/ticketDetail/493');
    let err = null;
    try { await fillBooking(page, p, { log: () => {} }); } catch (e) { err = e; }
    await ctx.close();
    return err;
  };

  console.log('== 1A) วันนี้เหลือ 3 กลุ่ม 4 · พรุ่งนี้ 2 · มะรืน 10 → error quota found=มะรืน');
  let e = await run({ quotas: { [D(0)]: 3, [D(1)]: 2, [D(2)]: 10 } }, params(4));
  check(e && e.quota && e.quota.short === 'day', 'โยน error โควต้า (day)');
  check(e && e.quota.left === 3 && e.quota.need === 4 && e.quota.auto === true, 'left=3 need=4 auto');
  check(e && e.quota.found === D(2), `found = ${D(2)} (ข้ามพรุ่งนี้ที่ไม่พอ)`);
  check(e && e.message.startsWith('โควต้าไม่พอ'), 'ข้อความขึ้นต้น "โควต้าไม่พอ" (ตัวตรวจ 19:00 แยกนับ)');
  console.log('     ', e && e.message);

  console.log('== 1B) เต็มทุกวัน → found=null + บอกแจ้งหัวหน้า');
  e = await run({ quotas: Object.fromEntries([0, 1, 2, 3, 4, 5, 6, 7].map((n) => [D(n), 1])) }, params(3));
  check(e && e.quota && e.quota.found === null && /หัวหน้า/.test(e.message), 'ไม่มีวันที่พอ + แจ้งหัวหน้า');

  console.log('== 1C) "โควต้าคงเหลือ N คน/เดือน" เหลือ 2 กลุ่ม 3 → short=account ไม่หาวัน');
  e = await run({ quotas: { [D(0)]: 100 }, account: 2 }, params(3));
  check(e && e.quota && e.quota.short === 'account' && !e.quota.found && /โควต้าคงเหลือ 2 คน\/เดือน/.test(e.message) && /หัวหน้า/.test(e.message), 'คน/เดือน + ไม่หาวัน + แจ้งหัวหน้า');

  console.log('== 1D) จนท.เลือกพรุ่งนี้เอง พรุ่งนี้ไม่พอ → auto=false ไม่หาวัน');
  e = await run({ quotas: { [D(1)]: 1, [D(2)]: 100 } }, params(2, { date: D(1) }));
  check(e && e.quota && e.quota.auto === false && !e.quota.found && /เลือกวันอื่น/.test(e.message), 'แจ้งเฉยๆ เลือกวันอื่น');

  console.log('== 1E) ใบที่มาจาก popup (quotaMoved) วันอื่นไม่พอ → auto=true หาวันต่อ');
  e = await run({ quotas: { [D(2)]: 1, [D(3)]: 100 } }, params(2, { date: D(2), quotaMoved: true }));
  check(e && e.quota && e.quota.auto === true && e.quota.found === D(3), `หาวันต่อ found=${D(3)}`);

  console.log('== 1F) โควต้าพอ → ไม่ใช่ error โควต้า (ผ่านรอบ+รถ ไปติดช่องผู้เดินทางที่หน้าปลอมไม่มี)');
  e = await run({ quotas: { [D(0)]: 4 } }, params(4));
  check(e && !e.quota, 'ผ่านด่านโควต้า (ไปติดขั้นผู้เดินทางของหน้าปลอมตามปกติ)'); console.log('     ', e && e.message.split('\n')[0]);

  if (shotBak) fs.writeFileSync(shot, shotBak); else if (fs.existsSync(shot)) fs.unlinkSync(shot);

  // ---------- ส่วน 2: หน้ากาก ----------
  console.log('== 2) หน้ากาก: จองแล้วโควต้าไม่พอ → popup → ยืนยัน → ส่งจองใหม่ วันใหม่ รอบเช้า quotaMoved');
  const cfg = require('../src/config');
  const ctx = await browser.newContext();
  const books = [];
  await ctx.route('**/*', async (r) => {
    const u = new URL(r.request().url());
    const json = (o) => r.fulfill({ contentType: 'application/json', body: JSON.stringify(o) });
    if (u.pathname === '/') return r.fulfill({ contentType: 'text/html', body: fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html')) });
    if (u.pathname === '/api/config') return json({ park: cfg.PARK.name, timeSlots: cfg.TIME_SLOTS, slotCloseBufferMin: cfg.SLOT_CLOSE_BUFFER_MIN, vehicles: cfg.VEHICLE_TYPES, travelers: cfg.TRAVELER_TYPES });
    if (u.pathname === '/api/pool-status') return json({ ready: 1, warming: 0, size: 1, bookDate: T0, slots: cfg.TIME_SLOTS.map((t) => ({ text: t, disabled: false })), pending: 0, maxPending: 3 });
    if (u.pathname === '/api/login-status') return json({ status: 'in' });
    if (u.pathname === '/api/paper-size') return json({ width: 80 });
    if (u.pathname === '/api/book-progress') return json({ idle: true });
    if (u.pathname === '/api/book') {
      const b = JSON.parse(r.request().postData());
      books.push(b);
      if (books.length === 1) return json({ ok: false, error: 'โควต้าไม่พอ — ...', quota: { short: 'day', left: 3, need: 4, date: T0, auto: true, found: D(1), unknown: false } });
      return json({ ok: true, total: 4, message: 'กรอกครบ 4 คน ถึงหน้าสรุปแล้ว' });
    }
    return r.fulfill({ status: 404, body: '' });
  });
  const pg = await ctx.newPage();
  await pg.goto('http://localhost:5179/');
  await pg.waitForFunction(() => document.querySelector('#go') && !document.querySelector('#go').disabled, null, { timeout: 10000 });
  await pg.evaluate(() => { // ใส่ผู้ใหญ่ไทย 4 คน
    const inp = [...document.querySelectorAll('input[type=number]')][0];
    if (inp) { inp.value = '4'; inp.dispatchEvent(new Event('input', { bubbles: true })); inp.dispatchEvent(new Event('change', { bubbles: true })); }
  });
  await pg.click('#go');
  await pg.waitForSelector('#quotaAsk', { timeout: 10000 }).catch(() => {});
  const askText = await pg.evaluate(() => (document.getElementById('quotaAsk') || {}).innerText || '');
  check(!!askText, 'popup ขึ้น'); console.log('     ', JSON.stringify(askText));
  check(/วันนี้เหลือ 3 คน/.test(askText) && /กลุ่มนี้ 4 คน/.test(askText) && askText.includes('พรุ่งนี้') && askText.includes('ช่วงเช้า'), 'ข้อความ: เหลือ 3 กลุ่ม 4 · พรุ่งนี้ ช่วงเช้า');
  check(!books[0].quotaMoved, 'ใบแรกไม่มี quotaMoved');
  await pg.click('#quotaYes');
  await pg.waitForFunction(() => /✅/.test(document.getElementById('msg').textContent), null, { timeout: 10000 }).catch(() => {});
  check(books.length === 2, 'ยืนยันแล้วส่งจองใหม่เองทันที');
  if (books[1]) {
    check(books[1].date === D(1) && books[1].timeSlot === cfg.TIME_SLOTS[0], `ใบใหม่ = ${D(1)} รอบเช้า`);
    check(books[1].quotaMoved === true, 'ใบใหม่ quotaMoved=true');
    check(JSON.stringify(books[1].travelers) === JSON.stringify(books[0].travelers), 'ผู้เดินทางชุดเดิม');
  }
  check(await pg.evaluate(() => !document.getElementById('quotaAsk')), 'popup ปิดแล้ว');
  const back = await pg.waitForFunction((t) => document.getElementById('date').value === t, T0, { timeout: 3000 }).then(() => true).catch(() => false);
  check(back, 'ใบที่เลื่อนวันจบแล้ว แผงกลับเป็นวันนี้ (ใบต่อไปลองวันนี้ก่อน)');

  // ยกเลิก: ส่งใบใหม่ด้วยโควต้าไม่พออีกรอบ แล้วกดยกเลิก
  books.length = 0;
  await pg.click('#go');
  await pg.waitForSelector('#quotaAsk', { timeout: 10000 }).catch(() => {});
  await pg.click('#quotaNo').catch(() => {});
  const m = await pg.evaluate(() => document.getElementById('msg').textContent);
  check(books.length === 1 && /ไม่ได้จอง/.test(m), 'ยกเลิก → ไม่ส่งจองซ้ำ + บอกไม่ได้จอง');
  check(books[0] && books[0].date === T0, 'ใบถัดมาส่งเป็นวันนี้');
  await browser.close();
  console.log(ok ? 'ALL PASS' : 'SOME FAILED');
  process.exit(ok ? 0 : 1);
})();
