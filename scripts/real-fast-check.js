// ลองทางด่วนฝั่งคอมกับ DNP จริง หยุดที่หน้าสรุป — ต้อง npm run login ก่อน (access_token อายุ 2 ชม.)
// 🔒 หลังเปิดแท็บ: ปล่อยผ่านเฉพาะ GET และ POST ที่เป็นการอ่าน (/v1/dynamic-data/*, รายชื่ออุทยาน) คำสั่งอื่นถูกตัด + ไม่มีการกดเช็คเอาท์
// รัน: NODE_PATH=$PWD/node_modules node scripts/real-fast-check.js <types|sizes>
const { warmTab, fillBooking, todayISO } = require('../src/automation');
const { pickDate } = require('../src/datepicker');
const { TRAVELER_TYPES: TT, VEHICLE_TYPES: VT, TIME_SLOTS } = require('../src/config');
const { booked, iso } = require('../../dnp-eticket-mobile/scripts/dnp-stage.js');
const R = { // [[ประเภท, จำนวน]...], [รถ...], รอบ, วัน (0=วันนี้ 1=พรุ่งนี้)
  types: [...TT.map((_, i) => [[[i, 2]], [i % VT.length], i % 2, i % 3 ? 1 : 0]), [TT.map((_, i) => [i, 1]), [0, 1, 2], 1, 0]],
  sizes: [[[[0, 1]], [3], 0, 1], [[[0, 2]], [3], 0, 1], [[[0, 2], [2, 2]], [3], 1, 1], [[[0, 5], [1, 2]], [3], 0, 1], [[[2, 10], [0, 5]], [4], 0, 1], [[[0, 20], [4, 10]], [4], 1, 1], [[[2, 40], [3, 8]], [4], 0, 1], [[[0, 3]], [2, 2, 2], 0, 1]],
}[process.argv[2]];
(async () => {
  const blocked = []; let good = 0;
  const t = await warmTab(R[0][3] ? iso(1) : todayISO(), { headless: true, log: () => {} });
  await t.context.route('**/*', (r) => { const q = r.request(), m = q.method(), p = new URL(q.url()).pathname;
    if (m === 'GET' || m === 'OPTIONS' || (m === 'POST' && /^\/+v1\/(dynamic-data\/|entrepreneur-national-park\/list$)/.test(p))) return r.continue();
    blocked.push(`${m} ${p}`); return r.abort(); });
  for (let i = 0; i < R.length; i++) {
    const [parts, veh, slot, day] = R[i], n = parts.reduce((s, x) => s + x[1], 0), date = day ? iso(1) : todayISO();
    if (i) { await t.page.reload({ waitUntil: 'networkidle' }); await pickDate(t.page, 'เลือกวันเข้าพื้นที่', date); await t.page.waitForLoadState('networkidle'); }
    const p = { date, timeSlot: TIME_SLOTS[slot], vehicles: veh.map((v) => ({ match: VT[v].match, plate: '-' })), travelers: parts.map(([k, count]) => ({ match: TT[k].match, nationality: TT[k].nationality, count })) };
    const s = Date.now(); let end = 0; const w = t.page.getByRole('button', { name: /เช็คเอาท์/ }).waitFor({ timeout: 60000 }).then(() => { end = Date.now(); }, () => {});
    const x = await fillBooking(t.page, p, { log: () => {} }).catch((err) => ({ err })), bad = [];
    if (x.err) bad.push(x.err.message); else {
      await w; const b = await booked(t.page);
      if (!x.fast) bad.push('ไม่ได้วิ่งทางด่วน');
      if (b.date !== date || b.start !== p.timeSlot.slice(0, 5)) bad.push(`วัน/รอบ ${b.date} ${b.start}`);
      if (b.travelers.length !== n || b.travelers.some((y) => /ไม่มีชื่อ/.test(y))) bad.push(`คน ${b.travelers.length}/${n}`);
      parts.forEach(([k, c]) => { const g = b.travelers.filter((y) => y.includes(TT[k].match) && +y.split('|')[2] === TT[k].price).length; if (g !== c) bad.push(`${TT[k].label} ${g}/${c}`); });
      if (b.vehicles.length !== veh.length || veh.some((v) => !b.vehicles.some((y) => y.includes(VT[v].match)))) bad.push('รถ ' + b.vehicles);
      const baht = parts.reduce((a, [k, c]) => a + TT[k].price * c, 0) + veh.reduce((a, v) => a + VT[v].price, 0);
      const m = b.text.replace(/[\s,]+/g, ' ').match(/รวมค่าบริการทั้งหมดทั้งหมด (\d+) บาท/); if (!m || +m[1] !== baht) bad.push(`ยอด ${m ? m[1] : 'หาไม่เจอ'}≠${baht}`);
    }
    if (!bad.length) good++;
    console.log(`${bad.length ? '❌' : '✅'} ${n} คน ${veh.length} คัน ${day ? 'พรุ่งนี้' : 'วันนี้'}${slot ? 'บ่าย' : 'เช้า'} ${parts.length === 1 ? TT[parts[0][0]].label + ' + ' + VT[veh[0]].label : ''} · ${end ? ((end - s) / 1000).toFixed(1) + ' วิ' : ''} ${bad.join(' · ')}`);
  }
  console.log(`ถูก ${good}/${R.length} · คำสั่งที่ถูกตัด: ${blocked.join(', ') || 'ไม่มี'}`);
  await t.browser.close(); process.exit(good === R.length ? 0 : 1);
})().catch((e) => { console.error(e.message); process.exit(1); });
