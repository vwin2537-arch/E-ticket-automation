// fast-fill.js — "ทางด่วน" กรอกผู้เดินทาง + ตัวเทียบยอดหน้าสรุป (ยกมาจากแอปมือถือ dnp-eticket-mobile 27/12/69)
// DNP มีช่องกรอกผู้เดินทางชุดเดียว (vm.traveler_detail) · กด "เพิ่ม" = ย้ายเข้า vm.reservation_travelers แล้ว 1.5 วิต่อมา
// ล้าง "ช่องที่กรอกอยู่" (คนที่เพิ่มไปแล้วไม่โดน) → รอแค่ครั้งเดียวก่อนใส่คนสุดท้าย แทนรอทุกคน
// ⚠️ ฟังก์ชัน in* รันในหน้าเว็บ (page.evaluate) — ห้ามอ้างตัวแปรนอกฟังก์ชัน

// หา vm หน้าจองของ DNP แล้วเก็บเป็น window.__qfVm (ถึงหน้าสรุปแล้วช่องวันที่หายไป หาใหม่ไม่ได้)
// คืน false = โครงหน้าไม่เหมือนที่อ่านไว้ (DNP เปลี่ยนเว็บ) → ใช้ทางเดิม
const inFindVm = () => {
  let n = document.querySelector('input[placeholder="เลือกวันเข้าพื้นที่"]');
  while (n && !n.__vue__) n = n.parentElement;
  let vm = n && n.__vue__;
  while (vm && !('quotaRemaining' in vm && vm.nationalData)) vm = vm.$parent;
  window.__qfVm = vm || null;
  return !!(vm && vm.traveler_detail && 'traveler_code' in vm.traveler_detail
    && [vm.reservation_travelers, vm.travelerType, vm.nationalityArray, vm.vehicleOfEntry].every(Array.isArray)
    && vm.reservation_travelers.length === 0 && typeof vm.addTraveler === 'function'
    && vm.$refs && vm.$refs.travelerRuleForm);
};

// list = [{ match, nationality, name }] ทีละคน · คืน { ok } / { quota: true } / { error }
const inFastTravelers = async ({ list, settleMs }) => {
  const vm = window.__qfVm;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const add = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'เพิ่มผู้เดินทาง');
  if (!add) return { error: 'add button not found' };
  const rows = list.map((t) => ({ name: t.name,
    type: vm.travelerType.find((x) => String(x.traveler_name).includes(t.match)),
    nation: vm.nationalityArray.find((x) => String(x.nationality_name).trim() === t.nationality) }));
  if (rows.some((r) => !r.type || !r.nation)) return { error: 'type/nationality not in DNP list' };
  const put = (r) => {
    const d = vm.traveler_detail;
    vm.$set(d, 'traveler_code', r.type.traveler_code);
    vm.$set(d, 'nationality_code', r.nation.nationality_code);
    vm.$set(d, 'traveler_first_name', r.name);
  };
  let tAdd = 0;
  for (let i = 0; i < rows.length - 1; i++) {
    put(rows[i]);
    add.click(); // ใส่ค่า+กดใน task เดียว ตัวจับเวลาของ DNP แทรกล้างไม่ได้ · ตัวตรวจช่องบังคับ+โควต้าเป็นของ DNP
    if (vm.reservation_travelers.length !== i + 1) {
      const over = (q) => q !== null && q !== undefined && q !== '' && i + 1 >= Number(q);
      return over(vm.quotaRemaining) || over(vm.nationalData.quota) ? { quota: true } : { error: `DNP rejected traveler #${i + 1}` };
    }
    tAdd = performance.now();
    await sleep(0);
    await vm.$nextTick(); // ช่องกรอกผูกกับคนใหม่เสร็จก่อน (validate ของ DNP อ่านจากช่องที่วาดแล้ว)
  }
  // คนสุดท้ายไม่ได้กดเพิ่ม (DNP เก็บให้ตอนกด "ต่อไป") → ต้องพ้นตัวล้างค่าของการกดครั้งสุดท้ายก่อน
  if (tAdd) await sleep(Math.max(0, settleMs - (performance.now() - tAdd)));
  put(rows[rows.length - 1]);
  await vm.$nextTick();
  const d = vm.traveler_detail;
  if (vm.reservation_travelers.length !== rows.length - 1 || !d || !d.traveler_code || !d.nationality_code || !d.traveler_first_name) {
    return { error: 'last traveler cleared before Next' };
  }
  return { ok: true };
};

// เทียบที่ DNP เตรียมจองจริง (formForCreateData = ที่หน้าสรุปโชว์และส่งตอนเช็คเอาท์) กับที่ จนท.สั่ง
// คืนข้อความที่ไม่ตรง · null = ตรง หรือหาข้อมูลไม่เจอ (DNP เปลี่ยนเว็บ → ข้าม ไม่ขวางการขาย)
const inCheckBooked = ({ list, vehicles, date, timeSlot }) => {
  const vm = window.__qfVm, f = vm && vm.formForCreateData;
  if (!f || ![f.reservation_travelers, f.reservation_vehicles, vm.travelerType, vm.nationalityArray, vm.vehicleOfEntry].every(Array.isArray)) return null;
  const key = (a) => a.slice().sort().join();
  const code = (x, k) => (x ? x[k] : '?');
  const want = key(list.map((t) => `${code(vm.travelerType.find((x) => String(x.traveler_name).includes(t.match)), 'traveler_code')}/${
    code(vm.nationalityArray.find((x) => String(x.nationality_name).trim() === t.nationality), 'nationality_code')}`));
  const got = key(f.reservation_travelers.map((t) => `${t.traveler_code}/${t.nationality_code}`));
  const wantV = key(vehicles.map((v) => code(vm.vehicleOfEntry.find((x) => String(x.vehicle_name).includes(v.match)), 'vehicle_code')));
  const gotV = key(f.reservation_vehicles.map((v) => v.vehicle_code));
  return [want !== got && `ผู้เดินทาง (สั่ง ${list.length} ได้ ${f.reservation_travelers.length})`,
    f.reservation_travelers.some((t) => !t.first_name) && 'ชื่อว่าง', wantV !== gotV && 'ยานพาหนะ',
    date && f.date !== date && 'วันที่', !String(timeSlot).startsWith(f.start_time || '-') && 'รอบเวลา'].filter(Boolean).join(', ') || null;
};

// กล่องยอด+วิธีจ่ายอยู่ขวาบน แต่กรอกกลุ่มใหญ่เสร็จจอค้างล่างสุด (48 คน = เลื่อนขึ้น ~7 หน้าจอ) → พาไปที่กล่อง · 96 = หัวเว็บ DNP 80 + เว้น 16
const inShowSummary = () => {
  const head = [...document.querySelectorAll('p')].find((p) => p.textContent.trim() === 'สรุปรายการสั่งซื้อ');
  if (head) window.scrollTo(0, window.pageYOffset + head.getBoundingClientRect().top - 96);
};

// ทางด่วนพลาด → server เปิดแท็บใหม่แล้วกรอกด้วยทางเดิม 1 รอบ (แท็บนี้กรอกค้างครึ่งทาง ใช้ต่อไม่ได้)
// ข้อความอังกฤษ: ลงแค่หน้าต่างดำ/server.log ไม่ถึงหน้ากาก
function fastError(msg) {
  const err = new Error(msg);
  err.fastRetry = true;
  return err;
}

module.exports = { inFindVm, inFastTravelers, inCheckBooked, inShowSummary, fastError };
