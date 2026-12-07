import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Lab } from '../workbench/lab.mjs';
import { Ledger } from '../workbench/ledger.mjs';
import { startLedgerServer } from '../workbench/ledger-server.mjs';
import { recordWaveform, defaultWaveformSchedule } from '../workbench/waveform.mjs';
import { freshRoot, trackLab } from '../workbench/support.mjs';

test('波形轨迹经真实治具落盘：阶段单调、接触唯一、能量可积分', async (t) => {
  const lab = await Lab.create(freshRoot('wave-'), { unit: '708', chip: 'M4', withFixture: true });
  trackLab(t, lab);
  const schedule = defaultWaveformSchedule({ chip: 'M4-708', startAt: 120 });
  const wf = await recordWaveform(lab, schedule, { chip: 'M4-708', startAt: 120 });
  const check = wf.validate();
  assert.equal(check.ok, true, JSON.stringify(check.issues));
  assert.deepEqual(check.stages, ['contact', 'erase-sectors', 'program-pages', 'reference-measure', 'trial-boot', 'retrieve']);
  assert.ok(check.energyMj > 0);
  const state = await lab.fixtureRpc({ op: 'read' });
  assert.equal(state.holder, null, '取件后接触应断开');
  // 6 个采样 + detach 本身落一条 contact-open 观察；attach 不落观察。
  assert.equal(state.observations.length, schedule.length + 1);
  assert.equal(state.observations.at(-1).witness, 'contact-open');
  assert.ok(state.observations.slice(0, schedule.length).every((o) => o.chip === 'M4-708'));
  assert.ok(state.observations.slice(0, schedule.length).every((o) => Number.isFinite(o.mv) && Number.isFinite(o.ma)));
});

test('台账 HTTP 本地检查入口：GET 事件、POST 登记、分类快照', async (t) => {
  const root = freshRoot('ledger-http-');
  const ledger = new Ledger(root);
  ledger.record('image-installed', { bank: 'B', build: 24 });
  const { server, port } = await startLedgerServer(ledger, { port: 0, classify: () => ({ state: 'accepted' }) });
  t.after(() => new Promise((res) => server.close(res)));

  const get1 = await fetch(`http://127.0.0.1:${port}/ledger`);
  assert.equal(get1.status, 200);
  const body1 = await get1.json();
  assert.equal(body1.count, 1);
  assert.equal(body1.classification.state, 'accepted');

  const post = await fetch(`http://127.0.0.1:${port}/ledger`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'waveform-recorded', fields: { stages: 6 } }),
  });
  assert.equal(post.status, 201);
  const get2 = await (await fetch(`http://127.0.0.1:${port}/ledger`)).json();
  assert.equal(get2.count, 2);
  assert.equal(get2.events[1].kind, 'waveform-recorded');

  const notFound = await fetch(`http://127.0.0.1:${port}/other`);
  assert.equal(notFound.status, 404);
});
