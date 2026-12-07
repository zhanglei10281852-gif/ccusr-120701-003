import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Lab } from '../workbench/lab.mjs';
import { spawnDevice } from '../workbench/rpc.mjs';
import { freshRoot, trackLab, fixturePath } from '../workbench/support.mjs';
import { planAllocation, FixtureLease, preserveOldBoard } from '../workbench/allocation.mjs';
import { commissionBoard } from '../workbench/commission.mjs';
import { Ledger } from '../workbench/ledger.mjs';
import { Timeline } from '../workbench/clock.mjs';
import { blankEepromState } from '../workbench/seed.mjs';

const classes = JSON.parse(readFileSync(fixturePath('factory-and-classes.json'), 'utf8'));
const factoryCal = readFileSync(fixturePath('factory-cal.bin'));

function assignments() {
  return [
    {
      board: classes.class_A.board, chip: 'M4', build: classes.class_A.package_build, format: 2,
      course: classes.class_A.new_full_class, newFullClass: classes.class_A.new_full_class,
      oldReceipt: classes.class_A.already_measured,
      confirmation: { device: 'M4-431', course: classes.class_A.new_full_class, confirmedBy: 'A 工程分配+课方', at: classes.class_A.minimum_old_take_at },
    },
    {
      board: classes.class_B.board, chip: 'M0', build: classes.class_B.package_build, format: 2,
      course: classes.class_B.new_full_class, newFullClass: classes.class_B.new_full_class,
      oldReceipt: classes.class_B.already_measured,
      confirmation: { device: 'M0-609', course: classes.class_B.new_full_class, confirmedBy: 'B 工程分配+课方', at: classes.class_B.minimum_old_take_at },
    },
  ];
}

test('分配计划：开工前即判定唯一治具只够一块，可指定优先对象，两分配须真实确认', () => {
  const a = assignments();
  const p431 = planAllocation(a, { priorityBoard: 'M4-431' });
  assert.equal(p431.feasible, true);
  assert.equal(p431.selected.assignment.board, 'M4-431');
  assert.deepEqual(p431.preserved.map((x) => x.assignment.board), ['M0-609']);
  assert.equal(p431.canCompleteBoth, false);
  assert.ok(p431.reasons.join().includes('唯一治具窗口'));
  assert.equal(p431.consequences['M4-431'].upgraded, true);
  assert.equal(p431.consequences['M0-609'].upgraded, false);
  assert.match(p431.consequences['M4-431'].nextLessonRequiresNewFormat, /hot-cold-lab.*format 2/);
  assert.equal(p431.consequences['M0-609'].oldArchiveStillAvailable, true);

  const p609 = planAllocation(a, { priorityBoard: 'M0-609' });
  assert.equal(p609.selected.assignment.board, 'M0-609');
  assert.deepEqual(p609.preserved.map((x) => x.assignment.board), ['M4-431']);
  // M0 保守能耗 550 + M4 520 > 900，时间 715+660 > 窗长 950：两块都办结在物理上不可能。
  assert.equal(p609.slots.find((s) => s.board === 'M4-431').fitsEnergy, false);
  assert.equal(p609.slots.find((s) => s.board === 'M4-431').fitsTime, false);

  const unconfirmed = assignments().map((x, i) => i === 0 ? { ...x, confirmation: undefined } : x);
  const bad = planAllocation(unconfirmed, { priorityBoard: 'M4-431' });
  assert.equal(bad.feasible, false);
  assert.ok(bad.missingConfirmations.includes('M4-431'));
});

async function sharedFixture(t, root) {
  const fxPath = `${root}/shared-fixture.json`;
  const fx = spawnDevice('programmer-fixture.mjs', ['0', fxPath], { label: 'shared-fixture' });
  t.after(() => fx.stop());
  const port = await fx.ready();
  return { fx, port, fxPath };
}

test('优先 M4-431：共用治具完成 22/format2 全流程；M0-609 保留 V21 与旧档', async (t) => {
  const rootA = freshRoot('alloc-A-');
  const rootB = freshRoot('alloc-B-');
  const sharedRoot = freshRoot('alloc-fx-');
  const fx = await sharedFixture(t, sharedRoot);

  const labA = await Lab.create(rootA, {
    unit: '431', chip: 'M4',
    seed: { eep: blankEepromState('431', { legacyArchive: factoryCal, legacyUnit: 431 }) },
  });
  const labB = await Lab.create(rootB, {
    unit: '609', chip: 'M0',
    seed: { eep: blankEepromState('609', { legacyArchive: factoryCal, legacyUnit: 609 }) },
  });
  trackLab(t, labA); trackLab(t, labB);
  labA.ports.fixture = fx.port;
  labB.ports.fixture = fx.port;

  const plan = planAllocation(assignments(), { priorityBoard: 'M4-431' });
  assert.equal(plan.selected.assignment.board, 'M4-431');
  const ledger = new Ledger(rootA);
  ledger.record('allocation-decision', { priority: 'M4-431', selected: 'M4-431', preserved: ['M0-609'], confirmed: true });

  // 单一真实接脚租约；持有时另一块板 attach 必须被治具本地接触规则拒绝。
  const lease = new FixtureLease(labA, { chip: 'M4-431', lead: 'pin-seat', startAt: 120 });
  await lease.attach();
  await lease.sample({ mv: 3300, ma: 48, dtMs: 120 });
  const fxBoot = (await labB.fixtureRpc({ op: 'read' })).boot;
  const foreignAttach = await labB.fixtureRpc({ op: 'attach', boot: fxBoot, at: 125, chip: 'M0-609', lead: 'pin-seat', witness: 'contact-closed' });
  assert.match(foreignAttach.error, /local contact/);

  const tl = new Timeline(120);
  const win = await commissionBoard(labA, {
    ledger, timeline: tl,
    build: 22, format: 2, unit: 431, mount: 77,
    certificate: 'cal-A-22', oldUnit: 431, oldReceipt: 'old-A-5',
    challenge: 'round-A22', boardToken: 'M4-431/new-22',
    window: 40, openAt: 760, finalAt: 800, strictTiming: null,
    endAts: { reference: 780, legacy: 790 },
    channels: [
      { channel: 0, lowAdc: 631, highAdc: 1776, lowTempMc: 10010, highTempMc: 32000 },
      { channel: 1, lowAdc: 661, highAdc: 1761, lowTempMc: 10010, highTempMc: 32000 },
    ],
  });
  assert.equal(win.ok, true, JSON.stringify(win.dual?.gate?.reasons));
  assert.equal(win.bank, 'B');
  assert.equal(win.accepted.active, 'B');
  await lease.sample({ mv: 3300, ma: 52, dtMs: 300 });
  await lease.sample({ mv: 3290, ma: 50, dtMs: 240 });
  await lease.detach();
  assert.ok(lease.observations.length >= 3);
  assert.ok(lease.totalObservedEnergyMj() > 0);
  const fxState = await labA.fixtureRpc({ op: 'read' });
  assert.equal(fxState.holder, null);
  assert.ok(fxState.observations.some((o) => o.chip === 'M4-431'));

  // 落败板 M0-609：不写新固件，旧 M0/V21 程序与 609 工厂原档仍可办理旧课。
  const preserved = await preserveOldBoard(labB, { archivePath: fixturePath('factory-cal.bin'), unit: 609, receipt: 'old-B-6' });
  assert.equal(preserved.preserved, true);
  assert.equal(preserved.bootChip, 'M0');
  assert.equal(preserved.activeBank, 'A');
  assert.equal(preserved.activeBuild, 21);
  assert.equal(preserved.norBankABlank, true);
  assert.equal(preserved.legacy.records.length, 2);
  assert.equal(preserved.legacy.receipt, 'old-B-6');
  ledger.record('board-preserved', { board: 'M0-609', reason: 'shared-fixture-window-consumed-by-M4-431' });
});

test('优先 M0-609：M0 架构 build23 全流程成功；M4-431 保留旧档（优先级可反转）', async (t) => {
  const rootA = freshRoot('allocM0-A-');
  const rootB = freshRoot('allocM0-B-');
  const sharedRoot = freshRoot('allocM0-fx-');
  const fx = await sharedFixture(t, sharedRoot);

  const labM0 = await Lab.create(rootB, {
    unit: '609', chip: 'M0',
    seed: { eep: blankEepromState('609', { legacyArchive: factoryCal, legacyUnit: 609 }) },
  });
  const labM4 = await Lab.create(rootA, {
    unit: '431', chip: 'M4',
    seed: { eep: blankEepromState('431', { legacyArchive: factoryCal, legacyUnit: 431 }) },
  });
  trackLab(t, labM0); trackLab(t, labM4);
  labM0.ports.fixture = fx.port;
  labM4.ports.fixture = fx.port;

  const plan = planAllocation(assignments(), { priorityBoard: 'M0-609' });
  assert.equal(plan.selected.assignment.board, 'M0-609');
  const lease = new FixtureLease(labM0, { chip: 'M0-609', lead: 'pin-seat', startAt: 120 });
  await lease.attach();
  await lease.sample({ mv: 3300, ma: 55, dtMs: 200 });

  const tl = new Timeline(120);
  const win = await commissionBoard(labM0, {
    timeline: tl,
    build: 23, format: 2, unit: 609, mount: 60,
    certificate: 'cal-B-23', oldUnit: 609, oldReceipt: 'old-B-6',
    challenge: 'round-B23', boardToken: 'M0-609/new-23',
    window: 40, openAt: 800, finalAt: 840, strictTiming: null,
    endAts: { reference: 820, legacy: 830 },
    channels: [
      { channel: 0, lowAdc: 621, highAdc: 1551, lowTempMc: 10010, highTempMc: 28000 },
      { channel: 1, lowAdc: 639, highAdc: 1481, lowTempMc: 10010, highTempMc: 28000 },
    ],
  });
  assert.equal(win.ok, true, JSON.stringify(win.dual?.gate?.reasons));
  assert.equal(win.bank, 'B');
  assert.equal(win.accepted.active, 'B');
  assert.equal(win.accepted.chip, 'M0');
  await lease.detach();

  const preserved = await preserveOldBoard(labM4, { archivePath: fixturePath('factory-cal.bin'), unit: 431, receipt: 'old-A-5' });
  assert.equal(preserved.preserved, true);
  assert.equal(preserved.bootChip, 'M4');
  assert.equal(preserved.norBankABlank, true);
});
