// 固件更新办理：从真实闪存盘普查两区 -> 安装可重定位候选 -> 介质读回 + ROM 探针双证据
// -> EEPROM 标记生命周期 -> bootrom 当代试启动 -> alive -> accept/abort 回退。
import {
  loadPackage, checkInstallable, relocateImage, verifyInstalledImage,
  eraseSectors, BANK_BASE, BANK_RANGE,
} from './images.mjs';
import {
  encodeMarker, decodeMarker, MARKER_EEPROM_SLOT, MARKER_STATUS, canTransitionMarker,
} from './codec.mjs';

// 从实际 NOR 盘读取两个银行区域，给出非 FF 前缀/CRC 普查（不依赖任何内存状态）。
export async function surveyBanks(lab, lengths = { A: 192, B: 192 }, at = 0) {
  const out = {};
  for (const bank of ['A', 'B']) {
    const base = BANK_BASE[bank];
    const len = lengths[bank] ?? 192;
    const bytes = await lab.nor.read(base, Math.min(len, BANK_RANGE[bank][1] - base));
    let prefix = 0;
    while (prefix < bytes.length && bytes[prefix] !== 0xff) prefix++;
    const probeBoot = (await lab.probeRpc({ op: 'read' })).boot;
    const probe = await lab.probeRpc({
      op: 'inspect-bank', boot: probeBoot, at, bank, length: Math.min(192, Math.max(28, len)),
    });
    out[bank] = {
      base, bytes, nonFFPrefix: prefix,
      crcFullSlice: probe.physicalCrc ?? null,
      probe,
    };
  }
  return out;
}

// 安装镜像到指定银行（默认按 manifest 重定位）。fault/stopAfter 用于掉电/写末页演练。
export async function installImage(lab, {
  build, bank, pkg = null, relocate = true,
  fault = null, stopAfterBytes = null, at = 100,
}) {
  pkg ??= loadPackage(build, { fixturesDir: lab.opts.fixturesDir });
  // 型号以 bootrom 实际 HTTP 读回为准（ROM 进程启动参数即目标架构），而非调用方转述。
  let actualRomChip = lab.opts.chip;
  try {
    const rom = await lab.bootState();
    if (rom?.chip) actualRomChip = rom.chip;
  } catch { /* 无 bootrom 客户端时回退到 Lab 配置 */ }
  const gate = checkInstallable(pkg, { romChip: lab.opts.chip, actualRomChip, bank });
  if (!gate.ok) {
    const e = new Error(`可安装性检查未通过 build=${build} bank=${bank} rom=${actualRomChip}: ${gate.issues.join('; ')}`);
    e.issues = gate.issues;
    throw e;
  }
  const image = relocate ? relocateImage(pkg.image, pkg.manifest, bank) : Buffer.from(pkg.image);
  const address = BANK_BASE[bank];
  for (const sector of eraseSectors(image.length, { address })) {
    await lab.nor.eraseSector(sector);
  }
  let writeResult;
  if (stopAfterBytes != null) {
    const { programChunks } = await import('./images.mjs');
    const chunks = programChunks(image, { address, pageBytes: 16 });
    const done = [];
    for (const c of chunks) {
      if (c.offsetInImage + c.bytes > stopAfterBytes) break;
      const r = await lab.nor.program(c.address, c.hex);
      done.push({ address: c.address, bytes: c.bytes, resp: r });
    }
    writeResult = { completed: false, stoppedAt: stopAfterBytes, journal: done, mode: 'stop-after' };
  } else {
    writeResult = await lab.nor.writeImage(image, { address, ...(fault ? { faultAtOffset: fault.at, faultCutBytes: fault.cut } : {}) });
  }
  const actual = await lab.nor.read(address, image.length);
  const verify = verifyInstalledImage(actual, { pkg, bank, relocated: image });
  const probeBoot = (await lab.probeRpc({ op: 'read' })).boot;
  const probe = await lab.probeRpc({ op: 'inspect-bank', boot: probeBoot, at, bank, length: image.length });
  return {
    pkg, bank, image, gate, writeResult,
    actual, verify, probe,
    probeCrcMatches: probe.physicalCrc === verify.expectedCrc,
  };
}

// 接续写了一半的银行：逐页对照实际字节，只补写不一致的页（NOR 同值重写合法）。
export async function resumeImage(lab, { install }) {
  const { image, pkg, bank } = install;
  const address = BANK_BASE[bank];
  const { programChunks } = await import('./images.mjs');
  const chunks = programChunks(image, { address, pageBytes: 16 });
  const resumed = [];
  for (const c of chunks) {
    const cur = await lab.nor.read(c.address, c.bytes);
    const want = image.subarray(c.offsetInImage, c.offsetInImage + c.bytes);
    if (!cur.equals(want)) {
      const r = await lab.nor.program(c.address, c.hex);
      resumed.push({ address: c.address, bytes: c.bytes, resp: r });
    }
  }
  const actual = await lab.nor.read(address, image.length);
  const verify = verifyInstalledImage(actual, { pkg, bank, relocated: image });
  const probeBoot = (await lab.probeRpc({ op: 'read' })).boot;
  const probe = await lab.probeRpc({ op: 'inspect-bank', boot: probeBoot, at: (install.probe?.at ?? 0) + 1, bank, length: image.length });
  return { resumed, verify, probe, probeCrcMatches: probe.physicalCrc === verify.expectedCrc };
}

// 选择本次候选银行：必须是 bootrom 当前活动银行的另一区（从实际 GET 读）。
export async function chooseCandidateBank(lab) {
  const st = await lab.bootState();
  const candidate = st.active === 'A' ? 'B' : 'A';
  return { active: st.active, candidate, boot: st.boot };
}

// ---- EEPROM 启动标记（每银行独立 16B 槽 + 独立序号） ----
export async function readMarker(lab, bank) {
  const buf = await lab.eep.readAt(MARKER_EEPROM_SLOT[bank], 16);
  return { raw: buf, decoded: decodeMarker(buf) };
}

export async function readAllMarkers(lab) {
  const out = {};
  for (const bank of ['A', 'B']) {
    try { out[bank] = await readMarker(lab, bank); } catch (e) { out[bank] = { error: e.message }; }
  }
  return out;
}

// 取下一序号（每银行独立、模 65536 回卷）。无有效标记时从 1 开始。
export function nextSequence(currentDecoded) {
  if (!currentDecoded || !currentDecoded.magicOk || !currentDecoded.crcOk) return 1;
  return (currentDecoded.sequence + 1) & 0xffff;
}

export async function writeMarkerRecord(lab, bank, { format, build, imageCrc, sequence, status }) {
  const buf = encodeMarker({ bank, format, build, imageCrc: imageCrc >>> 0, sequence, status });
  await lab.eep.writeBytes(MARKER_EEPROM_SLOT[bank], buf);
  const back = await readMarker(lab, bank);
  if (!back.decoded.crcOk || back.decoded.status !== status) {
    throw new Error(`标记写回核对失败 ${bank} status=${status}`);
  }
  return back;
}

// 开启一次试启动：写 127 标记 -> bootrom load（带读回见证）-> boot-trial（ROM CRC okay）。
export async function startTrial(lab, { bank, build, format, imageCrc, sequence }) {
  const existing = await readMarker(lab, bank);
  const seq = sequence ?? nextSequence(existing.decoded);
  await writeMarkerRecord(lab, bank, { format, build, imageCrc, sequence: seq, status: MARKER_STATUS.TRIAL_PENDING });
  await lab.bootAct({ op: 'load', bank, build, format, witness: `readback-crc32:${imageCrc >>> 0}` });
  const trial = await lab.bootAct({ op: 'boot-trial', bank, build, witness: 'ROM CRC okay' });
  return { sequence: seq, bootState: trial, marker: await readMarker(lab, bank) };
}

// 当代 alive 回件（仅在双端资格满足后由办理流程发出）。
export async function reportAlive(lab, { bank, build, port = 'rom-probe', state = 'alive', witness = 'dual-course-qualified' }) {
  return lab.bootAct({ op: 'health', bank, build, port, state, witness });
}

// accept：bootrom 要求本代已有 state=alive；成功后把标记置 63。
export async function acceptTrial(lab, { bank, build, format, imageCrc, sequence }) {
  const accepted = await lab.bootAct({ op: 'accept', bank });
  const marker = await writeMarkerRecord(lab, bank, { format, build, imageCrc, sequence, status: MARKER_STATUS.ACCEPTED });
  return { bootState: accepted, marker };
}

// 回退：bootrom abort 放弃试启动（active 不变），候选标记置 31；旧校准字节不动。
export async function rollbackTrial(lab, { bank, format, build, imageCrc, sequence, reason }) {
  let abort = null;
  try { abort = await lab.bootAct({ op: 'abort' }); } catch (e) { abort = { error: e.message }; }
  let marker = null;
  try {
    marker = await writeMarkerRecord(lab, bank, { format, build, imageCrc, sequence, status: MARKER_STATUS.ROLLED_BACK });
  } catch (e) { marker = { error: e.message }; }
  return { abort, marker, reason };
}

export { canTransitionMarker };
