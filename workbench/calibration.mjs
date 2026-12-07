// 新版双通道定标办理：独立校准盒在“本次启动代”真实 read/commit，
// 再把与记录逐值相符的 24B/通道写入实际 EEPROM 槽并读回核对。
import { encodeCalSlot, decodeCalSlot, CAL_SLOT, linearFitMc, midpointErrorMc } from './codec.mjs';

// 在参比盒当前代完成一组真实测点。point: low/high/mid。
export async function acquirePoints(lab, { device, certificate, channel, points, generation }) {
  const inspect = await lab.refInspect();
  const gen = generation ?? inspect.generation;
  const out = [];
  for (const p of points) {
    const read = await lab.refRpc({
      kind: 'read', generation: gen, device: String(device), channel,
      certificate, point: p.point, raw: p.raw, reference: p.reference,
    });
    if (read.error) throw new Error(`参比 read ch${channel} ${p.point}: ${read.error}`);
    const commit = await lab.refRpc({
      kind: 'commit', generation: gen, device: String(device), channel,
      certificate, point: p.point, raw: p.raw, reference: p.reference,
      corrected: p.corrected ?? p.reference,
    });
    if (commit.error) throw new Error(`参比 commit ch${channel} ${p.point}: ${commit.error}`);
    out.push({ point: p.point, raw: p.raw, reference: p.reference, readSeq: read.seq, commitSeq: commit.seq });
  }
  return { generation: gen, device: String(device), channel, certificate, points: out };
}

// 重启独立校准盒以推进启动代（模拟“初次试启动后校准盒重启”）。
export async function restartReferenceSeat(lab) {
  await lab.restart('ref');
  return lab.refGeneration();
}

// 把两个通道的 low/high 测点编码成一个 48B 槽写入 EEPROM 指定银行槽，并真实读回解码。
export async function commitCalSlot(lab, { unit, bank, format, mount, generation, channels, fault }) {
  const slot = encodeCalSlot(channels.map((c) => ({
    format, channel: c.channel, unit: Number(unit), mount,
    lowAdc: c.lowAdc, highAdc: c.highAdc,
    lowTempMc: c.lowTempMc, highTempMc: c.highTempMc,
    generation,
  })));
  const address = CAL_SLOT[bank];
  const write = await lab.eep.writeBytes(address, slot, fault ?? {});
  const raw = await lab.eep.readAt(address, 48);
  const decoded = decodeCalSlot(raw);
  const readbackOk = decoded.every((r, i) =>
    r.crcOk && r.unit === Number(unit) && r.mount === mount && r.format === format &&
    r.generation === generation && r.channel === channels[i].channel &&
    r.lowAdc === channels[i].lowAdc && r.highAdc === channels[i].highAdc &&
    r.lowTempMc === channels[i].lowTempMc && r.highTempMc === channels[i].highTempMc);
  return { address, slotHex: slot.toString('hex'), write, rawHex: raw.toString('hex'), decoded, readbackOk };
}

// 从实际 EEPROM 读回某槽并给出可用判定（CRC + 身份字段）。
export async function readCalSlot(lab, bank) {
  const address = CAL_SLOT[bank];
  const raw = await lab.eep.readAt(address, 48);
  const decoded = decodeCalSlot(raw);
  const ok = decoded.every((r) => r.crcOk);
  return { bank, address, rawHex: raw.toString('hex'), decoded, ok };
}

// 中点误差界：用两端真测点线性拟合，核对中间验证点（容差按通道 mC）。
export function checkMidpointBounds(channels, midReadings, tolerances) {
  return channels.map((c, i) => {
    const fit = linearFitMc({ lowAdc: c.lowAdc, lowTempMc: c.lowTempMc, highAdc: c.highAdc, highTempMc: c.highTempMc });
    const mid = midReadings[i];
    const err = midpointErrorMc(fit, mid.adc, mid.refMc);
    const tol = tolerances?.[i] ?? 35;
    return { channel: c.channel, midAdc: mid.adc, midRefMc: mid.refMc, predictedMc: Math.round(fit(mid.adc)), errorMc: err, toleranceMc: tol, ok: err <= tol };
  });
}
