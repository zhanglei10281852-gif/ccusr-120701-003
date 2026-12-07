// 场景初始素材：在设备进程启动前直接构造其落盘状态（虚拟介质的出厂/现场快照）。
// 所有后续办理仍必须经过真实设备端口与读回，种子只负责把故事起点放到指定现场。
import { readFileSync } from 'node:fs';
import { FIXTURES } from './images.mjs';
import { encodeCalRecord, encodeMarker } from './codec.mjs';

export function blankEepromState(unit, { legacyArchive = null, legacyUnit = null } = {}) {
  const buf = Buffer.alloc(256, 0xff);
  if (legacyArchive) {
    const arc = Buffer.isBuffer(legacyArchive) ? legacyArchive : readFileSync(legacyArchive);
    // 旧格式不可变槽 [0,32)：取该单元的两条 16B 记录放入 EEPROM 0..31。
    const target = Number(legacyUnit ?? unit);
    let copied = 0;
    for (let i = 0; i < arc.length && copied < 32; i += 16) {
      const r = arc.subarray(i, i + 16);
      if (r.readUInt16LE(0) === target && r[3] === 1) {
        r.copy(buf, copied);
        copied += 16;
      }
    }
  }
  return { unit: String(unit), boot: 1, address: 0, bytes: [...buf], writes: [], busyTo: 0, tick: 0 };
}

export function blankNorState() {
  return { boot: 1, clock: 0, bytes: Array(512).fill(255), busyUntil: 0, eraseCount: Array(8).fill(0), journal: [] };
}

// 把若干镜像（已重定位的安装字节）放到 NOR 相对地址，构造现场闪存快照。
export function norStateWithImages(entries) {
  const s = blankNorState();
  for (const { bytes, address } of entries) {
    const b = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes, 'hex');
    for (let i = 0; i < b.length; i++) s.bytes[address + i] = b[i];
    s.journal.push({ boot: 1, address, kind: 'seed-image', physical_n: b.length, at: 0 });
  }
  return s;
}

export function defaultBootromState(chip = 'M4') {
  return {
    chip, boot: 1, active: 'A', mode: 'normal',
    banks: { A: { build: 21, format: 1 }, B: { build: null, format: null } },
    battery: 100, health: [],
  };
}

export function courseState(side, confirmed = []) {
  return { side, boot: 1, confirmed };
}

export function probeState(unit) {
  return { unit: String(unit), boot: 1, clock: 0, publish: null, history: [] };
}

export function stripState() {
  return { boot: 1, physical: [], history: [], clock: 0, selected: null };
}

export function fixtureState() {
  return { boot: 1, clock: 0, holder: null, energy: 0, observations: [] };
}

// 构造一条参比日志行。
export function refRow(row) { return JSON.stringify(row); }

// 生成某代的完整 low/high 测量+提交行（与 calibration-seat 落盘格式一致）。
export function measurementLogRows({ generation, device, certificate, channels, correctedAsReference = true }) {
  const rows = [{ kind: 'start', generation }];
  for (const c of channels) {
    for (const [point, raw, reference] of [
      ['low', c.lowAdc, c.lowTempMc],
      ['high', c.highAdc, c.highTempMc],
    ]) {
      rows.push({ kind: 'read', generation, device: String(device), channel: c.channel, certificate, point, raw, reference, seq: rows.length });
      rows.push({ kind: 'commit', generation, device: String(device), channel: c.channel, certificate, point, raw, reference, corrected: correctedAsReference ? reference : c.corrected ?? reference, seq: rows.length });
    }
    if (c.mid) {
      rows.push({ kind: 'read', generation, device: String(device), channel: c.channel, certificate, point: 'mid', raw: c.mid.adc, reference: c.mid.refMc, seq: rows.length });
      rows.push({ kind: 'commit', generation, device: String(device), channel: c.channel, certificate, point: 'mid', raw: c.mid.adc, reference: c.mid.refMc, corrected: c.mid.refMc, seq: rows.length });
    }
  }
  return rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
}

// 直接把一组新校准记录写入 EEPROM 状态对象的指定槽（用于修复场景的现场损坏种子）。
export function writeCalSlotIntoEepromState(eepState, { bank, records }) {
  const address = bank === 'A' ? 32 : 80;
  records.forEach((r, i) => {
    const buf = encodeCalRecord(r);
    buf.forEach((v, j) => { eepState.bytes[address + i * 24 + j] = v; });
  });
  return eepState;
}

export function writeMarkerIntoEepromState(eepState, bank, marker) {
  const address = bank === 'A' ? 128 : 144;
  const buf = encodeMarker(marker);
  buf.forEach((v, j) => { eepState.bytes[address + j] = v; });
  return eepState;
}

export function fixturePath(name) { return `${FIXTURES}${name}`; }
