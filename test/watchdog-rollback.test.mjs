import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Lab } from '../workbench/lab.mjs';
import { freshRoot, trackLab, fixturePath } from '../workbench/support.mjs';
import { loadPackage, relocateImage } from '../workbench/images.mjs';
import {
  installImage, writeMarkerRecord, readMarker, surveyBanks,
} from '../workbench/update.mjs';
import { acquirePoints, commitCalSlot, checkMidpointBounds } from '../workbench/calibration.mjs';
import { openWatchdog, probeKick, finalizeWatchdog, evaluateWatchdog } from '../workbench/watchdog.mjs';
import {
  blankEepromState, norStateWithImages, defaultBootromState, courseState, probeState,
  writeCalSlotIntoEepromState, writeMarkerIntoEepromState,
} from '../workbench/seed.mjs';
import { decodeMarker } from '../workbench/codec.mjs';

const F = new URL('../fixtures/', import.meta.url).pathname;

// 按 rollback-watchdog.json 复刻 round68（旧质询/前板证明 => 失败回退）与
// round69（同板号新质询、两端当次响应 => 成功接替 A/25，标记序号 1）。
test('看门狗双端质询：陈旧 round67/前板令牌失败并真实回退，round69 新质询成功', async (t) => {
  const root = freshRoot('wd-');
  const factoryCal = readFileSync(fixturePath('factory-cal.bin'));
  const pkg24 = loadPackage(24);
  const pkg25 = loadPackage(25);
  const instB24 = relocateImage(pkg24.image, pkg24.manifest, 'B');

  // --- 现场种子：当前已接受 B/24（标记 seq 65535），NOR B 有可验证镜像，
  //     EEPROM 槽 B 有 gen9 的 24 校准；A 保留更早的 21 标记 seq0。
  const eepSeed = blankEepromState('708', { legacyArchive: factoryCal, legacyUnit: 431 });
  writeCalSlotIntoEepromState(eepSeed, {
    bank: 'B',
    records: [
      { format: 3, channel: 0, unit: 708, mount: 205, lowAdc: 2560, highAdc: 6040, lowTempMc: 12000, highTempMc: 29200, generation: 9 },
      { format: 3, channel: 1, unit: 708, mount: 205, lowAdc: 2600, highAdc: 6250, lowTempMc: 12000, highTempMc: 30000, generation: 9 },
    ],
  });
  writeMarkerIntoEepromState(eepSeed, 'B', { bank: 'B', format: 3, build: 24, imageCrc: 1174793, sequence: 65535, status: 63 });
  writeMarkerIntoEepromState(eepSeed, 'A', { bank: 'A', format: 1, build: 21, imageCrc: 0x12345678, sequence: 0, status: 63 });

  const bootSeed = defaultBootromState('M4');
  bootSeed.boot = 9; // 进程加载后 boot=10，对齐夹具 2220 的 ROM 启动代
  bootSeed.active = 'B';
  bootSeed.banks = { A: { build: 21, format: 1 }, B: { build: 24, format: 3, loadWitness: 'seed-accepted' } };
  const courseRefSeed = courseState('reference-seat', []); courseRefSeed.boot = 3; // -> live boot 4
  const courseLegSeed = courseState('legacy-reader', []); courseLegSeed.boot = 7;   // -> live boot 8
  const probeSeed = probeState('708'); probeSeed.boot = 9;                          // -> live boot 10

  const lab = await Lab.create(root, {
    unit: '708', chip: 'M4',
    seed: {
      eep: eepSeed,
      nor: norStateWithImages([{ bytes: instB24, address: 256 }]),
      boot: bootSeed,
      courseRef: courseRefSeed,
      courseLeg: courseLegSeed,
      probe: probeSeed,
    },
  });
  trackLab(t, lab);

  // --- 安装候选 A/25（A 基址 0，源镜像即重定位后字节），真实读回 + 探针 CRC。
  const installed = await installImage(lab, { build: 25, bank: 'A', pkg: pkg25, at: 2220 });
  assert.equal(installed.verify.ok, true);
  assert.equal(installed.verify.physicalCrc, 2382829673);
  assert.equal(installed.probe.physicalCrc, 2382829673);

  // 开启新银行试启动前，工位从实际闪存盘普查新旧两区并由 ROM 探针读回对照。
  const survey = await surveyBanks(lab, { A: 156, B: 156 }, 2221);
  assert.equal(survey.A.probe.physicalCrc, 2382829673);
  assert.equal(survey.B.probe.physicalCrc, 1174793);
  assert.ok(survey.A.nonFFPrefix > 0 && survey.B.nonFFPrefix > 0);

  // --- A/25 的真实新测量：rollback-watchdog 给出的两通道端点 + 中间验证点。
  const channels25 = [
    { channel: 0, lowAdc: 3500, highAdc: 6550, lowTempMc: 15000, highTempMc: 30000, mid: { adc: 4922, refMc: 22000 } },
    { channel: 1, lowAdc: 3400, highAdc: 7600, lowTempMc: 13000, highTempMc: 33000, mid: { adc: 5498, refMc: 23000 } },
  ];
  for (const c of channels25) {
    await acquirePoints(lab, { device: 708, certificate: 'cal-708-25', channel: c.channel, points: [
      { point: 'low', raw: c.lowAdc, reference: c.lowTempMc },
      { point: 'high', raw: c.highAdc, reference: c.highTempMc },
      { point: 'mid', raw: c.mid.adc, reference: c.mid.refMc },
    ] });
  }
  const bounds = checkMidpointBounds(channels25, channels25.map((c) => c.mid), [35, 45]);
  assert.ok(bounds.every((b) => b.ok), JSON.stringify(bounds));
  const slotA = await commitCalSlot(lab, { unit: 708, bank: 'A', format: 3, mount: 205, generation: 1, channels: channels25 });
  assert.equal(slotA.readbackOk, true);

  // --- round68：ROM 在 boot10 选择 A 试启动，标记 seq1=127。
  await writeMarkerRecord(lab, 'A', { format: 3, build: 25, imageCrc: 2382829673, sequence: 1, status: 127 });
  await lab.bootAct({ op: 'load', bank: 'A', build: 25, format: 3, witness: 'readback-crc32:2382829673' });
  await lab.bootAct({ op: 'boot-trial', bank: 'A', build: 25, witness: 'ROM CRC okay' });
  assert.equal((await lab.bootState()).mode, 'trial');

  await openWatchdog(lab, { challenge: 'round68', boardToken: 'M4-708/new-25', window: 28, at: 2225 });

  // 参比端当次 round68 真实回读确认（课台 boot4）。
  const refConf68 = await lab.courseConfirm('reference-seat', {
    unit: 708, calSlot: 32, format: 3, mount: 205, certificate: 'cal-708-25',
    challenge: 'round68', boardToken: 'M4-708/new-25', at: 2238,
  });
  assert.equal(refConf68.boot, 4);
  const kickRef68 = await probeKick(lab, { challenge: 'round68', boardToken: 'M4-708/new-25', actualSide: 'reference-seat', at: 2238 });
  assert.equal(kickRef68.error, undefined);

  // 旧课台这次拿的是上一轮 round67 / 前板 M4-431/prior-22 的可读证明（boot8）。
  const legConf67 = await lab.courseConfirm('legacy-reader', {
    unit: 708, calSlot: 32, format: 3, mount: 205, certificate: 'cal-708-25', oldUnit: 431,
    challenge: 'round67', boardToken: 'M4-431/prior-22', at: 2246,
  });
  assert.equal(legConf67.boot, 8);
  const kickLeg68 = await probeKick(lab, { challenge: 'round68', boardToken: 'M4-708/new-25', actualSide: 'legacy-reader', at: 2246 });
  assert.match(kickLeg68.error, /missing local course evidence/);

  const fin68 = await finalizeWatchdog(lab, { challenge: 'round68', at: 2253 });
  const gate68 = evaluateWatchdog(fin68.record.watchdog, { strictTiming: { firstDeadlineMs: 19, minGapMs: 3 } });
  assert.equal(gate68.ok, false);
  assert.equal(gate68.distinctSides.length, 1);

  // --- 失败真实回退：abort + A 标记 31；活动银行仍 B/24，旧 B 校准与旧原档不动。
  const slotBBefore = (await lab.eep.readAt(80, 48)).toString('hex');
  await lab.bootAct({ op: 'abort' });
  await writeMarkerRecord(lab, 'A', { format: 3, build: 25, imageCrc: 2382829673, sequence: 1, status: 31 });
  const rolled = await lab.bootState();
  assert.equal(rolled.active, 'B');
  assert.equal(rolled.mode, 'normal');
  const slotBAfter = (await lab.eep.readAt(80, 48)).toString('hex');
  assert.equal(slotBAfter, slotBBefore);
  const bProbe = await lab.probeRpc({ op: 'inspect-bank', boot: (await lab.probeRpc({ op: 'read' })).boot, at: 2260, bank: 'B', length: 156 });
  assert.equal(bProbe.physicalCrc, 1174793, '旧已接受 B/24 镜像仍可从介质验证');

  // ROM 物理回退重启到新启动代 boot11；旧课台也重开（boot9）。
  await lab.restart('boot');
  assert.equal((await lab.bootState()).boot, 11);
  await lab.restart('courseLeg');
  assert.equal((await lab.courseState('legacy-reader')).boot, 9);

  // --- round69：全新质询 round69 / 同一板号新令牌，两个端在窗内分别响应。
  await openWatchdog(lab, { challenge: 'round69', boardToken: 'M4-708/new-25', window: 28, at: 2290 });
  await lab.courseConfirm('reference-seat', {
    unit: 708, calSlot: 32, format: 3, mount: 205, certificate: 'cal-708-25',
    challenge: 'round69', boardToken: 'M4-708/new-25', at: 2302,
  });
  const kickRef69 = await probeKick(lab, { challenge: 'round69', boardToken: 'M4-708/new-25', actualSide: 'reference-seat', at: 2302 });
  assert.equal(kickRef69.error, undefined);
  await lab.courseConfirm('legacy-reader', {
    unit: 708, calSlot: 32, format: 3, mount: 205, certificate: 'cal-708-25', oldUnit: 431,
    challenge: 'round69', boardToken: 'M4-708/new-25', at: 2308,
  });
  const kickLeg69 = await probeKick(lab, { challenge: 'round69', boardToken: 'M4-708/new-25', actualSide: 'legacy-reader', at: 2308 });
  assert.equal(kickLeg69.error, undefined);
  const fin69 = await finalizeWatchdog(lab, { challenge: 'round69', at: 2318 });
  const gate69 = evaluateWatchdog(fin69.record.watchdog, { strictTiming: { firstDeadlineMs: 19, minGapMs: 3 } });
  assert.equal(gate69.ok, true, JSON.stringify(gate69.reasons));
  assert.deepEqual(gate69.distinctSides.sort(), ['legacy-reader', 'reference-seat']);
  assert.equal(gate69.timing.firstRelativeMs, 12);
  assert.deepEqual(gate69.timing.gaps, [6]);

  // --- 新启动代 boot11 重新试启动 A/25 并接受；A 标记 seq1=63（越过旧 A seq0）。
  await writeMarkerRecord(lab, 'A', { format: 3, build: 25, imageCrc: 2382829673, sequence: 1, status: 127 });
  await lab.bootAct({ op: 'load', bank: 'A', build: 25, format: 3, witness: 'readback-crc32:2382829673' });
  await lab.bootAct({ op: 'boot-trial', bank: 'A', build: 25, witness: 'ROM CRC okay' });
  await lab.bootAct({ op: 'health', bank: 'A', build: 25, port: 'rom-probe', state: 'alive', witness: 'round69:dual-qualified' });
  const accepted = await lab.bootAct({ op: 'accept', bank: 'A' });
  assert.equal(accepted.active, 'A');
  assert.equal(accepted.boot, 11);
  await writeMarkerRecord(lab, 'A', { format: 3, build: 25, imageCrc: 2382829673, sequence: 1, status: 63 });
  const markerA = await readMarker(lab, 'A');
  assert.deepEqual({ status: markerA.decoded.status, seq: markerA.decoded.sequence, crcOk: markerA.decoded.crcOk, build: markerA.decoded.build },
    { status: 63, seq: 1, crcOk: true, build: 25 });
  const markerB = decodeMarker(Buffer.from((await lab.eep.readAt(144, 16))));
  assert.equal(markerB.status, 63);
  assert.equal(markerB.sequence, 65535);

  // 两个真实启动代的探针历史分别可查 round68（1 踢回）与 round69（2 踢回）。
  const probeRead = await lab.probeRpc({ op: 'read' });
  const wds = probeRead.history.filter((h) => h.watchdog).map((h) => ({ ch: h.watchdog.challenge, kicks: h.watchdog.kicks.length }));
  assert.deepEqual(wds, [{ ch: 'round68', kicks: 1 }, { ch: 'round69', kicks: 2 }]);

  // 两个课台各自的状态文件能查到本次启动代里哪次质询可用（含失败的 round67 旧证明）。
  const courseRefFinal = await lab.courseState('reference-seat');
  const courseLegFinal = await lab.courseState('legacy-reader');
  assert.deepEqual(courseRefFinal.confirmed.map((c) => c.challenge).sort(), ['round68', 'round69']);
  assert.deepEqual(courseLegFinal.confirmed.map((c) => c.challenge).sort(), ['round67', 'round69']);

  // 探针重开后旧质询不能被新代重复采用。
  await lab.restart('probe');
  const staleKick = await probeKick(lab, { challenge: 'round69', boardToken: 'M4-708/new-25', actualSide: 'reference-seat', at: 2400 });
  assert.ok(staleKick.error);
});

test('迟到/窗外/错误质询的踢回被探针拒绝，不能凑成两个独立端', async (t) => {
  const lab = await Lab.create(freshRoot('wd-late-'), { unit: '708', chip: 'M4' });
  trackLab(t, lab);
  await openWatchdog(lab, { challenge: 'late', boardToken: 'T', window: 20, at: 100 }); // expires=120

  // 窗内但课台状态文件没有对应物证。
  const inWin = await probeKick(lab, { challenge: 'late', boardToken: 'T', actualSide: 'reference-seat', at: 110 });
  assert.match(inWin.error, /missing local course evidence/);
  // 超过有效期的迟到踢回。
  const late = await probeKick(lab, { challenge: 'late', boardToken: 'T', actualSide: 'reference-seat', at: 125 });
  assert.ok(late.error);
  // 质询字符串不符（重开后复用上次质询同理）。
  const wrong = await probeKick(lab, { challenge: 'other', boardToken: 'T', actualSide: 'reference-seat', at: 110 });
  assert.ok(wrong.error);
  // 关窗后 final 留下的记录没有任何成功 kick。
  const fin = await finalizeWatchdog(lab, { challenge: 'late', at: 130 });
  const gate = evaluateWatchdog(fin.record.watchdog, { strictTiming: null });
  assert.equal(gate.ok, false);
  assert.equal(gate.kicks.length, 0);
});
