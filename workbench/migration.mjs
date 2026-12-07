// 旧格式校准迁移核对：原器件序列号绑定、系数有理数范围、电压/ADC 满量程换算、
// 通道互换与实际参比温点。结论只决定“旧精度能否继续用于新板”，
// 转换精度不足时只给老课台保旧成绩，绝不提前授予新测量。
import { readFileSync } from 'node:fs';
import {
  decodeFactoryArchive, legacyTemperatureMc, roundTiesAway,
} from './codec.mjs';

export const Q16_READER_ERROR_MAX_MC = 40;

// 由电压基准与 ADC 位数把新域原始码换算成旧域等价码（mV 物理量桥接）。
export function mapRawToOldDomain(rawNew, { newAdcBits, newRefMv, oldAdcBits, oldRefMv }) {
  const voltageMv = (rawNew / 2 ** newAdcBits) * newRefMv;
  return (voltageMv / oldRefMv) * 2 ** oldAdcBits;
}

// 有理系数范围核对：slope 为 uQ16 正整数，offset 在旧格式温度量程内，CRC 有效。
export function coefficientRationalCheck(rec, { legacyMaxRangeMc = 32767 } = {}) {
  const gain = rec.slopeUQ16 / 65536;
  const endpointTemps = [legacyTemperatureMc(rec, rec.rawLow), legacyTemperatureMc(rec, rec.rawHigh)];
  const issues = [];
  if (!rec.crcOk) issues.push('CRC32 坏');
  if (rec.format !== 1) issues.push(`非旧格式 format=${rec.format}`);
  if (!(rec.slopeUQ16 > 0 && rec.slopeUQ16 <= 65535)) issues.push('slope_uQ16 超出正有理数范围');
  if (Math.abs(rec.offsetMc) > legacyMaxRangeMc) issues.push('offset 超出旧格式量程');
  if (!(rec.rawLow < rec.rawHigh)) issues.push('raw 端点次序错误');
  if (endpointTemps.some((t) => Math.abs(t) > legacyMaxRangeMc * 1000)) issues.push('端点温度越出 mC 量程');
  return { ok: issues.length === 0, gain, endpointTemps, issues };
}

// 单通道跨域转换误差核对：把新测点映射回旧域后套用旧系数，与实际参比温度比较。
export function crossDomainError(rec, newPoint, domain) {
  const equiv = mapRawToOldDomain(newPoint.raw, domain);
  const predicted = legacyTemperatureMc(rec, equiv);
  const errorMc = Math.abs(predicted - newPoint.referenceMc);
  return {
    channel: rec.channel,
    newRaw: newPoint.raw,
    oldDomainEquivalentRaw: roundTiesAway(equiv),
    predictedMc: predicted,
    referenceMc: newPoint.referenceMc,
    errorMc,
    withinOldReaderError: errorMc <= Q16_READER_ERROR_MAX_MC,
    insideOldRawRange: equiv >= rec.rawLow && equiv <= rec.rawHigh,
  };
}

// 完整迁移评估。input:
// { archivePath|archiveBuf, oldUnit, targetUnit,
//   domain:{oldAdcBits,newAdcBits,voltageOldRefMv:[c0,c1],voltageNewRefMv:[c0,c1]},
//   swappedChannels:[newChForOldCh0,newChForOldCh1] 例如 [1,0] 表示新通道0接旧通道1,
//   actual: { 0:{points:[{raw,referenceMc}...]}, 1:{...} } }
export function assessMigration(input) {
  const buf = input.archiveBuf ?? readFileSync(input.archivePath);
  const oldRecords = decodeFactoryArchive(buf, { unit: input.oldUnit });
  const targetSerialMatches = Number(input.oldUnit) === Number(input.targetUnit);
  const perChannel = oldRecords.map((rec) => {
    const rational = coefficientRationalCheck(rec, input.legacyLimits ?? {});
    // 通道互换：新标签通道 ch 对应的旧记录通道由 swapped 映射给出。
    const newLabel = input.swappedChannels ? input.swappedChannels.indexOf(rec.channel) : rec.channel;
    const refs = input.domain?.voltageOldRefMv?.[rec.channel] ?? 2000;
    const newRef = input.domain?.voltageNewRefMv?.[newLabel] ?? 2500;
    const domain = {
      oldAdcBits: input.domain?.oldAdcBits ?? 12,
      newAdcBits: input.domain?.newAdcBits ?? 14,
      oldRefMv: refs,
      newRefMv: newRef,
    };
    const actualPoints = input.actual?.[newLabel]?.points ?? [];
    const cross = actualPoints.map((p) => crossDomainError(rec, p, domain));
    const maxError = cross.reduce((m, x) => Math.max(m, x.errorMc), 0);
    const conversionAccurate = cross.length > 0 && cross.every((x) => x.withinOldReaderError);
    return {
      oldChannel: rec.channel,
      newLabelChannel: newLabel,
      record: { unit: rec.unit, slopeUQ16: rec.slopeUQ16, offsetMc: rec.offsetMc, rawRange: [rec.rawLow, rec.rawHigh] },
      rational,
      crossDomain: cross,
      maxConversionErrorMc: maxError,
      conversionAccurate,
      transferableToNewBoard: targetSerialMatches && rational.ok && conversionAccurate,
    };
  });

  const anyTransferable = perChannel.some((c) => c.transferableToNewBoard);
  const reasons = [];
  if (!targetSerialMatches) reasons.push(`原校准绑定序列号 ${input.oldUnit}，目标板为 ${input.targetUnit}（序列号识别板卡，不可携带系数）`);
  if (perChannel.some((c) => !c.rational.ok)) reasons.push('存在系数有理数/CRC 无效记录');
  if (perChannel.some((c) => c.crossDomain.length && !c.conversionAccurate)) {
    reasons.push(`跨满量程/换线转换最大误差 ${Math.max(...perChannel.map((c) => c.maxConversionErrorMc))} mC，超过旧读取端 q16 界 ${Q16_READER_ERROR_MAX_MC} mC`);
  }
  if (input.swappedChannels) reasons.push(`两通道接线互换 ${JSON.stringify(input.swappedChannels)}，需按新标签重新实测`);

  const verdict = anyTransferable ? 'reuse-with-conversion' : 'preserve-old-only';
  return {
    verdict,
    targetSerialMatches,
    perChannel,
    reasons,
    action: verdict === 'preserve-old-only'
      ? '老课台按旧格式有效字节保旧成绩（原领取收据不变）；新板必须在本次真实启动代重新两点（含中点界）定标，不得提前授予新测量'
      : '可在误差界内转换复用，但仍需新板当次参比实测签收',
    oldGradePreserved: true,
    oldReceipt: input.oldReceipt ?? null,
  };
}

// 旧课台保旧成绩：从真实工厂介质读取该单元两条记录并产出可消费旧档。
export function consumeLegacyArchive(archivePath, unit, { receipt = null } = {}) {
  const recs = decodeFactoryArchive(readFileSync(archivePath), { unit });
  if (recs.length !== 2) throw new Error(`旧单元 ${unit} 工厂记录应为 2 条，实际 ${recs.length}`);
  return {
    kind: 'legacy-format1-consumable',
    unit: Number(unit),
    receipt,
    records: recs.map((r) => ({
      unit: r.unit, channel: r.channel, format: r.format,
      slopeUQ16: r.slopeUQ16, offsetMc: r.offsetMc,
      rawRange: [r.rawLow, r.rawHigh],
      endpointTemperaturesMc: [legacyTemperatureMc(r, r.rawLow), legacyTemperatureMc(r, r.rawHigh)],
      crcOk: r.crcOk,
    })),
  };
}
