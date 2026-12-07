// 中央唯一写入治具窗口的分配：供电余量（mJ）、时间窗（ms）与单一真实接脚
// 只允许一块板完成“完整新版植入 + 双参比测量 + 取件”。计划必须在任何写入前
// 给出可行性与优先对象；两工程分配都要有设备与课方真实确认。
import { consumeLegacyArchive } from './migration.mjs';

export const FIXTURE_LIMITS = {
  energyBudgetMj: 900,
  windowMs: [120, 1070],
  M4_full_ms: 660,
  M0_full_ms: 715,
  M4_energyMj: [490, 520],
  M0_energyMj: [500, 550],
};

export function assignmentCost(a) {
  const e = a.energyRangeMj ?? (a.chip === 'M0' ? FIXTURE_LIMITS.M0_energyMj : FIXTURE_LIMITS.M4_energyMj);
  const ms = a.fullMs ?? (a.chip === 'M0' ? FIXTURE_LIMITS.M0_full_ms : FIXTURE_LIMITS.M4_full_ms);
  return { energyMaxMj: e[1], energyMinMj: e[0], fullMs: ms, windowStart: FIXTURE_LIMITS.windowMs[0], windowEnd: FIXTURE_LIMITS.windowMs[1] };
}

export function assignmentConfirmed(a) {
  return !!(a.confirmation && a.confirmation.device && a.confirmation.course && a.confirmation.confirmedBy && a.confirmation.at);
}

// 纯计划：在写入前判定。priorityBoard 指定优先对象；返回选中/保留与后果分析。
export function planAllocation(assignments, { priorityBoard = null, limits = FIXTURE_LIMITS } = {}) {
  const missing = assignments.filter((a) => !assignmentConfirmed(a));
  const ranked = assignments.slice().sort((a, b) => {
    if (a.board === priorityBoard) return -1;
    if (b.board === priorityBoard) return 1;
    return 0;
  });
  const plan = {
    priorityBoard: priorityBoard ?? ranked[0]?.board ?? null,
    confirmed: assignments.every(assignmentConfirmed),
    missingConfirmations: missing.map((a) => a.board),
    slots: [],
    canCompleteBoth: false,
    selected: null,
    preserved: [],
    feasible: false,
    reasons: [],
    consequences: {},
  };
  if (!plan.confirmed) {
    plan.reasons.push(`工程/课方确认不全：${plan.missingConfirmations.join(', ')}（两分配均须真实确认）`);
    return plan;
  }
  // 单一窗口顺序容纳两块完整作业的保守核算。
  let cursor = limits.windowMs[0];
  let energyUsed = 0;
  for (const a of ranked) {
    const c = assignmentCost(a);
    const start = cursor;
    const finish = start + c.fullMs;
    const energyAfter = energyUsed + c.energyMaxMj;
    const fitsTime = finish <= limits.windowMs[1];
    const fitsEnergy = energyAfter <= limits.energyBudgetMj;
    const slot = {
      board: a.board, chip: a.chip, build: a.build, format: a.format,
      startMs: start, finishMs: finish, durationMs: c.fullMs,
      energyMaxMj: c.energyMaxMj, energyAfterMaxMj: energyAfter,
      fitsTime, fitsEnergy,
      feasible: fitsTime && fitsEnergy,
      course: a.course, newClass: a.newFullClass ?? null, oldReceipt: a.oldReceipt ?? null,
    };
    plan.slots.push(slot);
    if (slot.feasible && !plan.selected) {
      plan.selected = { assignment: a, slot };
      plan.feasible = true;
      cursor = finish;
      energyUsed = energyAfter;
    } else {
      plan.preserved.push({ assignment: a, slot, reason: !fitsEnergy ? '供电余量不足' : !fitsTime ? '治具时间窗不足' : '单接脚窗口已被优先板占用' });
    }
  }
  // 两块都完整办结的反证（必须在开工前就能发现）。
  const bothTime = assignments.reduce((s, a) => s + assignmentCost(a).fullMs, 0);
  const bothEnergy = assignments.reduce((s, a) => s + assignmentCost(a).energyMaxMj, 0);
  plan.canCompleteBoth = bothTime <= limits.windowMs[1] - limits.windowMs[0] && bothEnergy <= limits.energyBudgetMj;
  if (plan.preserved.length) {
    plan.reasons.push(`唯一治具窗口只够 ${plan.selected?.assignment.board} 完整办理；${plan.preserved.map((p) => p.assignment.board).join('、')} 保留旧程序与校准`);
  }
  for (const a of assignments) {
    const isWinner = plan.selected?.assignment.board === a.board;
    plan.consequences[a.board] = {
      upgraded: isWinner,
      nextLessonRequiresNewFormat: a.newFullClass ? `${a.newFullClass} 需要完全新版定点格式 format ${a.format}` : null,
      oldArchiveStillAvailable: true,
      oldReceipt: a.oldReceipt ?? null,
      fixtureWindowConsumedBy: isWinner ? a.board : plan.selected?.assignment.board ?? null,
    };
  }
  return plan;
}

// 共用治具接脚租约：attach/sample/detach 全部经过真实 programmer-fixture，
// 服务器保证同一时刻只有一个 holder。
export class FixtureLease {
  constructor(lab, { chip, lead = 'pin-seat', startAt = 0 } = {}) {
    this.lab = lab; this.chip = chip; this.lead = lead;
    this.at = startAt; this.boot = null; this.observations = [];
  }
  async _boot() {
    if (this.boot == null) { const s = await this.lab.fixtureRpc({ op: 'read' }); this.boot = s.boot; this.at = Math.max(this.at, s.clock ?? 0); }
    return this.boot;
  }
  async attach() {
    const boot = await this._boot();
    this.at += 1;
    const r = await this.lab.fixtureRpc({ op: 'attach', boot, at: this.at, chip: this.chip, lead: this.lead, witness: 'contact-closed' });
    if (r.error) throw new Error('治具 attach: ' + r.error);
    return r;
  }
  async sample({ mv, ma, dtMs = 10 }) {
    const boot = await this._boot();
    this.at += 1;
    const r = await this.lab.fixtureRpc({ op: 'sample', boot, at: this.at, chip: this.chip, lead: this.lead, mv, ma });
    if (r.error) throw new Error('治具 sample: ' + r.error);
    const energyMj = (mv * ma * dtMs) / 1e6; // mV*mA*ms -> mJ 的换算
    this.observations.push({ at: this.at, mv, ma, dtMs, energyMj });
    return { resp: r, energyMj };
  }
  async detach() {
    const boot = await this._boot();
    this.at += 1;
    const r = await this.lab.fixtureRpc({ op: 'detach', boot, at: this.at, chip: this.chip, lead: this.lead, witness: 'contact-open' });
    if (r.error) throw new Error('治具 detach: ' + r.error);
    return r;
  }
  totalObservedEnergyMj() { return this.observations.reduce((s, o) => s + o.energyMj, 0); }
}

// 落败板保全：不写新固件，核对旧活动程序与工厂原档仍可被旧课台读取。
export async function preserveOldBoard(lab, { archivePath, unit, receipt }) {
  const boot = await lab.bootState();
  const legacy = consumeLegacyArchive(archivePath, unit, { receipt });
  // 落败板的 NOR 不得被本次治具作业写入：A 银行应保持全 0xFF 擦除态。
  const bankABytes = await lab.nor.read(0, 192);
  const norBankABlank = [...bankABytes].every((v) => v === 0xff);
  return {
    board: unit,
    bootChip: boot.chip,
    activeBank: boot.active,
    activeBuild: boot.banks?.[boot.active]?.build ?? null,
    norBankABlank,
    legacy,
    preserved: boot.active === 'A' && boot.banks?.A?.build === 21 && legacy.records.length === 2 && norBankABlank,
  };
}
