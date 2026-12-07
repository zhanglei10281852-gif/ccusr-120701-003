import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Lab } from '../workbench/lab.mjs';
import { Ledger, classifyQualification, QUALIFICATION } from '../workbench/ledger.mjs';
import { runMigration708 } from '../workbench/scenarios.mjs';
import { blankEepromState } from '../workbench/seed.mjs';
import { decodeMarker, decodeCalSlot } from '../workbench/codec.mjs';
import { freshRoot, fixturePath, runScript, trackLab } from '../workbench/support.mjs';

test('M4-708 迁移：真实设备联调完成 build24/format3 接替并保全 431 旧档', async (t) => {
  const root = freshRoot('hero708-');
  const factoryCal = readFileSync(fixturePath('factory-cal.bin'));
  const eepSeed = blankEepromState('708', { legacyArchive: factoryCal, legacyUnit: 431 });
  const lab = await Lab.create(root, { unit: '708', chip: 'M4', seed: { eep: eepSeed } });
  trackLab(t, lab);

  const { result, ledger } = await runMigration708(lab, { root });

  // 1) 办理结论：成功接替到 B/24，双端看门狗通过。
  assert.equal(result.ok, true, JSON.stringify(result.reason ?? result.dual?.gate?.reasons));
  assert.equal(result.bank, 'B');
  assert.equal(result.generation, 9);
  assert.equal(result.sequence, 1);
  assert.equal(result.dual.gate.ok, true);
  assert.deepEqual(result.dual.gate.distinctSides.sort(), ['legacy-reader', 'reference-seat']);
  assert.equal(result.accepted.active, 'B');
  assert.equal(result.accepted.banks.B.build, 24);
  assert.equal(result.accepted.banks.B.format, 3);

  // 2) 从真实落盘介质独立复核（不看流程内存结论）。
  const boot = JSON.parse(readFileSync(lab.paths.boot, 'utf8'));
  assert.equal(boot.active, 'B');
  assert.equal(boot.banks.B.build, 24);
  assert.ok(boot.health.some((h) => h.boot === boot.boot && h.bank === 'B' && h.state === 'alive'));

  const eep = JSON.parse(readFileSync(lab.paths.eep, 'utf8'));
  const markerB = decodeMarker(Buffer.from(eep.bytes.slice(144, 160)));
  assert.deepEqual(
    { bank: markerB.bank, build: markerB.build, seq: markerB.sequence, status: markerB.status, crcOk: markerB.crcOk, imageCrc: markerB.imageCrc },
    { bank: 'B', build: 24, seq: 1, status: 63, crcOk: true, imageCrc: 1174793 },
  );
  const slotB = decodeCalSlot(Buffer.from(eep.bytes.slice(80, 128)));
  assert.deepEqual(slotB.map((r) => [r.channel, r.unit, r.mount, r.format, r.lowAdc, r.highAdc, r.lowTempMc, r.highTempMc, r.generation, r.crcOk]), [
    [0, 708, 205, 3, 2560, 6040, 12000, 29200, 9, true],
    [1, 708, 205, 3, 2600, 6250, 12000, 30000, 9, true],
  ]);
  // 旧格式不可变槽 [0,32) 的 431 原字节未被新流程覆盖。
  assert.ok(Buffer.from(eep.bytes.slice(0, 32)).equals(factoryCal.subarray(0, 32)));

  const courseRef = JSON.parse(readFileSync(lab.paths.courseRef, 'utf8'));
  const courseLeg = JSON.parse(readFileSync(lab.paths.courseLeg, 'utf8'));
  assert.equal(courseRef.confirmed.length, 1);
  assert.equal(courseLeg.confirmed.length, 1);
  for (const c of [courseRef.confirmed[0], courseLeg.confirmed[0]]) {
    assert.equal(c.challenge, 'round708');
    assert.equal(c.boardToken, 'M4-708/new-24');
    assert.equal(c.unit, 708);
    assert.ok(c.at >= 1740 && c.at <= 1800);
  }
  const probe = JSON.parse(readFileSync(lab.paths.probe, 'utf8'));
  const wd = probe.history.filter((h) => h.watchdog).at(-1).watchdog;
  assert.equal(wd.challenge, 'round708');
  assert.deepEqual(wd.kicks.map((k) => k.actualSide).sort(), ['legacy-reader', 'reference-seat']);

  // 3) 台账与分类器给出 ACCEPTED，且可重建资格链。
  const lg = new Ledger(root);
  assert.ok(lg.byKind('version-accepted').length === 1);
  assert.ok(lg.byKind('legacy-course-preserved').some((e) => e.oldUnit === 431 && e.receipt === 'old-A-5'));
  const classification = classifyQualification({
    bootrom: boot,
    eepromMarkers: [{ decoded: markerB }],
    calSlots: { 80: { ok: true } },
    probeHistory: probe.history,
    courseStates: { 'reference-seat': courseRef, 'legacy-reader': courseLeg, _currentBoots: { 'reference-seat': courseRef.boot, 'legacy-reader': courseLeg.boot } },
    ledger: lg,
  });
  assert.equal(classification.state, QUALIFICATION.ACCEPTED);

  // 4) 两版可消费记录：新格式两份 + 旧工厂 431 原档经独立读取器产出。
  assert.equal(result.consumables.new.records.length, 2);
  assert.equal(result.consumables.new.certificate, 'cal-Y99');
  assert.equal(result.consumables.legacy.unit, 431);
  assert.equal(result.consumables.legacy.receipt, 'old-A-5');
  const reader = await runScript('factory-reader.mjs', [fixturePath('factory-cal.bin'), '431']);
  assert.equal(reader.code, 0, reader.stderr);
  const oldRecords = JSON.parse(reader.stdout);
  assert.equal(oldRecords.length, 2);
  assert.equal(oldRecords[0].unit, 431);
});
