// 通用“版本接替”办理：可安装对象检查 -> 真实写入/读回 -> 独立参比当次实测 ->
// EEPROM 新槽 -> 标记与试启动 -> 双课台当次质询 -> 探针看门狗 -> alive -> accept。
// 任一门槛不满足都返回 ok:false 并执行真实回退，绝不只改版本号。
import { join } from 'node:path';
import { Ledger, QUALIFICATION } from './ledger.mjs';
import { Timeline } from './clock.mjs';
import { loadPackage, FIXTURES } from './images.mjs';
import { CAL_SLOT } from './codec.mjs';
import {
  chooseCandidateBank, installImage, startTrial, reportAlive, acceptTrial, rollbackTrial, readMarker,
} from './update.mjs';
import { acquirePoints, commitCalSlot, checkMidpointBounds } from './calibration.mjs';
import { runDualEndTrial } from './watchdog.mjs';
import { consumeLegacyArchive } from './migration.mjs';

export async function commissionBoard(lab, spec) {
  const ledger = spec.ledger ?? new Ledger(lab.root);
  const tl = spec.timeline ?? new Timeline(spec.startAt ?? 1000);
  const result = { ok: false, stages: {} };
  const archivePath = spec.archivePath ?? join(lab.opts.fixturesDir || FIXTURES, 'factory-cal.bin');

  try {
    // 1) 选择非活动银行（从真实 bootrom 读当前采用区）。
    const chosen = spec.bank ? { active: spec.activeBank ?? null, candidate: spec.bank, boot: null } : await chooseCandidateBank(lab);
    const bank = chosen.candidate;
    result.bank = bank; result.activeBank = chosen.active;

    // 2) 镜像检查 + 写入 + 双证据读回。
    const pkg = spec.pkg ?? loadPackage(spec.build, { fixturesDir: lab.opts.fixturesDir });
    const install = spec.install === false ? null : await installImage(lab, {
      build: spec.build, bank, pkg,
      at: tl.advance(5),
      ...(spec.installFault ? { fault: spec.installFault } : {}),
      ...(spec.stopAfterBytes != null ? { stopAfterBytes: spec.stopAfterBytes } : {}),
    });
    result.stages.install = install ? {
      verifyOk: install.verify.ok,
      probeCrcMatches: install.probeCrcMatches,
      writeCompleted: install.writeResult.completed !== false,
      physicalCrc: install.verify.physicalCrc,
      expectedCrc: install.verify.expectedCrc,
    } : { skipped: true };
    if (install && (!install.verify.ok || !install.probeCrcMatches)) {
      throw new Error('安装后读回/ROM 探针证据不一致');
    }
    if (install && install.writeResult.completed === false) {
      ledger.record('image-write-incomplete', { bank, build: spec.build, stoppedAt: install.writeResult.stoppedAt, at: tl.t });
      result.reason = 'image-write-incomplete';
      return result;
    }
    const imageCrc = install ? install.verify.expectedCrc : spec.imageCrc ?? pkg?.manifest?.crc32 ?? 0;
    ledger.record('image-installed', {
      at: tl.t, bank, build: spec.build, target: pkg.manifest.target, format: spec.format,
      sourceSha256: pkg.sourceSha256, sourceCrc32: pkg.sourceCrc32,
      installedCrc32: imageCrc, probePhysicalCrc: install?.probe?.physicalCrc ?? null,
    });

    // 3) 独立校准盒在当前启动代对两个通道做 low/high（可选 mid）真实测量与提交。
    const cert = spec.certificate;
    const measuredChannels = [];
    for (const c of spec.channels) {
      const points = [
        { point: 'low', raw: c.lowAdc, reference: c.lowTempMc },
        { point: 'high', raw: c.highAdc, reference: c.highTempMc },
      ];
      if (c.mid) points.push({ point: 'mid', raw: c.mid.adc, reference: c.mid.refMc });
      const acq = await acquirePoints(lab, {
        device: spec.unit, certificate: cert, channel: c.channel, points,
        ...(spec.referenceGeneration != null ? { generation: spec.referenceGeneration } : {}),
      });
      measuredChannels.push({ ...c, generation: acq.generation });
      result.stages[`ref-ch${c.channel}`] = acq;
    }
    const generation = measuredChannels[0].generation;
    result.generation = generation;

    // 4) 中间点误差界（第一次真测点之外的中间点）。
    if (spec.midTolerances || measuredChannels.some((c) => c.mid)) {
      const mids = measuredChannels.map((c) => c.mid ? { adc: c.mid.adc, refMc: c.mid.refMc } : { adc: 0, refMc: 0 });
      const bounds = checkMidpointBounds(
        measuredChannels.map((c) => ({ channel: c.channel, lowAdc: c.lowAdc, lowTempMc: c.lowTempMc, highAdc: c.highAdc, highTempMc: c.highTempMc })),
        mids, spec.midTolerances,
      );
      result.midpointBounds = bounds;
      if (!bounds.every((b) => b.ok)) throw new Error('中间点误差界未满足: ' + JSON.stringify(bounds));
      ledger.record('midpoint-bounds-ok', { at: tl.t, bounds });
    }

    // 5) 写入 EEPROM 新槽并读回逐值核对。
    const slot = await commitCalSlot(lab, {
      unit: spec.unit, bank, format: spec.format, mount: spec.mount, generation,
      channels: measuredChannels, ...(spec.eepFault ? { fault: spec.eepFault } : {}),
    });
    result.stages.calSlot = { address: slot.address, readbackOk: slot.readbackOk };
    if (!slot.readbackOk) throw new Error('EEPROM 新校准槽读回核对失败');
    ledger.record('calibration-committed', {
      at: tl.t, unit: Number(spec.unit), bank, slot: slot.address, format: spec.format, mount: spec.mount,
      generation, certificate: cert, channels: spec.channels.map((c) => c.channel),
    });

    // 6) 标记 127 + bootrom 当代试启动。
    const existingMarker = await readMarker(lab, bank);
    const seq = spec.markerSequence ?? (existingMarker.decoded.magicOk && existingMarker.decoded.crcOk
      ? (existingMarker.decoded.sequence + 1) & 0xffff : 1);
    const trial = await startTrial(lab, { bank, build: spec.build, format: spec.format, imageCrc, sequence: seq });
    result.sequence = seq; result.bootGeneration = trial.bootState.boot;
    ledger.record('trial-started', { at: tl.t, unit: Number(spec.unit), bank, build: spec.build, boot: trial.bootState.boot, sequence: seq });

    // 7) 两个独立课台在同一质询/板号/窗内出真实回读，探针踢回并关窗。
    const window = spec.window ?? 28;
    const openAt = spec.openAt ?? tl.advance(window);
    const refAt = spec.endAts?.reference ?? openAt + 12;
    const legAt = spec.endAts?.legacy ?? openAt + 18;
    const finalAt = spec.finalAt ?? openAt + window;
    const trialSpec = {
      challenge: spec.challenge, boardToken: spec.boardToken, window, openAt, finalAt,
      strictTiming: spec.strictTiming ?? null,
      ends: [
        {
          side: 'reference-seat', at: refAt,
          course: { unit: Number(spec.unit), calSlot: CAL_SLOT[bank], format: spec.format, mount: spec.mount, certificate: cert },
        },
        {
          side: 'legacy-reader', at: legAt,
          course: {
            unit: Number(spec.unit), calSlot: CAL_SLOT[bank], format: spec.format, mount: spec.mount, certificate: cert,
            oldUnit: spec.oldUnit ?? spec.legacyOldUnit ?? 431,
          },
        },
      ],
    };
    if (spec.skipLegacyEnd) trialSpec.ends = trialSpec.ends.filter((e) => e.side !== 'legacy-reader');
    const dual = await runDualEndTrial(lab, trialSpec);
    result.dual = { gate: dual.gate, ends: dual.ends.map((e) => ({ side: e.side, at: e.at, courseBoot: e.courseBoot, kickError: e.kick.error ?? null })) };
    ledger.record('dual-trial-result', {
      at: finalAt, challenge: spec.challenge, boardToken: spec.boardToken,
      ok: dual.gate.ok, reasons: dual.gate.reasons, kicks: dual.gate.kicks, timing: dual.gate.timing,
    });
    if (!dual.gate.ok) {
      const rb = await rollbackTrial(lab, {
        bank, format: spec.format, build: spec.build, imageCrc, sequence: seq,
        reason: dual.gate.reasons.join('; ') || 'dual-end gate failed',
      });
      ledger.record('trial-rolled-back', { at: finalAt, bank, build: spec.build, sequence: seq, reason: dual.gate.reasons.join('; '), marker: rb.marker?.decoded?.status ?? null });
      result.reason = 'dual-evidence-failed';
      result.rollback = rb;
      return result;
    }

    // 8) 当代 alive 回件 -> accept -> 标记 63。
    await reportAlive(lab, { bank, build: spec.build, witness: `${spec.challenge}:dual-qualified` });
    const accepted = await acceptTrial(lab, { bank, build: spec.build, format: spec.format, imageCrc, sequence: seq });
    result.accepted = accepted.bootState;
    ledger.record('version-accepted', {
      at: tl.t, unit: Number(spec.unit), bank, build: spec.build, format: spec.format,
      boot: accepted.bootState.boot, sequence: seq, challenge: spec.challenge, boardToken: spec.boardToken,
      certificate: cert, qualification: QUALIFICATION.ACCEPTED,
    });

    // 9) 两版可消费记录：新格式双通道记录 + 旧工厂原格式（旧课台实际领取）。
    const newConsumable = {
      kind: `new-format${spec.format}-consumable`,
      unit: Number(spec.unit), boardToken: spec.boardToken, mount: spec.mount,
      build: spec.build, format: spec.format, bank, generation, certificate: cert,
      records: slot.decoded.map((r) => ({ ...r })),
    };
    let legacyConsumable = null;
    if (spec.oldUnit) {
      legacyConsumable = consumeLegacyArchive(archivePath, spec.oldUnit, { receipt: spec.oldReceipt ?? null });
      ledger.record('legacy-course-preserved', { at: tl.t, oldUnit: spec.oldUnit, receipt: spec.oldReceipt ?? null, archivePath });
    }
    result.consumables = { new: newConsumable, legacy: legacyConsumable };
    result.ok = true;
    return result;
  } catch (e) {
    ledger.record('commission-error', { at: tl.t, error: e.message, stack: e.stack?.split('\n').slice(0, 4).join(' | ') });
    throw e;
  }
}
