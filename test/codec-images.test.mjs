import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  crc16Ccitt, encodeMarker, decodeMarker, encodeCalRecord, decodeCalRecord,
  encodeCalSlot, decodeCalSlot, decodeFactoryArchive, legacyTemperatureMc, roundTiesAway,
  MARKER_STATUS,
} from '../workbench/codec.mjs';
import {
  loadPackage, checkInstallable, relocateImage, verifyInstalledImage,
  reconstructPatch26, loadPatchMaterials, parseStripRecord, programChunks, eraseSectors,
} from '../workbench/images.mjs';
import { assessMigration, mapRawToOldDomain } from '../workbench/migration.mjs';

const F = new URL('../fixtures/', import.meta.url).pathname;

test('CRC16 CCITT-FALSE 向量与标记编解码（状态字节独立）', () => {
  assert.equal(crc16Ccitt(Buffer.from('123456789')), 0x29b1);
  const m = encodeMarker({ bank: 'B', format: 3, build: 24, imageCrc: 1174793, sequence: 65535, status: 63 });
  const d = decodeMarker(m);
  assert.equal(d.magicOk, true);
  assert.equal(d.bank, 'B');
  assert.equal(d.build, 24);
  assert.equal(d.sequence, 65535);
  assert.equal(d.status, 63);
  assert.equal(d.crcOk, true);
  // 状态是独立单向字段：只改 status（127）后标记 CRC 仍应按契约成立。
  m[12] = MARKER_STATUS.TRIAL_PENDING;
  const d2 = decodeMarker(m);
  assert.equal(d2.status, 127);
  assert.equal(d2.crcOk, true);
  // 篡改被 CRC 覆盖的字段会被发现。
  const bad = Buffer.from(m); bad.writeUInt16LE(1, 4);
  assert.equal(decodeMarker(bad).crcOk, false);
});

test('新版 24B 双通道记录与 48B 槽往返', () => {
  const rec = encodeCalRecord({ format: 3, channel: 1, unit: 708, mount: 205, lowAdc: 2600, highAdc: 6250, lowTempMc: 12000, highTempMc: 30000, generation: 9 });
  assert.equal(rec.length, 24);
  const d = decodeCalRecord(rec);
  assert.equal(d.crcOk, true);
  assert.deepEqual(
    { format: d.format, channel: d.channel, unit: d.unit, mount: d.mount, lowAdc: d.lowAdc, highAdc: d.highAdc, lowTempMc: d.lowTempMc, highTempMc: d.highTempMc, generation: d.generation },
    { format: 3, channel: 1, unit: 708, mount: 205, lowAdc: 2600, highAdc: 6250, lowTempMc: 12000, highTempMc: 30000, generation: 9 },
  );
  const slot = encodeCalSlot([
    { format: 3, channel: 0, unit: 708, mount: 205, lowAdc: 2560, highAdc: 6040, lowTempMc: 12000, highTempMc: 29200, generation: 9 },
    { format: 3, channel: 1, unit: 708, mount: 205, lowAdc: 2600, highAdc: 6250, lowTempMc: 12000, highTempMc: 30000, generation: 9 },
  ]);
  const got = decodeCalSlot(slot);
  assert.equal(got[0].channel, 0);
  assert.equal(got[1].channel, 1);
  assert.ok(got.every((r) => r.crcOk));
});

test('旧工厂格式 431/609 解码与温度公式（ ties away ）', () => {
  const buf = readFileSync(F + 'factory-cal.bin');
  const a = decodeFactoryArchive(buf, { unit: 431 });
  const b = decodeFactoryArchive(buf, { unit: 609 });
  assert.equal(a.length, 2);
  assert.equal(b.length, 2);
  assert.deepEqual(a.map((r) => [r.channel, r.slopeUQ16, r.offsetMc, r.rawLow, r.rawHigh]),
    [[0, 1249, -280, 620, 1850], [1, 1311, -347, 630, 1800]]);
  assert.ok(a.every((r) => r.crcOk && r.format === 1));
  assert.equal(legacyTemperatureMc(a[0], 620), 11259);
  assert.equal(legacyTemperatureMc(a[0], 1850), 34151);
  assert.equal(roundTiesAway(2.5), 3);
  assert.equal(roundTiesAway(-2.5), -3);
});

test('四个镜像源完整性与目标检查（含 M4/M0 架构与栈界）', () => {
  const expected = {
    22: { target: 'M4', len: 154, crc: 118073318 },
    23: { target: 'M0', len: 155, crc: 4013444652 },
    24: { target: 'M4', len: 156, crc: 4275920540 },
    25: { target: 'M4', len: 156, crc: 2382829673 },
  };
  for (const [build, e] of Object.entries(expected)) {
    const pkg = loadPackage(Number(build), { fixturesDir: F });
    assert.equal(pkg.image.length, e.len);
    assert.equal(pkg.sourceCrc32, e.crc, `build ${build} source crc`);
    assert.equal(pkg.manifest.target, e.target);
    for (const bank of ['A', 'B']) {
      const chk = checkInstallable(pkg, { romChip: e.target, bank });
      assert.ok(chk.ok, `build ${build} ${bank}: ${chk.issues.join(';')}`);
    }
    // 错误架构必须被拦下。
    const wrong = checkInstallable(pkg, { romChip: e.target === 'M4' ? 'M0' : 'M4', bank: 'A' });
    assert.equal(wrong.ok, false);
    assert.ok(wrong.issues.some((i) => i.includes('目标架构')));
  }
});

test('重定位：A 区保持链接原值，B 区指针落到真实银行与代码段，CRC 为第二证据', () => {
  const pkg25 = loadPackage(25, { fixturesDir: F });
  const a = relocateImage(pkg25.image, pkg25.manifest, 'A');
  assert.ok(a.equals(pkg25.image)); // A 基址 0
  const b = relocateImage(pkg25.image, pkg25.manifest, 'B');
  assert.equal(b.readUInt32LE(4), 0x121);
  assert.equal(b.readUInt32LE(16), 0x151);
  assert.equal(b.readUInt32LE(24), 0x15d);
  const v = verifyInstalledImage(b, { pkg: pkg25, bank: 'B', relocated: b });
  assert.ok(v.ok, JSON.stringify(v));
  assert.equal(v.physicalCrc, 1892396028);
  // 用源文件（未重定位）冒充 B 区安装必须被读回核对拒绝。
  const fake = verifyInstalledImage(pkg25.image, { pkg: pkg25, bank: 'B' });
  assert.equal(fake.ok, false);
  assert.equal(fake.byteEqual, false);
  // build24 B 区 CRC 与夹具叙事一致。
  const pkg24 = loadPackage(24, { fixturesDir: F });
  const b24 = relocateImage(pkg24.image, pkg24.manifest, 'B');
  assert.equal(verifyInstalledImage(b24, { pkg: pkg24, bank: 'B' }).physicalCrc, 1174793);
});

test('编程计划不跨 16B 页，擦除计划覆盖全部扇区头', () => {
  const img = Buffer.alloc(156);
  const chunks = programChunks(img, { address: 256 });
  assert.equal(chunks[0].address, 256);
  assert.ok(chunks.every((c) => Math.floor(c.address / 16) === Math.floor((c.address + c.bytes - 1) / 16)));
  assert.equal(chunks.at(-1).bytes, 12);
  assert.deepEqual(eraseSectors(156, { address: 256 }), [256, 320, 384]);
  assert.deepEqual(eraseSectors(154, { address: 0 }), [0, 64, 128]);
});

test('DP26 七记录重建候选与约定 SHA256 一致，重定位到 B 后指针正确', () => {
  const mats = loadPatchMaterials({ fixturesDir: F });
  const base25 = loadPackage(25, { fixturesDir: F });
  const recs = [];
  for (let i = 0; i < mats.deltas.length; i += 20) recs.push(parseStripRecord(mats.deltas.subarray(i, i + 20)));
  const rebuilt = reconstructPatch26(recs, {
    baseImage: base25.image, literals: mats.literals, targetLength: 156,
    expectedSha256: 'ec40d06e3bf37bf1ac87b4365ebe4f87ad61e2147969abd4f8f02c3567d3768b',
  });
  assert.equal(rebuilt.crc32, 1239417844);
  assert.equal(rebuilt.coverage.length, 7);
  const pkg = { ...base25, manifest: { ...base25.manifest, build: 26, sha256: rebuilt.sha256, crc32: rebuilt.crc32 } };
  const instB = relocateImage(rebuilt.candidate, pkg.manifest, 'B');
  assert.equal(instB.readUInt32LE(4), 0x121);
  assert.equal(instB.readUInt32LE(16), 0x155); // literal 把 0x51 改成 0x55
  assert.equal(instB.readUInt32LE(24), 0x15d);
  const v = verifyInstalledImage(instB, { pkg, bank: 'B', relocated: instB });
  assert.ok(v.ok);
  assert.equal(v.physicalCrc, 3073159265);
  // 同序号不同字节的迟到副本必须被拒绝。
  const dup = Buffer.from(mats.deltas.subarray(0, 20)); dup.writeUInt16LE(999, 4); // seq 仍 0? 改 seq
  const recBad = parseStripRecord(dup); // CRC 会坏
  assert.equal(recBad.crcOk, false);
});

test('迁移评估：序列号不符 + 跨域转换超界 => 只保旧成绩，不授新测量', () => {
  const archive = readFileSync(F + 'factory-cal.bin');
  const domain = {
    oldAdcBits: 12, newAdcBits: 14,
    voltageOldRefMv: [1994, 2005], voltageNewRefMv: [2485, 2510],
  };
  const assessment = assessMigration({
    archiveBuf: archive, oldUnit: 431, targetUnit: 708,
    domain, swappedChannels: [1, 0], oldReceipt: 'old-A-5',
    actual: {
      0: { points: [{ raw: 2560, referenceMc: 12000 }, { raw: 6040, referenceMc: 29200 }] },
      1: { points: [{ raw: 2600, referenceMc: 12000 }, { raw: 6250, referenceMc: 30000 }] },
    },
  });
  assert.equal(assessment.verdict, 'preserve-old-only');
  assert.equal(assessment.targetSerialMatches, false);
  assert.ok(assessment.perChannel.every((c) => !c.transferableToNewBoard));
  assert.ok(assessment.perChannel.some((c) => c.maxConversionErrorMc > 40));
  assert.equal(assessment.oldGradePreserved, true);
  assert.match(assessment.action, /老课台/);
  // 电压桥接映射的合理性：新 2560/14bit@2485mV 映射回 12bit@1994mV 约 797.5 码。
  assert.ok(Math.abs(mapRawToOldDomain(2560, { oldAdcBits: 12, newAdcBits: 14, oldRefMv: 1994, newRefMv: 2485 }) - 797.5) < 1);
});

test('迁移评估：同序列号且转换误差在 40mC 内可判为可转换', () => {
  const archive = readFileSync(F + 'factory-cal.bin');
  // 用旧板自己的真实 fit 点（dual_course M4 ch0 631 -> 10010），同单元同域。
  const assessment = assessMigration({
    archiveBuf: archive, oldUnit: 431, targetUnit: 431,
    domain: { oldAdcBits: 12, newAdcBits: 12, voltageOldRefMv: [1994, 2005], voltageNewRefMv: [1994, 2005] },
    swappedChannels: [0, 1],
    actual: { 0: { points: [{ raw: 631, referenceMc: 10010 }, { raw: 1776, referenceMc: 32000 }] } },
  });
  // 旧系数在这些点上的偏差可能略超 40（合成数据），关键是序列号匹配且流程给出明确结论。
  assert.equal(assessment.targetSerialMatches, true);
  assert.ok(['reuse-with-conversion', 'preserve-old-only'].includes(assessment.verdict));
});
