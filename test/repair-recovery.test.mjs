import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { Lab } from '../workbench/lab.mjs';
import { Ledger } from '../workbench/ledger.mjs';
import { freshRoot, trackLab, fixturePath, runScript } from '../workbench/support.mjs';
import { loadPackage, relocateImage } from '../workbench/images.mjs';
import {
  readCalSlot, acquirePoints, commitCalSlot,
} from '../workbench/calibration.mjs';
import {
  startTrial, acceptTrial, readMarker,
} from '../workbench/update.mjs';
import { runDualEndTrial } from '../workbench/watchdog.mjs';
import { classifyQualification, QUALIFICATION } from '../workbench/ledger.mjs';
import { commissionBoard } from '../workbench/commission.mjs';
import { Timeline } from '../workbench/clock.mjs';
import {
  blankEepromState, norStateWithImages, defaultBootromState,
  writeCalSlotIntoEepromState, writeMarkerIntoEepromState, measurementLogRows,
} from '../workbench/seed.mjs';

const F = new URL('../fixtures/', import.meta.url).pathname;
const factoryCal = readFileSync(fixturePath('factory-cal.bin'));

test('返修：A 校准页损坏但标记仍在；以可验证 B 镜像+当代参比重新认证恢复，旧课台读原档', async (t) => {
  const root = freshRoot('repair-');
  const pkg24 = loadPackage(24);
  const pkg25 = loadPackage(25);

  // EEPROM 现场：旧 431 格式1 原档副本 + A/25 槽（随后在 page40 制造 6 字节可读前缀的损坏）
  // + B/24 槽（gen9 旧 epoch）+ 两个银行标记。
  const eepSeed = blankEepromState('708', { legacyArchive: factoryCal, legacyUnit: 431 });
  writeCalSlotIntoEepromState(eepSeed, {
    bank: 'A',
    records: [
      { format: 3, channel: 0, unit: 708, mount: 205, lowAdc: 3500, highAdc: 6550, lowTempMc: 15000, highTempMc: 30000, generation: 1 },
      { format: 3, channel: 1, unit: 708, mount: 205, lowAdc: 3400, highAdc: 7600, lowTempMc: 13000, highTempMc: 33000, generation: 1 },
    ],
  });
  // page_start=40，physical_readable_prefix=6：破坏 46..47（ch0 高温 i32 的低两字节）。
  eepSeed.bytes[46] = 0x00;
  eepSeed.bytes[47] = 0x00;
  writeCalSlotIntoEepromState(eepSeed, {
    bank: 'B',
    records: [
      { format: 3, channel: 0, unit: 708, mount: 205, lowAdc: 2560, highAdc: 6040, lowTempMc: 12000, highTempMc: 29200, generation: 9 },
      { format: 3, channel: 1, unit: 708, mount: 205, lowAdc: 2600, highAdc: 6250, lowTempMc: 12000, highTempMc: 30000, generation: 9 },
    ],
  });
  writeMarkerIntoEepromState(eepSeed, 'A', { bank: 'A', format: 3, build: 25, imageCrc: 2382829673, sequence: 1, status: 63 });
  writeMarkerIntoEepromState(eepSeed, 'B', { bank: 'B', format: 3, build: 24, imageCrc: 1174793, sequence: 65535, status: 63 });

  const norSeed = norStateWithImages([
    { bytes: pkg25.image, address: 0 },                                   // A/25（A 基址 0，源字节即安装字节）
    { bytes: relocateImage(pkg24.image, pkg24.manifest, 'B'), address: 256 }, // B/24 重定位
  ]);
  const bootSeed = defaultBootromState('M4');
  bootSeed.active = 'A';
  bootSeed.banks = { A: { build: 25, format: 3 }, B: { build: 24, format: 3 } };

  // 参比日志带到 gen9（迁移场），启动后再重启一次 => 当前 epoch 11。
  const refLogSeed = measurementLogRows({
    generation: 9, device: 708, certificate: 'cal-Y99',
    channels: [
      { channel: 0, lowAdc: 2560, highAdc: 6040, lowTempMc: 12000, highTempMc: 29200 },
      { channel: 1, lowAdc: 2600, highAdc: 6250, lowTempMc: 12000, highTempMc: 30000 },
    ],
  });

  const lab = await Lab.create(root, {
    unit: '708', chip: 'M4',
    seed: { eep: eepSeed, nor: norSeed, boot: bootSeed, refLog: refLogSeed },
  });
  trackLab(t, lab);
  const ledger = new Ledger(root);

  // 1) 从真实 EEPROM 读回发现 A 槽损坏（ch0 CRC 坏、ch1 仍好），页前缀事实吻合。
  const slotA = await readCalSlot(lab, 'A');
  assert.equal(slotA.ok, false);
  assert.equal(slotA.decoded[0].crcOk, false);
  assert.equal(slotA.decoded[1].crcOk, true);
  const page40 = await lab.eep.readAt(40, 8);
  assert.deepEqual([...page40.subarray(6)], [0, 0]);

  // 标记 A 仍是合法 63/seq1，但不能单独证明当前合格。
  const markerA0 = await readMarker(lab, 'A');
  assert.equal(markerA0.decoded.status, 63);
  assert.equal(markerA0.decoded.crcOk, true);
  const boot0 = await lab.bootState();
  const cls0 = classifyQualification({
    bootrom: boot0, eepromMarkers: [markerA0], calSlots: { 32: { ok: false }, 80: { ok: true } },
    probeHistory: [], courseStates: {}, ledger,
  });
  assert.equal(cls0.state, QUALIFICATION.IMAGE_STAGED);

  // 2) 探针直接读介质：A/25 物理镜像可验证但绑定校准损坏；B/24 镜像与槽 B 可验证。
  const probeBoot = (await lab.probeRpc({ op: 'read' })).boot;
  const inspectA = await lab.probeRpc({ op: 'inspect-bank', boot: probeBoot, at: 2720, bank: 'A', length: 156 });
  const inspectB = await lab.probeRpc({ op: 'inspect-bank', boot: probeBoot, at: 2722, bank: 'B', length: 156 });
  assert.equal(inspectA.physicalCrc, 2382829673);
  assert.equal(inspectB.physicalCrc, 1174793);
  const slotB0 = await readCalSlot(lab, 'B');
  assert.equal(slotB0.ok, true);
  assert.equal(slotB0.decoded[0].generation, 9);

  // 3) 参比盒重启到 epoch 11，并在当前装台 mount205 重新实测两个通道。
  await lab.restart('ref');
  assert.equal(await lab.refGeneration(), 11);
  const fresh = [
    { channel: 0, lowAdc: 2560, highAdc: 6040, lowTempMc: 12000, highTempMc: 29200 },
    { channel: 1, lowAdc: 2600, highAdc: 6250, lowTempMc: 12000, highTempMc: 30000 },
  ];
  for (const c of fresh) {
    await acquirePoints(lab, { device: 708, certificate: 'cal-R11', channel: c.channel, points: [
      { point: 'low', raw: c.lowAdc, reference: c.lowTempMc },
      { point: 'high', raw: c.highAdc, reference: c.highTempMc },
    ] });
  }
  const slotB = await commitCalSlot(lab, { unit: 708, bank: 'B', format: 3, mount: 205, generation: 11, channels: fresh });
  assert.equal(slotB.readbackOk, true);
  assert.equal((await readCalSlot(lab, 'B')).decoded[0].generation, 11);
  ledger.record('repair-recalibrated', { at: 2730, epoch: 11, bank: 'B', certificate: 'cal-R11' });

  // 4) 旧课台从另一个介质（工厂原格式文件）独立读出 431 原档。
  const reader = await runScript('factory-reader.mjs', [fixturePath('factory-cal.bin'), '431']);
  assert.equal(reader.code, 0, reader.stderr);
  assert.equal(JSON.parse(reader.stdout).length, 2);

  // 5) 两个课台用各自实际可取得的响应开启恢复试用（同一新质询）。
  const dual = await runDualEndTrial(lab, {
    challenge: 'roundR', boardToken: 'M4-708/recover-24', window: 40, openAt: 2740, finalAt: 2780, strictTiming: null,
    ends: [
      { side: 'reference-seat', at: 2770, course: { unit: 708, calSlot: 80, format: 3, mount: 205, certificate: 'cal-R11' } },
      { side: 'legacy-reader', at: 2750, course: { unit: 708, calSlot: 80, format: 3, mount: 205, certificate: 'cal-R11', oldUnit: 431 } },
    ],
  });
  assert.equal(dual.gate.ok, true, JSON.stringify(dual.gate.reasons));
  ledger.record('repair-dual-qualified', { at: 2780, challenge: 'roundR' });

  // 6) 以可验证的 B/24 + 当代校准恢复工作：试启动、alive、accept；B 标记序号回卷为 0/63。
  const trial = await startTrial(lab, { bank: 'B', build: 24, format: 3, imageCrc: 1174793 });
  assert.equal(trial.sequence, 0);
  await lab.bootAct({ op: 'health', bank: 'B', build: 24, port: 'rom-probe', state: 'alive', witness: 'roundR-recovered' });
  const accepted = await acceptTrial(lab, { bank: 'B', build: 24, format: 3, imageCrc: 1174793, sequence: 0 });
  assert.equal(accepted.bootState.active, 'B');
  const markerB1 = await readMarker(lab, 'B');
  assert.equal(markerB1.decoded.status, 63);
  assert.equal(markerB1.decoded.sequence, 0);
  ledger.record('repair-recovered', { at: 2758, bank: 'B', build: 24, sequence: 0, certForAStillHistorical: 25 });

  // 7) 损坏的 A 槽仍不可用；A 的 25/63 标记只作历史证据保留。
  assert.equal((await readCalSlot(lab, 'A')).ok, false);
  const markerA1 = await readMarker(lab, 'A');
  assert.equal(markerA1.decoded.build, 25);
  assert.equal(markerA1.decoded.status, 63);

  const courseRef = await lab.courseState('reference-seat');
  const courseLeg = await lab.courseState('legacy-reader');
  assert.ok(courseRef.confirmed.some((c) => c.challenge === 'roundR' && c.boardToken === 'M4-708/recover-24'));
  assert.ok(courseLeg.confirmed.some((c) => c.challenge === 'roundR' && c.boardToken === 'M4-708/recover-24'));
});

test('未登记新板 M4-711/M4-712：无种子重复办理，各自新通道温点，旧 431/609 记录不被重建', async (t) => {
  const oldSha = createHash('sha256').update(factoryCal).digest('hex');
  const boards = [
    { unit: '711', mount: 211, cert: 'cal-711', token: 'M4-711/new-24', challenge: 'round711', start: 2820,
      channels: [
        { channel: 0, lowAdc: 3100, highAdc: 5900, lowTempMc: 11000, highTempMc: 28000 },
        { channel: 1, lowAdc: 2950, highAdc: 6100, lowTempMc: 11500, highTempMc: 29500 },
      ] },
    { unit: '712', mount: 212, cert: 'cal-712', token: 'M4-712/new-24', challenge: 'round712', start: 2900,
      channels: [
        { channel: 0, lowAdc: 3300, highAdc: 6200, lowTempMc: 10500, highTempMc: 29000 },
        { channel: 1, lowAdc: 3050, highAdc: 5800, lowTempMc: 12500, highTempMc: 27500 },
      ] },
  ];
  for (const b of boards) {
    const root = freshRoot(`newboard-${b.unit}-`);
    const lab = await Lab.create(root, { unit: b.unit, chip: 'M4' });
    trackLab(t, lab);
    const tl = new Timeline(b.start);
    const win = await commissionBoard(lab, {
      timeline: tl, build: 24, format: 3, unit: Number(b.unit), mount: b.mount,
      certificate: b.cert, oldUnit: 431, oldReceipt: 'old-A-5',
      challenge: b.challenge, boardToken: b.token,
      window: 40, openAt: b.start + 40, finalAt: b.start + 80, strictTiming: null,
      endAts: { reference: b.start + 60, legacy: b.start + 70 },
      channels: b.channels,
    });
    assert.equal(win.ok, true, `${b.unit}: ${JSON.stringify(win.dual?.gate?.reasons)}`);
    assert.equal(win.accepted.active, 'B');
    const eep = JSON.parse(readFileSync(lab.paths.eep, 'utf8'));
    const slot = await readCalSlot(lab, 'B');
    assert.ok(slot.ok);
    assert.deepEqual(slot.decoded.map((r) => r.unit), [Number(b.unit), Number(b.unit)]);
    assert.equal(slot.decoded[0].mount, b.mount);
    // 全新板的旧格式不可变区保持擦除态：工作流绝不把 431 旧记录写进新板 EEPROM。
    assert.ok([...eep.bytes.slice(0, 32)].every((v) => v === 0xff));
    assert.equal(win.consumables.new.unit, Number(b.unit));
    assert.equal(win.consumables.legacy.unit, 431);
    await lab.shutdown();
  }
  // 原工厂介质与 431/609 旧记录始终未被新板流程改写。
  assert.equal(createHash('sha256').update(readFileSync(fixturePath('factory-cal.bin'))).digest('hex'), oldSha);
  const r431 = await runScript('factory-reader.mjs', [fixturePath('factory-cal.bin'), '431']);
  const r609 = await runScript('factory-reader.mjs', [fixturePath('factory-cal.bin'), '609']);
  assert.equal(r431.code, 0);
  assert.equal(r609.code, 0);
  assert.equal(JSON.parse(r431.stdout).length, 2);
  assert.equal(JSON.parse(r609.stdout).length, 2);
});
