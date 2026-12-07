// 测试/脚本共用的小工具：临时根目录、夹具路径、独立脚本子进程。
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

export function freshRoot(prefix = 'wb-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function fixturePath(name) {
  return new URL(`../fixtures/${name}`, import.meta.url).pathname;
}

export function repoScript(name) {
  return new URL(`../${name}`, import.meta.url).pathname;
}

export async function runScript(script, args = []) {
  const c = spawn(process.execPath, [repoScript(script), ...args], { cwd: new URL('..', import.meta.url).pathname });
  const out = [];
  const err = [];
  c.stdout.on('data', (d) => out.push(d));
  c.stderr.on('data', (d) => err.push(d));
  const [code] = await once(c, 'exit');
  return { code, stdout: Buffer.concat(out).toString(), stderr: Buffer.concat(err).toString() };
}

export function trackLab(t, lab) {
  t.after(async () => { await lab.shutdown().catch(() => {}); });
  return lab;
}
