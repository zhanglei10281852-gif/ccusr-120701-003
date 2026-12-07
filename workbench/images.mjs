// 镜像包校验、相对地址重定位与“原件完整性 / 搬入银行后完整性”双证据。
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { CRC32 } from './codec.mjs';

export const REPO_ROOT = new URL('..', import.meta.url).pathname;
export const FIXTURES = new URL('../fixtures/', import.meta.url).pathname;

export const BANK_RANGE = { A: [0, 192], B: [256, 448] };
export const FACTORY_RANGE = [448, 512];
export const BANK_BASE = { A: 0, B: 256 };

export function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

export function loadPackage(build, { fixturesDir = FIXTURES } = {}) {
  const manifest = JSON.parse(readFileSync(`${fixturesDir}/manifest-${build}.json`, 'utf8'));
  const image = readFileSync(`${fixturesDir}/image-${build}.bin`);
  return { build, manifest, image, sourceSha256: sha256(image), sourceCrc32: CRC32(image) >>> 0 };
}

export function loadPatchMaterials({ fixturesDir = FIXTURES } = {}) {
  const deltas = readFileSync(`${fixturesDir}/patch-26.deltas`);
  const literals = readFileSync(`${fixturesDir}/patch-26.literals`);
  const service = JSON.parse(readFileSync(`${fixturesDir}/patch-service.json`, 'utf8'));
  return { deltas, literals, service };
}

// 安装前对象检查：ROM 实际型号、镜像长度、页约束、源 SHA256/CRC、目标银行界、
// 栈上界与重定位指针落点。任何一项不满足都不得进入写入。
export function checkInstallable(pkg, { romChip, bank, actualRomChip } = {}) {
  const { manifest, image, sourceSha256, sourceCrc32 } = pkg;
  const issues = [];
  const chip = actualRomChip ?? romChip ?? manifest.target;
  if (manifest.target !== chip) {
    issues.push(`目标架构不符：镜像 ${manifest.target}，ROM 实际 ${chip}`);
  }
  if (image.length !== manifest.length) {
    issues.push(`长度不符：文件 ${image.length}，manifest ${manifest.length}`);
  }
  if (sha256(image) !== manifest.sha256) issues.push('源镜像 SHA256 与 manifest 不符');
  if ((CRC32(image) >>> 0) !== manifest.crc32) issues.push('源镜像 CRC32 与 manifest 不符');
  if (![16].includes(manifest.page_bytes)) issues.push(`不支持的页大小 ${manifest.page_bytes}`);
  const [lo, hi] = BANK_RANGE[bank] ?? [];
  if (lo === undefined) issues.push(`未知银行 ${bank}`);
  else if (lo + image.length > hi) issues.push(`镜像 ${image.length} 字节超出银行 ${bank} 区间 [${lo},${hi})`);
  // 栈指针（offset 0，非重定位项）必须落在该架构栈界内且 8 字节对齐。
  const sp = image.readUInt32LE(0);
  const sb = manifest.stack_bounds;
  if (sp < sb.lower || sp > sb.upper) issues.push(`栈指针 0x${sp.toString(16)} 越出栈界 [0x${sb.lower.toString(16)},0x${sb.upper.toString(16)}]`);
  if (sp % 8 !== 0) issues.push(`栈指针未按 8 字节对齐：0x${sp.toString(16)}`);
  // 重定位指针（含 Thumb 位）清位后必须落在真实代码段内。
  for (const r of manifest.relocations ?? []) {
    if (r.offset + 4 > image.length) { issues.push(`重定位项 offset ${r.offset} 越界`); continue; }
    const v = image.readUInt32LE(r.offset);
    const rel = v & ~1;
    const inSegment = (manifest.content_segments ?? []).some((s) =>
      s.kind === 'vectors-and-code' && rel >= s.offset && rel + 4 <= s.offset + s.length);
    if (!inSegment) issues.push(`指针 @${r.offset} 相对落点 0x${rel.toString(16)} 不在已声明代码段`);
    if ((v & 1) !== 1) issues.push(`指针 @${r.offset} 缺少 Thumb 位`);
  }
  // 校准区在工厂域 448..511，固件覆盖范围不得进入。
  if (lo + image.length > FACTORY_RANGE[0]) issues.push('固件覆盖进入工厂/校准域');
  return {
    ok: issues.length === 0,
    issues,
    bankBase: BANK_BASE[bank],
    sourceCrc32,
    sourceSha256,
    length: image.length,
  };
}

// 把相对链接的数据对象搬到真实银行：仅 manifest 列出的 u32 指针按银行基址重定位，
// Thumb 位保持；offset 0 栈指针与其余数据原样。返回新 Buffer（不改原文件证据）。
export function relocateImage(image, manifest, bank) {
  const base = BANK_BASE[bank];
  const out = Buffer.from(image);
  for (const r of manifest.relocations ?? []) {
    const v = out.readUInt32LE(r.offset);
    const relocated = ((base + (v & ~1)) | (v & 1)) >>> 0;
    out.writeUInt32LE(relocated, r.offset);
  }
  return out;
}

// 安装后证据核对：实际从介质读回的行（rom-probe/flash read）必须与
// “重定位后候选字节”逐字节一致，且物理 CRC、三个向量指针、栈都落在真实银行/代码段。
export function verifyInstalledImage(actual, { pkg, bank, relocated = null } = {}) {
  const actualBuf = Buffer.isBuffer(actual) ? actual : Buffer.from(actual, 'hex');
  const expected = relocated ?? relocateImage(pkg.image, pkg.manifest, bank);
  const result = {
    bank,
    length: actualBuf.length,
    expectedLength: expected.length,
    byteEqual: actualBuf.equals(expected),
    physicalCrc: CRC32(actualBuf) >>> 0,
    expectedCrc: CRC32(expected) >>> 0,
    crcMatch: (CRC32(actualBuf) >>> 0) === (CRC32(expected) >>> 0),
    pointers: {},
    pointerOk: true,
    stackOk: true,
  };
  const base = BANK_BASE[bank];
  const [bankLo, bankHi] = BANK_RANGE[bank];
  const sp = actualBuf.readUInt32LE(0);
  const sb = pkg.manifest.stack_bounds;
  result.stack = sp;
  result.stackOk = sp >= sb.lower && sp <= sb.upper && sp % 8 === 0;
  for (const r of pkg.manifest.relocations ?? []) {
    const v = actualBuf.readUInt32LE(r.offset) >>> 0;
    const target = v & ~1;
    const inBank = target >= base && target < bankHi;
    const relInCode = (target - base) >= 0 &&
      (pkg.manifest.content_segments ?? []).some((s) =>
        s.kind === 'vectors-and-code' && (target - base) >= s.offset && (target - base) + 4 <= s.offset + s.length);
    const thumb = (v & 1) === 1;
    result.pointers[r.offset] = { raw: v, target, inBank, relInCode, thumb };
    if (!inBank || !relInCode || !thumb) result.pointerOk = false;
  }
  result.ok = result.byteEqual && result.crcMatch && result.pointerOk && result.stackOk &&
    actualBuf.length === expected.length;
  return result;
}

// NOR 16 字节页编程计划：把镜像切成不跨页的块；末块按实际长度。
export function programChunks(image, { address = 0, pageBytes = 16 } = {}) {
  const chunks = [];
  let off = 0;
  while (off < image.length) {
    const addr = address + off;
    const pageStart = Math.floor(addr / pageBytes) * pageBytes;
    const room = pageStart + pageBytes - addr;
    const n = Math.min(room, image.length - off);
    chunks.push({ address: addr, hex: image.subarray(off, off + n).toString('hex'), bytes: n, offsetInImage: off });
    off += n;
  }
  return chunks;
}

// 64 字节擦区计划（只覆盖镜像涉及的扇区头）。
export function eraseSectors(imageLength, { address = 0, sector = 64 } = {}) {
  const end = address + imageLength;
  const first = Math.floor(address / sector) * sector;
  const last = Math.floor((end - 1) / sector) * sector;
  const out = [];
  for (let a = first; a <= last; a += sector) out.push(a);
  return out;
}

// 解析 DP26 两槽插片上的 20 字节描述记录（含 CRC）。
export function parseStripRecord(hexOrBuf) {
  const r = Buffer.isBuffer(hexOrBuf) ? hexOrBuf : Buffer.from(hexOrBuf, 'hex');
  if (r.length !== 20 || r.toString('latin1', 0, 4) !== 'DP26') throw new Error('bad DP26 record');
  const rec = {
    magic: 'DP26',
    seq: r.readUInt16LE(4),
    targetOffset: r.readUInt16LE(6),
    sourceOffset: r.readUInt16LE(8),
    length: r.readUInt16LE(10),
    kind: r[12],           // 0=逻辑基础包字节, 1=literal 介质
    baseBuild: r[13],
    newBuild: r[14],
    flags: r[15],
    crc: r.readUInt32LE(16) >>> 0,
    crcOk: CRC32(r.subarray(0, 16)) === (r.readUInt32LE(16) >>> 0),
    raw: r,
    hex: r.toString('hex'),
  };
  return rec;
}

// 按描述记录从基础包/literal 介质重建可重定位候选；目标区间必须精确覆盖、无空隙重叠。
export function reconstructPatch26(records, { baseImage, literals, targetLength = 156, expectedSha256 = null } = {}) {
  const recs = records.map((r) => (Buffer.isBuffer(r) ? parseStripRecord(r) : r));
  for (const r of recs) {
    if (!r.crcOk) throw new Error(`DP26 记录 seq=${r.seq} CRC 坏`);
    if (r.kind !== 0 && r.kind !== 1) throw new Error(`DP26 seq=${r.seq} 未知 kind ${r.kind}`);
  }
  const bySeq = new Map();
  for (const r of recs) {
    const prev = bySeq.get(r.seq);
    if (prev) {
      if (!prev.raw.equals(r.raw)) throw new Error(`DP26 seq=${r.seq} 同序号不同字节：迟到副本冲突`);
      // 完全相同的重复只保留一条（wire 重发允许）。
      continue;
    }
    bySeq.set(r.seq, r);
  }
  const unique = [...bySeq.values()].sort((a, b) => a.targetOffset - b.targetOffset);
  const candidate = Buffer.alloc(targetLength, 0xff);
  let cursor = 0;
  const coverage = [];
  for (const r of unique) {
    if (r.targetOffset !== cursor) {
      throw new Error(`目标覆盖不连续：期望 @${cursor}，记录 seq=${r.seq} 从 @${r.targetOffset} 开始`);
    }
    const src = r.kind === 0 ? baseImage : literals;
    const chunk = src.subarray(r.sourceOffset, r.sourceOffset + r.length);
    if (chunk.length !== r.length) throw new Error(`seq=${r.seq} 来源区间越界`);
    chunk.copy(candidate, r.targetOffset);
    coverage.push({ seq: r.seq, target: [r.targetOffset, r.targetOffset + r.length], kind: r.kind });
    cursor += r.length;
  }
  if (cursor !== targetLength) throw new Error(`目标覆盖长度 ${cursor} != ${targetLength}（有洞）`);
  const hash = sha256(candidate);
  if (expectedSha256 && hash !== expectedSha256) {
    throw new Error(`重建候选 SHA256 ${hash} != 约定 ${expectedSha256}`);
  }
  return { candidate, sha256: hash, crc32: CRC32(candidate) >>> 0, coverage, records: unique };
}
