// 与真实设备替身通信的最小传输层：TCP 行 JSON（EEPROM/NOR/参比盒/探针/插片/治具）
// 与 HTTP JSON（bootrom / 课台），以及子进程生命周期管理。
import { spawn } from 'node:child_process';
import { connect } from 'node:net';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

export const WORKSPACE = dirname(dirname(fileURLToPath(import.meta.url)));

export function scriptPath(name) {
  return join(WORKSPACE, name);
}

export function rpcTcp(port, message, { timeoutMs = 10000 } = {}) {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1');
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(new Error(`TCP RPC timeout port=${port} op=${message?.op ?? message?.kind ?? '?'}`));
    }, timeoutMs);
    socket.on('error', (e) => { if (!settled) { settled = true; clearTimeout(timer); reject(e); } });
    socket.on('data', (chunk) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { resolve(JSON.parse(chunk.toString('utf8').split('\n', 1)[0])); }
      catch (e) { reject(new Error(`bad JSON response: ${chunk.toString('utf8').slice(0, 200)}`)); }
      socket.end();
    });
    socket.on('connect', () => {
      socket.write(JSON.stringify(message) + '\n');
      socket.end(); // 半关写侧，设备回完即关
    });
  });
}

export async function httpJson(url, { method = 'GET', body, timeoutMs = 10000 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method,
      headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
    });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text }; }
    return { status: res.status, json };
  } finally {
    clearTimeout(timer);
  }
}

// 启动一个设备脚本；端口传 0，从 stdout 首行读取实际端口。
export function spawnDevice(script, args = [], { label = script, logDir = null } = {}) {
  const child = spawn(process.execPath, [scriptPath(script), ...args.map(String)], {
    cwd: WORKSPACE,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const logs = [];
  child.stdout.on('data', (d) => logs.push(`[${label}:out] ${d}`));
  child.stderr.on('data', (d) => logs.push(`[${label}:err] ${d}`));
  const portPromise = new Promise((resolve, reject) => {
    const onData = (d) => {
      const m = d.toString().trim().match(/^\d+$/);
      if (m) {
        child.stdout.removeListener('data', onData);
        resolve(Number(m[0]));
      }
    };
    child.stdout.on('data', onData);
    child.on('exit', (code) => {
      reject(new Error(`${label} exited before port (code=${code})\n${logs.join('')}`));
    });
  });
  let stopped = false;
  const handle = {
    label,
    child,
    args: args.map(String),
    logs,
    get port() { return portPromise; },
    async ready() { return portPromise; },
    async stop({ force = false } = {}) {
      if (stopped) return;
      stopped = true;
      if (!child.killed) {
        child.kill(force ? 'SIGKILL' : 'SIGTERM');
        await once(child, 'exit').catch(() => {});
      }
    },
    async restart(nextArgs = args) {
      await handle.stop();
      return spawnDevice(script, nextArgs, { label, logDir });
    },
    logText() { return logs.join(''); },
  };
  return handle;
}

export async function waitForPort(handle) {
  return handle.ready();
}
