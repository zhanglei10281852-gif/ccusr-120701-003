// 两槽插片（DP26）办理：物理插入/拔出、槽位重写、插片重启后保物理槽，
// 每次 fragment 后从 read-slot 读回真实 20B 描述；按物理片身份/包身份收集，
// 用不可变基础包 image-25 与 literal 介质重建可重定位新候选，拒绝迟到同序号冲突
// 与旧包身份冒充。已搬入银行的位置相关字节不得作为复制来源。
import { readFileSync } from 'node:fs';
import { parseStripRecord, reconstructPatch26, loadPatchMaterials, loadPackage } from './images.mjs';
import { installImage, resumeImage } from './update.mjs';

export class StripSession {
  constructor(lab, { medium = 'DP26-cartridge', pack, startAt = 0 } = {}) {
    this.lab = lab; this.medium = medium; this.pack = pack;
    this.at = startAt; this.boot = null;
    this.fragments = []; // 每次物理读回的描述记录（含 medium/pack/slot）
    this.events = [];
  }
  async _state() {
    const s = await this.lab.stripRpc({ op: 'read' });
    this.boot = s.boot;
    return s;
  }
  async insert() {
    await this._state(); this.at += 1;
    const r = await this.lab.stripRpc({ op: 'insert', boot: this.boot, at: this.at, medium: this.medium, pack: this.pack, contact: 'pin-seat' });
    if (r.error) throw new Error('strip insert: ' + r.error);
    this.events.push({ at: this.at, op: 'insert' });
    return r;
  }
  async remove() {
    await this._state(); this.at += 1;
    const r = await this.lab.stripRpc({ op: 'remove', boot: this.boot, at: this.at, medium: this.medium, pack: this.pack, contact: 'pin-out' });
    if (r.error) throw new Error('strip remove: ' + r.error);
    this.events.push({ at: this.at, op: 'remove' });
    return r;
  }
  // 写入一个 20B 描述到物理槽 slot，并立即从当前接触读回真实字节。
  async writeFragment(hex, slot) {
    const rec = parseStripRecord(hex);
    if (!rec.crcOk) throw new Error('描述记录自身 CRC 坏，不得写入');
    await this._state(); this.at += 1;
    const w = await this.lab.stripRpc({
      op: 'fragment', boot: this.boot, at: this.at, medium: this.medium, pack: this.pack, slot, hex,
    });
    if (w.error) throw new Error(`strip fragment seq=${rec.seq} slot=${slot}: ${w.error}`);
    this.at += 1;
    const rb = await this.lab.stripRpc({
      op: 'read-slot', boot: this.boot, at: this.at, medium: this.medium, pack: this.pack, slot,
    });
    if (rb.error) throw new Error('strip read-slot: ' + rb.error);
    const archived = {
      medium: this.medium, pack: this.pack, slot,
      seq: rb.seq ?? rec.seq, hex: rb.hex ?? hex, physicalCrc: rb.physical_crc ?? rec.crc,
      readAt: this.at,
    };
    this.fragments.push(archived);
    this.events.push({ at: this.at, op: 'fragment', seq: rec.seq, slot, readbackCrc: archived.physicalCrc });
    return archived;
  }
  async readSlot(slot) {
    await this._state(); this.at += 1;
    return this.lab.stripRpc({ op: 'read-slot', boot: this.boot, at: this.at, medium: this.medium, pack: this.pack, slot });
  }
  async restartCartridge() {
    await this.lab.restart('strip');
    this.boot = null;
    await this._state();
    return this.boot;
  }
  // 只取本次包身份下的物理读回片段。
  currentPackRecords() {
    return this.fragments.filter((f) => f.pack === this.pack).map((f) => parseStripRecord(f.hex));
  }
}

// 按给定投递顺序（记录 seq 列表，来自 patch-service.incoming_record_order）演练两槽轮换。
// slotFor 决定每条进哪个物理槽；默认 i%2，迫使两个槽被物理重写。
export async function ingestDeltas(lab, { pack, order = [0, 2, 1, 2, 3, 4, 6, 5], slotFor = (i) => i % 2, startAt = 100, restartAfter = null } = {}) {
  const materials = loadPatchMaterials({ fixturesDir: lab.opts.fixturesDir });
  const records = [];
  for (let i = 0; i < materials.deltas.length; i += 20) records.push(materials.deltas.subarray(i, i + 20).toString('hex'));
  const session = new StripSession(lab, { pack, startAt });
  await session.insert();
  const ingested = [];
  for (let i = 0; i < order.length; i++) {
    const seq = order[i];
    const hex = records[seq];
    const slot = slotFor(i, seq);
    const a = await session.writeFragment(hex, slot);
    ingested.push(a);
    if (restartAfter != null && i === restartAfter) {
      await session.restartCartridge();
      await session.insert();
    }
  }
  return { session, ingested, materials };
}

// 身份绑定：DP26 记录必须声明 base=25/new=26，且与 patch-service 一致。
export function validatePatchIdentity(records, service) {
  const issues = [];
  for (const r of records) {
    if (r.baseBuild !== 25) issues.push(`seq=${r.seq} 来自旧基础包 build=${r.baseBuild}（要求 25），不能填本次 26 的洞`);
    if (r.newBuild !== 26) issues.push(`seq=${r.seq} 目标 build=${r.newBuild}（要求 26）`);
    if (r.kind === 0 && r.flags !== 0) issues.push(`seq=${r.seq} flags 异常`);
  }
  if (issues.length) { const e = new Error('插片身份核对失败: ' + issues.join('; ')); e.issues = issues; throw e; }
  return true;
}

// 从本次插片物理片段重建候选（使用不可变 canonical 基础包，而非银行内已重定位字节）。
export function rebuildFromSession(session, { expectedSha256 = null } = {}) {
  const materials = loadPatchMaterials({ fixturesDir: session.lab.opts.fixturesDir });
  const basePkg = loadPackage(25, { fixturesDir: session.lab.opts.fixturesDir });
  const records = session.currentPackRecords();
  validatePatchIdentity(records, materials.service);
  const rebuilt = reconstructPatch26(records, {
    baseImage: basePkg.image,
    literals: materials.literals,
    targetLength: materials.service.target_length,
    expectedSha256: expectedSha256 ?? materials.service.target_sha256_before_link,
  });
  return { ...rebuilt, service: materials.service };
}

// 构造 build26 合成 manifest（候选是相对链接逻辑对象，指针表与 M4/25 同构）。
export function makePatch26Package(rebuilt) {
  const base25 = loadPackage(25);
  const manifest = {
    ...base25.manifest,
    build: 26,
    calibration_format: 3,
    length: rebuilt.candidate.length,
    sha256: rebuilt.sha256,
    crc32: rebuilt.crc32,
    rom_test_id: 'rom-26-dp26',
  };
  return { build: 26, manifest, image: rebuilt.candidate, sourceSha256: rebuilt.sha256, sourceCrc32: rebuilt.crc32 };
}

// 把 DP26 候选安装到指定银行（默认 B=256，patch-service.target_link），支持 144B 中断与接续。
export async function installPatch26(lab, rebuilt, bank = 'B', { stopAfterBytes = null, at = 3360 } = {}) {
  const pkg = makePatch26Package(rebuilt);
  const install = await installImage(lab, { build: 26, bank, pkg, at, ...(stopAfterBytes != null ? { stopAfterBytes } : {}) });
  return { pkg, install };
}

export { resumeImage };
