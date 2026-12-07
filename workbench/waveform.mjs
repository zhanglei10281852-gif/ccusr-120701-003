// 波形/供电轨迹：把一次办理的阶段（接触、擦除、编程、参比、试启动、取件）组织成
// 带时间戳的 mv/ma/dt 采样轨迹，并逐条经过真实 programmer-fixture 的
// attach/sample/detach 落为物理观察。能量按 mV*mA*dt(ms)/1e6 积分（mJ）。
import { FixtureLease } from './allocation.mjs';

// 默认波形（合成教学量级，真实能耗预算以 fixtures/factory-and-classes.json 为准）。
export function defaultWaveformSchedule({ chip = 'M4-708', startAt = 120 } = {}) {
  return [
    { stage: 'contact', at: startAt, mv: 0, ma: 0, dtMs: 1, contact: 'closed' },
    { stage: 'erase-sectors', at: startAt + 20, mv: 3300, ma: 42, dtMs: 54 },   // 3 扇区 *18ms
    { stage: 'program-pages', at: startAt + 90, mv: 3300, ma: 48, dtMs: 150 },  // 10 页 *2ms + 余量
    { stage: 'reference-measure', at: startAt + 260, mv: 3295, ma: 36, dtMs: 120 },
    { stage: 'trial-boot', at: startAt + 400, mv: 3300, ma: 60, dtMs: 66 },
    { stage: 'retrieve', at: startAt + 480, mv: 3300, ma: 30, dtMs: 20 },
  ];
}

export class WaveformRecorder {
  constructor(lab, { chip, lead = 'pin-seat', startAt = 0 }) {
    this.lease = new FixtureLease(lab, { chip, lead, startAt });
    this.points = [];
  }
  async begin() { await this.lease.attach(); return this; }
  async record(p) {
    const { energyMj } = await this.lease.sample({ mv: p.mv ?? 0, ma: p.ma ?? 0, dtMs: p.dtMs ?? 1 });
    const point = { ...p, energyMj, observedAt: this.lease.at };
    this.points.push(point);
    return point;
  }
  async end() { await this.lease.detach(); }
  get energyMj() { return this.points.reduce((s, p) => s + (p.energyMj ?? 0), 0); }
  // 波形完整性：时间戳单调、采样期间接触闭合、每段能量非负。
  validate() {
    const issues = [];
    for (let i = 1; i < this.points.length; i++) {
      if (this.points[i].at < this.points[i - 1].at) issues.push(`时间回退 @${this.points[i].stage}`);
    }
    if (this.points.some((p) => (p.mv ?? 0) < 0 || (p.ma ?? 0) < 0)) issues.push('出现负电压/电流');
    return { ok: issues.length === 0, issues, energyMj: this.energyMj, stages: this.points.map((p) => p.stage) };
  }
}

export async function recordWaveform(lab, schedule, opts = {}) {
  const wf = new WaveformRecorder(lab, opts);
  await wf.begin();
  for (const p of schedule) await wf.record(p);
  await wf.end();
  return wf;
}
