import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Lab } from '../workbench/lab.mjs';
import { Timeline } from '../workbench/clock.mjs';
import { freshRoot, trackLab } from '../workbench/support.mjs';
import { loadPackage } from '../workbench/images.mjs';
import { installImage, resumeImage, startTrial, reportAlive, acceptTrial, readMarker } from '../workbench/update.mjs';
import { acquirePoints, commitCalSlot, readCalSlot } from '../workbench/calibration.mjs';
import { runDualEndTrial } from '../workbench/watchdog.mjs';
import { classifyQualification, QUALIFICATION } from '../workbench/ledger.mjs';

test('掉电在写末页：真实页内容显示半写，可扫描并接续后试启动接受', async (t) => {
  const lab = await Lab.create(freshRoot('pl-nor-'), { unit: '708', chip: 'M4' });
  trackLab(t, lab);
  const pkg24 = loadPackage(24);

  // 末页（镜像偏移 144，NOR 地址 400）只物理写入 7 字节即中断。
  const partial = await installImage(lab, { build: 24, bank: 'B', pkg: pkg24, at: 100, fault: { at: 144, cut: 7 } });
  assert.equal(partial.writeResult.completed, false);
  assert.equal(partial.verify.ok, false);
  assert.equal(partial.probeCrcMatches, false);
  // 真实页内容：前 144 字节与重定位候选一致，末页只有前 7 字节落盘。
  const tail = await lab.nor.read(400, 16);
  const wantTail = partial.image.subarray(144, 160);
  assert.ok(tail.subarray(0, 7).equals(wantTail.subarray(0, 7)));
  assert.ok([...tail.subarray(7)].every((v) => v === 0xff));

  // 半写状态不得进入试启动：工作流的门槛是 verify.ok（这里直接验证接续机制）。
  const resumed = await resumeImage(lab, { install: partial });
  assert.equal(resumed.verify.ok, true);
  assert.equal(resumed.probeCrcMatches, true);
  assert.equal(resumed.verify.physicalCrc, 1174793);
  assert.equal(resumed.resumed.length, 1, '只有末页需要补写');

  // 接续完成后当代试启动 + alive + accept。
  const trial = await startTrial(lab, { bank: 'B', build: 24, format: 3, imageCrc: 1174793, sequence: 1 });
  await reportAlive(lab, { bank: 'B', build: 24 });
  const accepted = await acceptTrial(lab, { bank: 'B', build: 24, format: 3, imageCrc: 1174793, sequence: trial.sequence });
  assert.equal(accepted.bootState.active, 'B');
  const marker = await readMarker(lab, 'B');
  assert.equal(marker.decoded.status, 63);
});

test('掉电在 ROM 已选试启动：旧启动代 alive 不能接受，新代重跑后才接替', async (t) => {
  const lab = await Lab.create(freshRoot('pl-boot-'), { unit: '708', chip: 'M4' });
  trackLab(t, lab);
  const pkg25 = loadPackage(25);
  const installed = await installImage(lab, { build: 25, bank: 'B', pkg: pkg25, at: 200 });
  assert.equal(installed.verify.ok, true);
  assert.equal(installed.verify.physicalCrc, 1892396028);

  // 第一代：试启动并留下 alive 回件。
  const t1 = await startTrial(lab, { bank: 'B', build: 25, format: 3, imageCrc: 1892396028 });
  await reportAlive(lab, { bank: 'B', build: 25, witness: 'gen1' });
  const gen1Boot = (await lab.bootState()).boot;
  assert.equal(gen1Boot, 1);

  // 掉电重启 ROM 进程：独立启动代 +1，mode 回到 normal，旧 trial 选择消失。
  await lab.restart('boot');
  const after = await lab.bootState();
  assert.equal(after.boot, 2);
  assert.equal(after.mode, 'normal');
  assert.equal(after.active, 'A');
  assert.equal(after.banks.B.build, 25); // 已 load 的银行元数据仍在

  // 用新代 boot 去 accept 旧代试启动必须被拒（health 按 boot 代匹配）。
  const rej = await lab.bootSend({ boot: after.boot, op: 'accept', bank: 'B' });
  assert.equal(rej.status, 409);

  // 新代重新试启动（标记序号前进到 2）、新 alive、接受。
  const t2 = await startTrial(lab, { bank: 'B', build: 25, format: 3, imageCrc: 1892396028 });
  assert.equal(t2.sequence, 2);
  await reportAlive(lab, { bank: 'B', build: 25, witness: 'gen2' });
  const accepted = await acceptTrial(lab, { bank: 'B', build: 25, format: 3, imageCrc: 1892396028, sequence: t2.sequence });
  const final = await lab.bootState();
  assert.equal(final.boot, 2);
  assert.equal(final.active, 'B');
  assert.ok(final.health.some((h) => h.boot === 2 && h.state === 'alive'));
  assert.ok(final.health.some((h) => h.boot === 1 && h.state === 'alive'));
  const marker = await readMarker(lab, 'B');
  assert.equal(marker.decoded.sequence, 2);
  assert.equal(marker.decoded.status, 63);
});

test('参比代重启与 EEPROM 半页：旧代读数不可提交，半槽不可确认，新代实测后双端通过', async (t) => {
  const lab = await Lab.create(freshRoot('pl-cal-'), { unit: '708', chip: 'M4' });
  trackLab(t, lab);

  // 先把独立校准盒开到 generation 6，留下一组旧安装位（mount 144）的迟到读数。
  for (let i = 0; i < 5; i++) await lab.restart('ref');
  assert.equal(await lab.refGeneration(), 6);
  const staleRead = await lab.refRpc({ kind: 'read', generation: 6, device: '708', channel: 1, certificate: 'cal-old-g6', point: 'low', raw: 2600, reference: 12000 });
  assert.equal(staleRead.kind, 'read');

  // 校准盒重启到 generation 9（对应迁移场 current_reference_after_reboot）。
  for (let i = 0; i < 3; i++) await lab.restart('ref');
  assert.equal(await lab.refGeneration(), 9);
  const staleCommit = await lab.refRpc({ kind: 'commit', generation: 6, device: '708', channel: 1, certificate: 'cal-old-g6', point: 'low', raw: 2600, reference: 12000, corrected: 12000 });
  assert.ok(staleCommit.error, '旧代提交必须被校准盒拒绝');

  // EEPROM 槽 B 首页只物理写 5 字节（cut_after=5）=> 头部不完整，读回 CRC 失败。
  const partialWrite = await lab.eep.writeBytes(80, Buffer.alloc(8, 0x11), { faultAt: 84, faultPhysicalN: 5 });
  assert.equal(partialWrite.completed, false);
  const partialSlot = await readCalSlot(lab, 'B');
  assert.equal(partialSlot.ok, false);
  await assert.rejects(lab.courseConfirm('reference-seat', {
    unit: 708, calSlot: 80, format: 3, mount: 205, certificate: 'cal-Y99',
    challenge: 'should-fail', boardToken: 'M4-708/g9', at: 1700,
  }), /409/);

  // 新代对两个通道重新做真实 low/high 测量并提交。
  const channels = [
    { channel: 0, lowAdc: 2560, highAdc: 6040, lowTempMc: 12000, highTempMc: 29200 },
    { channel: 1, lowAdc: 2600, highAdc: 6250, lowTempMc: 12000, highTempMc: 30000 },
  ];
  for (const c of channels) {
    await acquirePoints(lab, { device: 708, certificate: 'cal-Y99', channel: c.channel, generation: 9, points: [
      { point: 'low', raw: c.lowAdc, reference: c.lowTempMc },
      { point: 'high', raw: c.highAdc, reference: c.highTempMc },
    ] });
  }
  const slot = await commitCalSlot(lab, { unit: 708, bank: 'B', format: 3, mount: 205, generation: 9, channels });
  assert.equal(slot.readbackOk, true);
  assert.equal((await readCalSlot(lab, 'B')).ok, true);

  // 两个课台在新质询窗内各自真实回读并由探针收集。
  const tl = new Timeline(1700);
  const dual = await runDualEndTrial(lab, {
    challenge: 'round-forensics', boardToken: 'M4-708/g9', window: 40, openAt: 1720, finalAt: 1760, strictTiming: null,
    ends: [
      { side: 'reference-seat', at: 1730, course: { unit: 708, calSlot: 80, format: 3, mount: 205, certificate: 'cal-Y99' } },
      { side: 'legacy-reader', at: 1750, course: { unit: 708, calSlot: 80, format: 3, mount: 205, certificate: 'cal-Y99', oldUnit: 431 } },
    ],
  });
  assert.equal(dual.gate.ok, true, JSON.stringify(dual.gate.reasons));

  // 分类器在“校准完整但无当代 bootrom 试启动”时给出 IMAGE_STAGED/资格可读区分。
  const boot = await lab.bootState();
  const markers = await (async () => { const m = {}; for (const b of ['A', 'B']) m[b] = await readMarker(lab, b); return m; })();
  const classification = classifyQualification({
    bootrom: boot,
    eepromMarkers: [markers.B],
    calSlots: { 80: { ok: true } },
    probeHistory: (await lab.probeRpc({ op: 'read' })).history,
    courseStates: { 'reference-seat': await lab.courseState('reference-seat'), 'legacy-reader': await lab.courseState('legacy-reader') },
    ledger: null,
  });
  assert.ok([QUALIFICATION.IMAGE_STAGED, QUALIFICATION.AWAIT_DUAL].includes(classification.state));
});
