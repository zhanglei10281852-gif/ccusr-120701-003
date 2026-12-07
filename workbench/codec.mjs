// 纯数据编解码与领域规则：启动标记、新版双通道校准记录、旧工厂格式。
// 所有算法均依据 fixtures/link-relocation.json、independent-calibration.json
// 与 factory-and-classes.json 中给出的契约实现，不依赖任何第三方包。
import { crc32 as zlibCrc32 } from 'node:zlib';

export const CRC32 = (buf) => zlibCrc32(buf) >>> 0;

// CRC16/CCITT-FALSE：poly 0x1021，init 0xffff，不反射，不异或输出。
export function crc16Ccitt(buf) {
  let crc = 0xffff;
  for (const byte of buf) {
    crc ^= byte << 8;
    for (let i = 0; i < 8; i++) {
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc & 0xffff;
}

export const BANK_CODE = { A: 1, B: 2 };
export const BANK_FROM_CODE = { 1: 'A', 2: 'B' };
export const MARKER_MAGIC = 0xcaFE; // 51966
export const MARKER_SLOT_BYTES = 16;
export const MARKER_EEPROM_SLOT = { A: 128, B: 144 }; // boot_markers [128,160)
export const MARKER_STATUS = { TRIAL_PENDING: 127, ACCEPTED: 63, ROLLED_BACK: 31 };

// 标记 CRC 覆盖 bytes[0,12) 与 byte13(reserved)；状态字节 offset12 是独立单向字段，
// 不在 CRC 输入内；crc16 本身在 14..15。
export function encodeMarker({ bank, format, build, imageCrc, sequence, status = MARKER_STATUS.TRIAL_PENDING, reserved = 0 }) {
  const b = Buffer.alloc(MARKER_SLOT_BYTES);
  b.writeUInt16LE(MARKER_MAGIC, 0);
  b[2] = BANK_CODE[bank];
  b[3] = format;
  b.writeUInt16LE(build, 4);
  b.writeUInt32LE(imageCrc >>> 0, 6);
  b.writeUInt16LE(sequence & 0xffff, 10);
  b[12] = status;
  b[13] = reserved & 0xff;
  const crcInput = Buffer.concat([b.subarray(0, 12), b.subarray(13, 14)]);
  b.writeUInt16LE(crc16Ccitt(crcInput), 14);
  return b;
}

export function decodeMarker(buf) {
  const b = Buffer.from(buf);
  if (b.length < MARKER_SLOT_BYTES) throw new Error('marker too short');
  const magic = b.readUInt16LE(0);
  const storedCrc = b.readUInt16LE(14);
  const crcInput = Buffer.concat([b.subarray(0, 12), b.subarray(13, 14)]);
  const calcCrc = crc16Ccitt(crcInput);
  return {
    magic,
    magicOk: magic === MARKER_MAGIC,
    bankCode: b[2],
    bank: BANK_FROM_CODE[b[2]] ?? null,
    format: b[3],
    build: b.readUInt16LE(4),
    imageCrc: b.readUInt32LE(6),
    sequence: b.readUInt16LE(10),
    status: b[12],
    statusName: Object.entries(MARKER_STATUS).find(([, v]) => v === b[12])?.[0] ?? 'UNKNOWN',
    reserved: b[13],
    crc: storedCrc,
    crcOk: storedCrc === calcCrc,
  };
}

// 状态单向推进规则：127 -> 63 / 31；63 与 31 为终态（要换版需新银行/新序号记录）。
export function canTransitionMarker(fromStatus, toStatus) {
  if (fromStatus === toStatus) return true;
  return fromStatus === MARKER_STATUS.TRIAL_PENDING &&
    (toStatus === MARKER_STATUS.ACCEPTED || toStatus === MARKER_STATUS.ROLLED_BACK);
}

// 新版 24 字节/通道记录（format 2 为旧 12bit 物理 ADC，format 3 为 14bit）。
// 布局：format u8, channel u8, unit u16, mount u16, lowAdc u16, highAdc u16,
//      lowTemp i32 mC, highTemp i32 mC, refGeneration u16, crc32 LE over [0,20)。
export const CAL_RECORD_BYTES = 24;
export const CAL_SLOT_BYTES = 48;
export const CAL_SLOT = { A: 32, B: 80 }; // new_slot_A [32,80), new_slot_B [80,128)
export const LEGACY_IMMUTABLE_RANGE = [0, 32]; // 本板旧格式两条 16B 记录

export function encodeCalRecord({ format, channel, unit, mount, lowAdc, highAdc, lowTempMc, highTempMc, generation }) {
  const b = Buffer.alloc(CAL_RECORD_BYTES);
  b[0] = format;
  b[1] = channel;
  b.writeUInt16LE(unit & 0xffff, 2);
  b.writeUInt16LE(mount & 0xffff, 4);
  b.writeUInt16LE(lowAdc & 0xffff, 6);
  b.writeUInt16LE(highAdc & 0xffff, 8);
  b.writeInt32LE(lowTempMc | 0, 10);
  b.writeInt32LE(highTempMc | 0, 14);
  b.writeUInt16LE(generation & 0xffff, 18);
  b.writeUInt32LE(CRC32(b.subarray(0, 20)), 20);
  return b;
}

export function decodeCalRecord(buf) {
  const b = Buffer.from(buf);
  if (b.length < CAL_RECORD_BYTES) throw new Error('cal record too short');
  return {
    format: b[0],
    channel: b[1],
    unit: b.readUInt16LE(2),
    mount: b.readUInt16LE(4),
    lowAdc: b.readUInt16LE(6),
    highAdc: b.readUInt16LE(8),
    lowTempMc: b.readInt32LE(10),
    highTempMc: b.readInt32LE(14),
    generation: b.readUInt16LE(18),
    crc: b.readUInt32LE(20),
    crcOk: CRC32(b.subarray(0, 20)) === b.readUInt32LE(20),
  };
}

// 一个校准槽 = 同一定标代的两个通道记录。
export function encodeCalSlot(records) {
  const slot = Buffer.alloc(CAL_SLOT_BYTES);
  for (const r of records) {
    const rec = encodeCalRecord(r);
    rec.copy(slot, r.channel * CAL_RECORD_BYTES);
  }
  return slot;
}

export function decodeCalSlot(slotBytes) {
  const slot = Buffer.from(slotBytes);
  return [0, 1].map((ch) => decodeCalRecord(slot.subarray(ch * 24, ch * 24 + 24)));
}

// 旧工厂 16 字节格式（factory-cal.bin / factory-reader.mjs 同一契约）。
export function decodeLegacyRecord(b) {
  const x = Buffer.from(b.subarray(0, 16));
  return {
    unit: x.readUInt16LE(0),
    channel: x[2],
    format: x[3],
    slopeUQ16: x.readUInt16LE(4),
    offsetMc: x.readInt16LE(6),
    rawLow: x.readUInt16LE(8),
    rawHigh: x.readUInt16LE(10),
    crc: x.readUInt32LE(12),
    crcOk: CRC32(x.subarray(0, 12)) === x.readUInt32LE(12),
  };
}

export function decodeFactoryArchive(buf, { unit } = {}) {
  const b = Buffer.from(buf);
  if (b.length % 16 !== 0) throw new Error('factory archive length must be multiple of 16');
  const all = [];
  for (let i = 0; i < b.length; i += 16) {
    const r = decodeLegacyRecord(b.subarray(i, i + 16));
    all.push(r);
  }
  return unit === undefined ? all : all.filter((r) => r.unit === Number(unit));
}

// 四舍五入到最近整数 mC，恰好 0.5 向远离零方向。
export function roundTiesAway(v) {
  return v >= 0 ? Math.floor(v + 0.5) : Math.ceil(v - 0.5);
}

// 旧格式传感器规则：temperature_mC = (raw/1024) * slope_uQ16 / 65536 * 1_000_000 + offset_mC
export function legacyTemperatureMc(rec, raw) {
  const v = (raw / 1024) * (rec.slopeUQ16 / 65536) * 1_000_000 + rec.offsetMc;
  return roundTiesAway(v);
}

// 两点线性拟合（ADC -> mC），用于中间点误差界核对。
export function linearFitMc({ lowAdc, lowTempMc, highAdc, highTempMc }) {
  const k = (highTempMc - lowTempMc) / (highAdc - lowAdc);
  return (adc) => lowTempMc + (adc - lowAdc) * k;
}

export function midpointErrorMc(fit, midAdc, midRefMc) {
  return Math.abs(roundTiesAway(fit(midAdc)) - midRefMc);
}
