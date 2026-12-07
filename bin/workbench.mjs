#!/usr/bin/env node
// 节能教学展台 · 固件更新与双格式校准迁移工作台（零第三方依赖，Node 22+）。
//   node bin/workbench.mjs check                 校验全部素材与编解码契约（本地检查入口）
//   node bin/workbench.mjs plan [--priority M4-431|M0-609]
//   node bin/workbench.mjs demo migration708 [--root DIR]
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  loadPackage, checkInstallable, loadPatchMaterials, reconstructPatch26, parseStripRecord,
} from '../workbench/images.mjs';
import {
  decodeFactoryArchive, encodeMarker, decodeMarker, crc16Ccitt,
} from '../workbench/codec.mjs';
import { Lab } from '../workbench/lab.mjs';
import { Ledger } from '../workbench/ledger.mjs';
import { runMigration708 } from '../workbench/scenarios.mjs';
import { planAllocation } from '../workbench/allocation.mjs';
import { startLedgerServer } from '../workbench/ledger-server.mjs';

function parseArgs(argv) {
  const [cmd, ...rest] = argv;
  const flags = {};
  const positionals = [];
  for (let i = 0; i < rest.length; i++) {
    if (rest[i].startsWith('--')) flags[rest[i].slice(2)] = rest[++i];
    else positionals.push(rest[i]);
  }
  return { cmd, positionals, flags };
}

function checkAll() {
  const report = { ok: true, packages: [], patch26: null, factory: {}, markers: null };
  for (const build of [22, 23, 24, 25]) {
    const pkg = loadPackage(build);
    const target = pkg.manifest.target;
    for (const bank of ['A', 'B']) {
      const chk = checkInstallable(pkg, { romChip: target, bank });
      report.packages.push({ build, target, bank, length: pkg.image.length, sourceCrc32: pkg.sourceCrc32, ok: chk.ok, issues: chk.issues });
      if (!chk.ok) report.ok = false;
    }
  }
  const mats = loadPatchMaterials();
  const base25 = loadPackage(25);
  const recs = [];
  for (let i = 0; i < mats.deltas.length; i += 20) recs.push(parseStripRecord(mats.deltas.subarray(i, i + 20)));
  const rebuilt = reconstructPatch26(recs, {
    baseImage: base25.image, literals: mats.literals, targetLength: mats.service.target_length,
    expectedSha256: mats.service.target_sha256_before_link,
  });
  report.patch26 = { sha256: rebuilt.sha256, crc32: rebuilt.crc32, coverage: rebuilt.coverage.length, ok: rebuilt.sha256 === mats.service.target_sha256_before_link };
  if (!report.patch26.ok) report.ok = false;
  const cal = readFileSync(new URL('../fixtures/factory-cal.bin', import.meta.url));
  for (const unit of [431, 609]) {
    const recs2 = decodeFactoryArchive(cal, { unit });
    report.factory[unit] = recs2.map((r) => ({ channel: r.channel, slope: r.slopeUQ16, offset: r.offsetMc, raw: [r.rawLow, r.rawHigh], crcOk: r.crcOk }));
    if (recs2.length !== 2 || !recs2.every((r) => r.crcOk)) report.ok = false;
  }
  const m = encodeMarker({ bank: 'B', format: 3, build: 24, imageCrc: 1174793, sequence: 65535, status: 63 });
  const dm = decodeMarker(m);
  report.markers = { roundtripOk: dm.crcOk && dm.status === 63 && dm.sequence === 65535 && dm.bank === 'B', crc16Self: crc16Ccitt(Buffer.from([1, 2, 3])) };
  if (!report.markers.roundtripOk) report.ok = false;
  return report;
}

async function demoMigration708(root) {
  mkdirSync(root, { recursive: true });
  const lab = await Lab.create(root, { unit: '708', chip: 'M4' });
  try {
    const { result, ledger } = await runMigration708(lab, { root });
    ledger.writeReport({ scenario: 'migration708', ok: result.ok, result });
    console.log(JSON.stringify({
      ok: result.ok, root, bank: result.bank, generation: result.generation, sequence: result.sequence,
      gateOk: result.dual?.gate?.ok, active: result.accepted?.active, report: join(root, 'report.json'),
    }, null, 2));
    if (!result.ok) process.exitCode = 1;
    return result;
  } finally {
    await lab.shutdown();
  }
}

function showPlan(priority) {
  const classes = JSON.parse(readFileSync(new URL('../fixtures/factory-and-classes.json', import.meta.url), 'utf8'));
  const assignments = [
    {
      board: classes.class_A.board, chip: 'M4', build: classes.class_A.package_build, format: 2,
      course: classes.class_A.new_full_class, newFullClass: classes.class_A.new_full_class,
      oldReceipt: classes.class_A.already_measured,
      confirmation: { device: 'M4-431', course: classes.class_A.new_full_class, confirmedBy: 'class-A 设备+课方', at: 545 },
    },
    {
      board: classes.class_B.board, chip: 'M0', build: classes.class_B.package_build, format: 2,
      course: classes.class_B.new_full_class, newFullClass: classes.class_B.new_full_class,
      oldReceipt: classes.class_B.already_measured,
      confirmation: { device: 'M0-609', course: classes.class_B.new_full_class, confirmedBy: 'class-B 设备+课方', at: 550 },
    },
  ];
  const plan = planAllocation(assignments, { priorityBoard: priority ?? 'M4-431' });
  console.log(JSON.stringify(plan, null, 2));
  return plan;
}

const { cmd, positionals, flags } = parseArgs(process.argv.slice(2));
if (cmd === 'check') {
  const report = checkAll();
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.ok ? 0 : 1);
} else if (cmd === 'plan') {
  showPlan(flags.priority);
} else if (cmd === 'demo' && positionals[0] === 'migration708') {
  const root = flags.root ?? join(process.cwd(), 'local-state', 'migration708');
  await demoMigration708(root);
} else if (cmd === 'ledger') {
  const root = flags.root ?? join(process.cwd(), 'local-state', 'ledger');
  mkdirSync(root, { recursive: true });
  const ledger = new Ledger(root);
  const { port } = await startLedgerServer(ledger, { port: Number(flags.port ?? 0) });
  console.log(JSON.stringify({ ledger: join(root, 'ledger.jsonl'), url: `http://127.0.0.1:${port}/ledger` }));
} else {
  console.log('用法: node bin/workbench.mjs [check|plan [--priority M4-431|M0-609]|demo migration708 [--root DIR]|ledger [--root DIR] [--port N]]');
  process.exit(2);
}
