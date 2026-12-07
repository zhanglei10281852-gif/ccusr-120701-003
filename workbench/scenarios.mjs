// 可重复办理的命名场景（CLI 与测试共用同一条真实办理路径）。
import { Ledger } from './ledger.mjs';
import { Timeline } from './clock.mjs';
import { commissionBoard } from './commission.mjs';
import { restartReferenceSeat } from './calibration.mjs';

// M4-708 迁移接替（fixtures/factory-and-classes.json m4_next + independent-calibration）。
// 参比盒经重启到达 generation 9；使用夹具给出的两个新通道、两个温点与 cal-Y99 证书。
export async function runMigration708(lab, { ledger = null, root = lab.root } = {}) {
  const lg = ledger ?? new Ledger(root);
  await restartReferenceSeat(lab); // 初始 g1 -> g2
  for (let i = 0; i < 7; i++) await lab.restart('ref'); // -> g9
  const generation = await lab.refGeneration();
  if (generation !== 9) throw new Error(`M4-708 场景要求参比代 9，实际 ${generation}`);
  const tl = new Timeline(1690);
  const result = await commissionBoard(lab, {
    ledger: lg, timeline: tl,
    build: 24, format: 3, unit: 708, mount: 205,
    certificate: 'cal-Y99', oldUnit: 431, oldReceipt: 'old-A-5',
    challenge: 'round708', boardToken: 'M4-708/new-24',
    window: 60, openAt: 1740, finalAt: 1800, strictTiming: null,
    endAts: { reference: 1784, legacy: 1780 },
    channels: [
      { channel: 0, lowAdc: 2560, highAdc: 6040, lowTempMc: 12000, highTempMc: 29200 },
      { channel: 1, lowAdc: 2600, highAdc: 6250, lowTempMc: 12000, highTempMc: 30000 },
    ],
  });
  return { result, ledger: lg, generation };
}
