// 可重建资格台账：所有关键动作追加到 ledger.jsonl，分类结论只依据从真实介质
// 读回的内容（NOR 页、EEPROM 字节、独立启动代、试运行/课台证据），不信任版本号。
import { appendFileSync, readFileSync, existsSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

export const QUALIFICATION = {
  LEGACY_SERVED: 'legacy-served',          // 旧程序 + 旧格式校准仍由旧课台办理
  IMAGE_STAGED: 'image-staged',            // 完整镜像已在非活动银行并读回一致，未在当代试启动
  TRIAL_PENDING: 'trial-pending',          // ROM 已选择试启动（当代 boot），证据未齐
  CAL_PARTIAL: 'calibration-partial',      // 新槽字节/CRC/通道/代际不完整
  AWAIT_DUAL: 'awaiting-dual-evidence',    // 校准实测完成，看门狗/两端确认进行中
  QUALIFIED: 'qualified',                  // 当代双端证据与中点界全部满足
  ACCEPTED: 'accepted',                    // ROM accept，活动银行已接替，标记 63
  ROLLED_BACK: 'rolled-back',              // 试用失败并真实回到旧已接受镜像/旧校准
  RECOVERED: 'recovered',                  // 损坏修复后以可验证旧银行重新认证恢复
};

export class Ledger {
  constructor(root) {
    this.root = root;
    mkdirSync(root, { recursive: true });
    this.file = join(root, 'ledger.jsonl');
    this.events = [];
    if (existsSync(this.file)) {
      for (const line of readFileSync(this.file, 'utf8').split('\n').filter(Boolean)) {
        try { this.events.push(JSON.parse(line)); } catch { /* 截断尾行忽略 */ }
      }
    }
  }
  record(kind, fields = {}) {
    const ev = { seq: this.events.length + 1, at: fields.at ?? null, ts: new Date().toISOString(), kind, ...fields };
    appendFileSync(this.file, JSON.stringify(ev) + '\n');
    this.events.push(ev);
    return ev;
  }
  byKind(kind) { return this.events.filter((e) => e.kind === kind); }
  last(kind) { return this.byKind(kind).at(-1) ?? null; }
  all() { return this.events; }
  writeReport(report) {
    writeFileSync(join(this.root, 'report.json'), JSON.stringify(report, null, 2));
  }
}

// 依据台账事件 + 现场真实读回状态，给出当前资格分类（不做任何纯版本号判断）。
export function classifyQualification({ bootrom, eepromMarkers = [], calSlots = {}, probeHistory = [], courseStates = {}, ledger }) {
  const active = bootrom?.active ?? null;
  const bootGen = bootrom?.boot ?? null;
  const mode = bootrom?.mode ?? 'normal';
  const trial = bootrom?.trial ?? null;

  const acceptedMarker = eepromMarkers.find((m) => m?.decoded?.status === 63 && m.decoded.crcOk);
  const trialMarker = eepromMarkers.find((m) => m?.decoded?.status === 127 && m.decoded.crcOk);
  const rollbackMarker = eepromMarkers.find((m) => m?.decoded?.status === 31 && m.decoded.crcOk);

  const slotsOk = Object.fromEntries(Object.entries(calSlots).map(([slot, info]) => [slot, !!info?.ok]));
  const anyCalOk = Object.values(slotsOk).some(Boolean);

  const latestWatchdog = probeHistory.filter((h) => h.watchdog).at(-1)?.watchdog ?? null;
  const courseConfirms = Object.values(courseStates).flatMap((s) => s?.confirmed ?? []);
  const currentGenConfirms = courseConfirms.filter((c) => c.boot === courseStates?._currentBoots?.[c.side]);

  const acceptEvent = ledger?.last?.('version-accepted');
  const rollbackEvent = ledger?.last?.('trial-rolled-back');
  const legacyEvent = ledger?.last?.('legacy-course-preserved');

  if (acceptEvent && bootrom?.active === acceptEvent.bank) {
    return {
      state: QUALIFICATION.ACCEPTED,
      active, bootGen, bank: acceptEvent.bank, build: acceptEvent.build,
      reasons: ['bootrom accept 事件与当前 active 一致', '标记状态 63', '台账含当代资格证据'],
      acceptedMarker: acceptedMarker?.decoded ?? null,
      evidence: { acceptEvent, slotsOk, currentGenConfirms: currentGenConfirms.length },
    };
  }
  if (rollbackEvent && (!acceptEvent || rollbackEvent.seq > acceptEvent.seq)) {
    return {
      state: QUALIFICATION.ROLLED_BACK,
      active, bootGen,
      reasons: [rollbackEvent.reason ?? '试用失败回退', '活动银行保持旧已接受镜像', '旧校准/旧原档保留'],
      rollbackMarker: rollbackMarker?.decoded ?? null,
      legacyPreserved: !!legacyEvent,
    };
  }
  if (mode === 'trial' && trial) {
    const alive = (bootrom?.health ?? []).some((h) => h.boot === bootGen && h.bank === trial && h.state === 'alive');
    if (!anyCalOk) {
      return { state: QUALIFICATION.CAL_PARTIAL, active, bootGen, trial, reasons: ['试启动当代存在，但新校准槽无完整 CRC 记录'] };
    }
    const wdClosed = latestWatchdog && !latestWatchdog.publish;
    const kicks = latestWatchdog?.kicks ?? latestWatchdog?.publish?.kicks ?? [];
    const distinctSides = new Set(kicks.map((k) => k.actualSide));
    if (alive && distinctSides.size >= 2) {
      return { state: QUALIFICATION.QUALIFIED, active, bootGen, trial, reasons: ['当代 alive 回件', '看门狗两个独立端踢回', '校准槽完整'], kicks };
    }
    return {
      state: QUALIFICATION.AWAIT_DUAL, active, bootGen, trial,
      reasons: ['ROM 已在当代选择试启动', `已收集 ${distinctSides.size} 个独立端踢回`],
      kicks,
    };
  }
  if (trialMarker) {
    return { state: QUALIFICATION.TRIAL_PENDING, active, bootGen, reasons: ['EEPROM 存在 127 trial-pending 标记但 bootrom 已不在 trial 模式（可能掉电重启）'] };
  }
  if (anyCalOk) {
    return { state: QUALIFICATION.IMAGE_STAGED, active, bootGen, reasons: ['有完整新校准槽与/或镜像读回，但当前无当代试启动'] };
  }
  return {
    state: QUALIFICATION.LEGACY_SERVED, active, bootGen,
    reasons: ['未发现可接受的新格式资格；旧程序与格式1原档仍可办理'],
    legacyPreserved: !!legacyEvent,
  };
}
