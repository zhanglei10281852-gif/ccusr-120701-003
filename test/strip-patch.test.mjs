import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Lab } from '../workbench/lab.mjs';
import { freshRoot, trackLab, fixturePath } from '../workbench/support.mjs';
import {
  ingestDeltas, StripSession, rebuildFromSession,
  installPatch26,
} from '../workbench/strip-flow.mjs';
import { parseStripRecord } from '../workbench/images.mjs';
import { resumeImage, writeMarkerRecord, readMarker } from '../workbench/update.mjs';
import { commissionBoard } from '../workbench/commission.mjs';
import { Ledger } from '../workbench/ledger.mjs';
import { Timeline } from '../workbench/clock.mjs';
import { crc32 } from 'node:zlib';
import { blankEepromState, writeMarkerIntoEepromState } from '../workbench/seed.mjs';
import { readFileSync } from 'node:fs';
import { decodeFactoryArchive } from '../workbench/codec.mjs';

test('DP26 两槽插片：物理重写/插片重开后按真实读回重建候选，144B 半银行可接续，后继更新另一银行', async (t) => {
  const root = freshRoot('strip-');
  const factoryCal = readFileSync(fixturePath('factory-cal.bin'));
  const eepSeed = blankEepromState('708', { legacyArchive: factoryCal, legacyUnit: 431 });
  // B 槽旧标记为 24/seq65535：build26 采用 B 时序号正好回卷到 0。
  writeMarkerIntoEepromState(eepSeed, 'B', { bank: 'B', format: 3, build: 24, imageCrc: 1174793, sequence: 65535, status: 63 });
  const lab = await Lab.create(root, { unit: '708', chip: 'M4', withStrip: true, seed: { eep: eepSeed } });
  trackLab(t, lab);

  // 1) 按夹具投递顺序 [0,2,1,2,3,4,6,5] 演练；第 4 条后插片重启并重插。
  const { session, ingested } = await ingestDeltas(lab, {
    pack: 'dp26-run-1', order: [0, 2, 1, 2, 3, 4, 6, 5], slotFor: (i) => i % 2, startAt: 100, restartAfter: 3,
  });
  assert.equal(ingested.length, 8);
  assert.ok(ingested.every((f) => f.physicalCrc === crc32(Buffer.from(f.hex, 'hex').subarray(0, 16)) >>> 0));

  // 物理槽只有两个且被反复覆盖：最终 slot0=seq6、slot1=seq5；写历史保留 8 次。
  const stripState = await lab.stripRpc({ op: 'read' });
  assert.equal(stripState.physical.length, 2);
  assert.equal(stripState.history.length, 8);
  const slot0 = await session.readSlot(0);
  const slot1 = await session.readSlot(1);
  assert.equal(parseStripRecord(slot0.hex).seq, 6);
  assert.equal(parseStripRecord(slot1.hex).seq, 5);

  // 插片进程再次重开：物理槽内容保留，接触清除；重插后仍能读到真实原字节。
  await session.remove();
  await lab.restart('strip');
  const reopened = await lab.stripRpc({ op: 'read' });
  assert.equal(reopened.selected, null);
  assert.equal(reopened.physical.length, 2);
  session.boot = null;
  await session.insert();
  const afterRestart0 = await session.readSlot(0);
  assert.equal(parseStripRecord(afterRestart0.hex).seq, 6);
  await session.remove();

  // 2) 从本次包身份的物理读回片段重建候选，SHA256 与 patch-service 约定一致。
  const rebuilt = rebuildFromSession(session);
  assert.equal(rebuilt.sha256, 'ec40d06e3bf37bf1ac87b4365ebe4f87ad61e2147969abd4f8f02c3567d3768b');
  assert.equal(rebuilt.crc32, 1239417844);
  assert.equal(rebuilt.coverage.length, 7);

  // 3) 旧包身份（baseBuild=24 的同形记录，CRC 合法）不能填本次 26 的洞。
  const stale = Buffer.from(Buffer.from(session.fragments[0].hex, 'hex'));
  stale[13] = 24; // baseBuild
  stale.writeUInt32LE(crc32(stale.subarray(0, 16)) >>> 0, 16);
  const staleSession = new StripSession(lab, { medium: 'DP26-cartridge', pack: 'dp25-stale', startAt: 500 });
  await staleSession.insert();
  await staleSession.writeFragment(stale.toString('hex'), 0);
  assert.throws(() => rebuildFromSession(staleSession), /旧基础包 build=24/);
  await staleSession.remove();

  // 4) 候选链接到 B(256)：先写 144 字节中断（夹具 first_real_B_use），扫描后接续。
  const out = await installPatch26(lab, rebuilt, 'B', { stopAfterBytes: 144, at: 3360 });
  assert.equal(out.install.writeResult.completed, false);
  assert.equal(out.install.verify.ok, false);
  const resumed = await resumeImage(lab, { install: out.install });
  assert.equal(resumed.verify.ok, true);
  assert.equal(resumed.verify.physicalCrc, 3073159265);
  assert.equal(resumed.probe.reset, 0x121);
  assert.deepEqual(resumed.probe.aux, [0x155, 0x15d]);

  // 5) 新后继在新候选实际页与校准都可读、ROM 完成新两端实测后办理 build26 接替 B。
  const tl = new Timeline(3400);
  const win = await commissionBoard(lab, {
    ledger: new Ledger(root),
    timeline: tl, pkg: out.pkg, build: 26, install: false, imageCrc: 3073159265,
    format: 3, unit: 708, mount: 205, certificate: 'cal-708-26', oldUnit: 431, oldReceipt: 'old-A-5',
    challenge: 'round26', boardToken: 'M4-708/new-26', window: 60, openAt: 3500, finalAt: 3560, strictTiming: null,
    endAts: { reference: 3520, legacy: 3540 },
    channels: [
      { channel: 0, lowAdc: 4000, highAdc: 7000, lowTempMc: 16000, highTempMc: 31000, mid: { adc: 5500, refMc: 23505 } },
      { channel: 1, lowAdc: 3900, highAdc: 7800, lowTempMc: 14000, highTempMc: 34000, mid: { adc: 5600, refMc: 22720 } },
    ],
  });
  assert.equal(win.ok, true, JSON.stringify(win.dual?.gate?.reasons));
  assert.equal(win.bank, 'B');
  assert.equal(win.sequence, 0, 'B 旧序号 65535 回卷到 0');
  assert.equal(win.accepted.active, 'B');
  const markerB = await readMarker(lab, 'B');
  assert.equal(markerB.decoded.status, 63);
  assert.equal(markerB.decoded.sequence, 0);
  assert.equal(markerB.decoded.build, 26);

  // 6) 用初始素材再演练一次换片（新包身份 + 插片重开），重建同一候选并更新另一银行 A。
  await lab.restart('strip');
  const run2 = await ingestDeltas(lab, { pack: 'dp26-run-2', order: [0, 1, 2, 3, 4, 5, 6], slotFor: (i) => i % 2, startAt: 3700 });
  const rebuilt2 = rebuildFromSession(run2.session);
  assert.equal(rebuilt2.sha256, rebuilt.sha256);
  const outA = await installPatch26(lab, rebuilt2, 'A', { at: 3760 });
  assert.equal(outA.install.verify.ok, true);
  assert.equal(outA.install.verify.physicalCrc, 1239417844, 'A 基址 0：安装字节即逻辑候选');
  assert.equal(outA.install.probe.reset, 0x21);
  assert.deepEqual(outA.install.probe.aux, [0x55, 0x5d]);
  await writeMarkerRecord(lab, 'A', { format: 3, build: 26, imageCrc: 1239417844, sequence: 1, status: 127 });
  const markerA = await readMarker(lab, 'A');
  assert.equal(markerA.decoded.status, 127);
  assert.equal(markerA.decoded.build, 26);

  // 原始老台 431 温点档案仍在原介质可读，未被补丁目标改写。
  const arc = readFileSync(fixturePath('factory-cal.bin'));
  assert.equal(arc.length, 64);
  assert.equal(decodeFactoryArchive(arc, { unit: 431 }).length, 2);
});
