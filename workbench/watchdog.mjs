// ROM 探针看门狗 + 两个相互独立课台的当次质询闭环。
// 探针只保存物理响应；本模块负责把“同一板号/质询/窗内双端真实回读”收成资格判定，
// 并实现 rollback-watchdog.json 的时间规则（首次期限、最小间隔、双独立端）。

export async function openWatchdog(lab, { challenge, boardToken, window, at }) {
  const boot = (await lab.probeRpc({ op: 'read' })).boot;
  const r = await lab.probeRpc({ op: 'watchdog', boot, at, window, challenge, boardToken });
  if (r.error) throw new Error('watchdog open: ' + r.error);
  return r;
}

export async function probeKick(lab, { challenge, boardToken, actualSide, at }) {
  const boot = (await lab.probeRpc({ op: 'read' })).boot;
  return lab.probeRpc({ op: 'kick', boot, at, challenge, boardToken, actualSide });
}

export async function finalizeWatchdog(lab, { challenge, at }) {
  const boot = (await lab.probeRpc({ op: 'read' })).boot;
  const r = await lab.probeRpc({ op: 'final', boot, at, challenge });
  if (r.error) throw new Error('watchdog final: ' + r.error);
  const state = await lab.probeRpc({ op: 'read' });
  const rec = state.history?.filter((h) => h.watchdog).at(-1);
  return { final: r, record: rec ?? null, state };
}

// 纯判定：从探针保存的物理踢回记录评估双端资格与时间规则。
export function evaluateWatchdog(publishOrRecord, { strictTiming = null } = {}) {
  const wd = publishOrRecord?.watchdog ?? publishOrRecord;
  const kicks = (wd?.kicks ?? []).slice().sort((a, b) => a.at - b.at);
  const sides = [...new Set(kicks.map((k) => k.actualSide))];
  const result = {
    challenge: wd?.challenge ?? null,
    boardToken: wd?.boardToken ?? null,
    expires: wd?.expires ?? null,
    window: wd?.window ?? null,
    kicks,
    distinctSides: sides,
    twoDistinctEnds: sides.includes('reference-seat') && sides.includes('legacy-reader') && sides.length >= 2,
    timing: { firstRelativeMs: null, gaps: [], firstDeadlineOk: true, minGapOk: true },
    ok: false,
    reasons: [],
  };
  if (kicks.length === 0) result.reasons.push('没有任何成功踢回');
  if (!result.twoDistinctEnds) result.reasons.push(`独立端不足：${sides.join(',') || '无'}（需 reference-seat 与 legacy-reader）`);
  if (strictTiming && kicks.length) {
    const openAt = (wd.expires ?? 0) - (wd.window ?? 0);
    const firstRel = kicks[0].at - openAt;
    result.timing.firstRelativeMs = firstRel;
    result.timing.firstDeadlineOk = firstRel <= strictTiming.firstDeadlineMs;
    for (let i = 1; i < kicks.length; i++) result.timing.gaps.push(kicks[i].at - kicks[i - 1].at);
    result.timing.minGapOk = result.timing.gaps.every((g) => g >= strictTiming.minGapMs);
    if (!result.timing.firstDeadlineOk) result.reasons.push(`首次踢回相对 ${firstRel}ms 超过期限 ${strictTiming.firstDeadlineMs}ms`);
    if (!result.timing.minGapOk) result.reasons.push('两次踢回间隔小于最小间隔');
  }
  result.inWindow = kicks.every((k) => k.at < (wd?.expires ?? Infinity));
  if (!result.inWindow) result.reasons.push('存在窗外踢回');
  result.ok = result.twoDistinctEnds && result.timing.firstDeadlineOk && result.timing.minGapOk && result.inWindow;
  return result;
}

// 完整办理一次双端试用：先让课台按各自真实介质出独立回读并 POST，再由探针踢回，最后关窗。
// end.course 为 /course 体中除 challenge/boardToken/at 外的字段。
export async function runDualEndTrial(lab, spec) {
  const tlAt = spec.openAt;
  await openWatchdog(lab, { challenge: spec.challenge, boardToken: spec.boardToken, window: spec.window, at: tlAt });
  const endResults = [];
  // 按事件时刻顺序办理，保证探针设备的 at 时钟单调；两个端彼此独立。
  const orderedEnds = spec.ends.slice().sort((a, b) => a.at - b.at);
  for (const end of orderedEnds) {
    const confirm = await lab.courseConfirm(end.side, {
      unit: end.course.unit,
      calSlot: end.course.calSlot,
      format: end.course.format,
      mount: end.course.mount,
      certificate: end.course.certificate,
      ...(end.course.oldUnit !== undefined ? { oldUnit: end.course.oldUnit } : {}),
      challenge: spec.challenge,
      boardToken: spec.boardToken,
      at: end.at,
    });
    const kick = await probeKick(lab, {
      challenge: spec.challenge, boardToken: spec.boardToken, actualSide: end.side, at: end.at,
    });
    endResults.push({ side: end.side, at: end.at, courseBoot: confirm.boot, confirmed: true, kick });
  }
  const finalized = await finalizeWatchdog(lab, { challenge: spec.challenge, at: spec.finalAt });
  const gate = evaluateWatchdog(finalized.record?.watchdog ?? finalized.record, { strictTiming: spec.strictTiming ?? null });
  return { gate, ends: endResults, probeRecord: finalized.record, probeState: finalized.state };
}
