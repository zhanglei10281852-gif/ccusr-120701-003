import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runScript, freshRoot } from '../workbench/support.mjs';

test('CLI check：全部素材与契约校验通过', async () => {
  const r = await runScript('bin/workbench.mjs', ['check']);
  assert.equal(r.code, 0, r.stderr);
  const report = JSON.parse(r.stdout);
  assert.equal(report.ok, true);
  assert.equal(report.patch26.ok, true);
  assert.equal(report.packages.length, 8);
});

test('CLI plan：可指定优先对象 M0-609 并给出保全结论', async () => {
  const r = await runScript('bin/workbench.mjs', ['plan', '--priority', 'M0-609']);
  assert.equal(r.code, 0, r.stderr);
  const plan = JSON.parse(r.stdout);
  assert.equal(plan.selected.assignment.board, 'M0-609');
  assert.deepEqual(plan.preserved.map((p) => p.assignment.board), ['M4-431']);
  assert.equal(plan.canCompleteBoth, false);
});

test('CLI demo migration708：可执行更新在临时盘上完整办结并写出 report', async () => {
  const root = freshRoot('cli-demo-');
  const r = await runScript('bin/workbench.mjs', ['demo', 'migration708', '--root', root]);
  assert.equal(r.code, 0, `stdout=${r.stdout}\nstderr=${r.stderr}`);
  const out = JSON.parse(r.stdout);
  assert.equal(out.ok, true);
  assert.equal(out.active, 'B');
  assert.equal(out.generation, 9);
  const report = JSON.parse(readFileSync(`${root}/report.json`, 'utf8'));
  assert.equal(report.ok, true);
  assert.ok(readFileSync(`${root}/ledger.jsonl`, 'utf8').includes('version-accepted'));
});
