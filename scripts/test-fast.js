// เทสทางด่วนฝั่งคอมบนหน้าจองจริงของ DNP + API ปลอม (ไม่ login ไม่สร้างใบจอง) — สนามทดสอบยืมจาก ../dnp-eticket-mobile/scripts/dnp-stage.js
// รัน: NODE_PATH=$PWD/node_modules node scripts/test-fast.js random 0 25 | diff | cases | speed 30 6
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');
const S = require('../../dnp-eticket-mobile/scripts/dnp-stage.js');
const { fillBooking } = require('../src/automation');
const { pickDate } = require('../src/datepicker');
const { TRAVELER_TYPES: TT, VEHICLE_TYPES: VT, TIME_SLOTS } = require('../src/config');
let ok = true;
const check = (c, msg) => { if (!c) ok = false; console.log((c ? '✅ ' : '❌ ') + msg); return c; };
function rng(seed) { let x = seed * 2654435761 % 4294967296 || 1; return () => (x = (x * 1664525 + 1013904223) % 4294967296) / 4294967296; }
// parts = [[ลำดับประเภทใน config, จำนวน]] · ลำดับประเภท/รถใน config ตรงกับ S.TYPES / S.VEHICLES (คัดจาก DNP จริง)
const mk = (parts, veh = [3], slot = 0) => ({ parts, veh, date: S.iso(1), timeSlot: TIME_SLOTS[slot],
  vehicles: veh.map((v) => ({ match: VT[v].match, plate: '-' })), travelers: parts.map(([i, count]) => ({ match: TT[i].match, nationality: TT[i].nationality, count })) });
async function verify(page, p) {
  const b = await S.booked(page), bad = []; if (!b || !b.onSummary) return 'ไม่ถึงหน้าสรุป';
  const T = p.parts.flatMap(([i, n]) => Array(n).fill(`${S.TYPES[i][0]}|${TT[i].nationality === 'Thai' ? 'N0' : 'N1'}|${S.TYPES[i][1]}|มีชื่อ`)).sort();
  const V = p.veh.map((v) => `${S.VEHICLES[v][0]}|-`).sort();
  if (b.date !== p.date || b.start !== p.timeSlot.slice(0, 5)) bad.push(`วัน/รอบ ${b.date} ${b.start}`);
  if (JSON.stringify(b.travelers.sort()) !== JSON.stringify(T)) bad.push(`ผู้เดินทาง ${b.travelers.length}/${T.length}`);
  if (JSON.stringify(b.vehicles.sort()) !== JSON.stringify(V)) bad.push('รถ');
  const baht = p.parts.reduce((s, [i, n]) => s + n * S.TYPES[i][1], 0) + p.veh.reduce((s, v) => s + S.VEHICLES[v][1], 0);
  const m = b.text.replace(/[\s,]+/g, ' ').match(/รวมค่าบริการทั้งหมดทั้งหมด (\d+) บาท/);
  if (!m || +m[1] !== baht) bad.push(`ยอด ${m ? m[1] : 'หาไม่เจอ'}≠${baht}`);
  return bad.join(' · ') || null;
}
// เปิดหน้า + เลือกวันรอไว้ เหมือน warmTab
async function warm(browser, p, o = {}) {
  const t = await S.open({ browser, viewport: { width: 1400, height: 1000 }, wait: 40000, ...o });
  await t.page.waitForLoadState('networkidle'); await pickDate(t.page, 'เลือกวันเข้าพื้นที่', p.date); await t.page.waitForLoadState('networkidle');
  return t;
}
async function fill(t, p, slow) { // เวลา = ถึงหน้าสรุป (ไม่รวมเด้งหน้าต่าง/ถ่ายภาพ ซึ่งเหมือนเดิมทั้ง 2 ทาง)
  const s = Date.now(); let end = 0; const w = t.page.getByRole('button', { name: /เช็คเอาท์/ }).waitFor({ timeout: 170000 }).then(() => { end = Date.now(); }, () => {});
  const r = await fillBooking(t.page, p, { log: () => {}, slow }).catch((err) => ({ err })); if (!r.err) await w;
  return { ...r, sec: ((end || Date.now()) - s) / 1000 };
}
async function pool(n, jobs) { const q = jobs.slice(); await Promise.all(Array.from({ length: n }, async () => { while (q.length) await q.shift()(); })); }

async function random(from, to) {
  const browser = await chromium.launch(); let pass = 0, ppl = 0, max = 0;
  await pool(3, Array.from({ length: to - from }, (_, k) => async () => {
    const i = from + k, r = rng(i + 101), total = 1 + Math.floor(r() * (i % 10 === 9 ? 48 : i % 4 === 3 ? 15 : 5)), parts = [];
    for (let left = total; left > 0;) { const n = 1 + Math.floor(r() * left); parts.push([Math.floor(r() * 11), n]); left -= n; }
    const p = mk(parts, r() < 0.12 ? [2, 2, 3] : [Math.floor(r() * 7)], r() < 0.5 ? 0 : 1), o = { latency: Math.floor(r() * 700), cpu: 1 + Math.floor(r() * 4) };
    const t = await warm(browser, p, o), x = await fill(t, p);
    const bad = x.err ? x.err.message : !x.fast ? 'ไม่ได้วิ่งทางด่วน' : await verify(t.page, p);
    if (bad) check(false, `รอบ ${i} คน=${total} ${JSON.stringify(o)}: ${bad}`); else pass++;
    ppl += total; max = Math.max(max, x.sec); await t.ctx.close();
  }));
  check(pass === to - from, `สุ่ม ${from}-${to - 1}: ถูก ${pass}/${to - from} · ${ppl} คน · นานสุด ${max.toFixed(1)} วิ`); await browser.close();
}
async function diff() {
  const browser = await chromium.launch(); const raw = (pg) => pg.evaluate(() => JSON.stringify(window.__qfVm.formForCreateData, (k, v) => (k === 'first_name' ? !!v : v)));
  await pool(3, [mk([[0, 1]]), mk([[0, 1], [2, 2], [10, 1]], [3], 1), mk([[4, 3], [5, 1], [9, 2]], [2, 2]), mk([[2, 6], [3, 3]], [4]), mk([[0, 5], [1, 5], [6, 1], [7, 1], [8, 1]], [5], 1)].map((p, i) => async () => {
    const o = []; for (const slow of [true, false]) { const t = await warm(browser, p); const x = await fill(t, p, slow); o.push({ x, bad: x.err ? x.err.message : await verify(t.page, p), raw: await raw(t.page) }); await t.ctx.close(); }
    check(!o[0].bad && !o[1].bad && o[0].raw === o[1].raw && !o[0].x.fast && o[1].x.fast, `โจทย์ ${i + 1} เหมือนกันทุกช่อง · เดิม ${o[0].x.sec.toFixed(1)} → ด่วน ${o[1].x.sec.toFixed(1)} วิ ${o[0].bad || ''}${o[1].bad || ''}`);
  })); await browser.close();
}
async function speed(n, cpu) {
  const browser = await chromium.launch(), p = mk(n > 1 ? [[0, n - 1], [2, 1]] : [[0, 1]]), s = {};
  await Promise.all([true, false].map(async (slow) => { const t = await warm(browser, p, { cpu }); const x = await fill(t, p, slow); s[slow] = x.sec; check(!x.err && !await verify(t.page, p), `${n} คน ${slow ? 'เดิม' : 'ด่วน'} ${x.sec.toFixed(1)} วิ ${x.err ? x.err.message : ''}`); }));
  console.log(`   = เร็วขึ้น ${(s.true / s.false).toFixed(1)} เท่า`); await browser.close();
}
const inView = (page) => page.evaluate(() => { const g = (s, x) => [...document.querySelectorAll(s)].find((e) => e.textContent.trim() === x).getBoundingClientRect(); return { head: g('p', 'สรุปรายการสั่งซื้อ').top, checkout: g('button', 'เช็คเอาท์').bottom }; });
async function cases() {
  const browser = await chromium.launch(), G = mk([[0, 3]]);
  const onNext = (t, js) => t.page.evaluate((js) => document.addEventListener('click', (e) => { const b = e.target.closest && e.target.closest('button'); if (b && b.textContent.trim() === 'ต่อไป') new Function('v', js)(window.__qfVm); }, true), js);
  const list = {
    'คนหายก่อนหน้าสรุป → จับได้ + สั่งกรอกใหม่': async (say) => { const t = await warm(browser, G); await onNext(t, 'v.reservation_travelers.pop()'); const x = await fill(t, G); say(x.err && x.err.mismatch && x.err.fastRetry, x); },
    'ผิดประเภท 1 คน → จับได้': async (say) => { const t = await warm(browser, G); await onNext(t, "v.reservation_travelers[0].traveler_code='T1'"); const x = await fill(t, G); say(x.err && x.err.mismatch, x); },
    'ทางเดิมยอดผิด → จับได้ + ไม่วนกรอกซ้ำ': async (say) => { const t = await warm(browser, G); await onNext(t, 'v.reservation_travelers.pop()'); const x = await fill(t, G, true); say(x.err && x.err.mismatch && !x.err.fastRetry && /ยอดหน้าสรุปไม่ตรง/.test(x.err.message), x); },
    'โครงหน้า DNP เปลี่ยน → ทางเดิมเอง ยอดถูก': async (say) => { const t = await warm(browser, G); await t.page.evaluate(() => { let n = document.querySelector('input[placeholder="เลือกวันเข้าพื้นที่"]'); while (!n.__vue__) n = n.parentElement; let v = n.__vue__; while (!('quotaRemaining' in v)) v = v.$parent; v.nationalityArray = Object.assign({}, v.nationalityArray); }); const x = await fill(t, G); say(!x.err && !x.fast && !await verify(t.page, G), x); },
    'ค่าคนสุดท้ายถูกล้าง → สั่งกรอกใหม่': async (say) => { const t = await warm(browser, G); await onNext(t, "v.traveler_detail.traveler_code=''"); const x = await fill(t, G); say(x.err && x.err.fastRetry && !x.err.mismatch, x); },
    'โควต้าเหลือ 3 กลุ่ม 5 → หยุดก่อนกรอกคน': async (say) => { const p = mk([[0, 5]]); const t = await warm(browser, p, { quota: 3 }); const x = await fill(t, p); say(x.err && x.err.quota && x.err.quota.short === 'day' && !x.err.fastRetry, x); },
    'โควต้าหมดระหว่างกรอก → ฟ้องโควต้า ไม่กรอกซ้ำ': async (say) => { const p = mk([[0, 20]]); const t = await warm(browser, p); t.page.evaluate(async () => { while (!window.__qfVm || window.__qfVm.reservation_travelers.length < 5) await new Promise((r) => setTimeout(r, 1)); window.__qfVm.quotaRemaining = 8; }).catch(() => {}); const x = await fill(t, p); say(x.err && x.err.quota && !x.err.fastRetry, x); },
    'เน็ตช้า 2.5 วิ + เครื่องช้า 6 เท่า': async (say) => { const p = mk([[0, 2], [2, 3]]); const t = await warm(browser, p, { latency: 2500, cpu: 6 }); const x = await fill(t, p); say(!x.err && x.fast && !await verify(t.page, p), x); },
    'ถึงหน้าสรุป 48 คน → เห็นยอด+เช็คเอาท์เลย (จอเตี้ย 640 ก็เห็น)': async (say) => { const p = mk([[0, 48]]); const t = await warm(browser, p); const x = await fill(t, p); const v = await inView(t.page); say(!x.err && v.head >= 80 && v.checkout <= 640, x.err ? x : v); },
    'ถึงหน้าสรุป 2 คน → เห็นยอด+เช็คเอาท์เลย': async (say) => { const p = mk([[0, 2]]); const t = await warm(browser, p); const x = await fill(t, p); const v = await inView(t.page); say(!x.err && v.head >= 80 && v.checkout <= 640, x.err ? x : v); },
    'ถึงหน้าสรุป 6 คน ทางเดิม → เห็นยอด+เช็คเอาท์เลย': async (say) => { const p = mk([[0, 6]]); const t = await warm(browser, p); const x = await fill(t, p, true); const v = await inView(t.page); say(!x.err && v.head >= 80 && v.checkout <= 640, x.err ? x : v); },
    'โหมดทดสอบ (dryRun) → ครบแต่ไม่กดต่อไป': async (say) => { const t = await warm(browser, G); const r = await fillBooking(t.page, G, { log: () => {}, dryRun: true }).catch((err) => ({ err })); const v = await t.page.evaluate(() => [window.__qfVm.reservation_travelers.length, window.__qfVm.traveler_detail.traveler_code, window.__qfVm.isCreate]); say(r.ok && r.fast && v[0] === 2 && v[1] === 'T0' && v[2] === true, [r, v]); },
  };
  await pool(3, Object.entries(list).map(([n, fn]) => async () => { try { await fn((c, x) => { if (!check(!!c, n)) console.log('    ', x && x.err ? [x.err.message, x.err.fastRetry, x.err.mismatch] : JSON.stringify(x)); }); } catch (e) { check(false, `${n} — ${e.message.slice(0, 250)}`); } }));
  await browser.close();
}
const [mode, a, b] = process.argv.slice(2);
({ random: () => random(+a, +b), speed: () => speed(+a, +b), diff, cases })[mode]().then(() => { console.log(ok ? 'ผ่านทั้งหมด' : 'มีข้อไม่ผ่าน'); process.exit(ok ? 0 : 1); }, (e) => { console.error(e); process.exit(1); });
