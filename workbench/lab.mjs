// Lab：在临时/指定根目录下配齐整套虚拟板设备（NOR、EEPROM、独立参比盒、
// 两个课台、ROM 探针、bootrom、共用治具、两槽插片），全部走真实 TCP/HTTP 端口。
import { mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnDevice, rpcTcp, httpJson, WORKSPACE } from './rpc.mjs';
import { FIXTURES } from './images.mjs';

const DEVICE_SCRIPTS = {
  boot: 'bootrom.mjs',
  nor: 'flash-chip.mjs',
  eep: 'cal-eeprom.mjs',
  ref: 'calibration-seat.mjs',
  courseRef: 'course-hardware.mjs',
  courseLeg: 'course-hardware.mjs',
  probe: 'rom-probe.mjs',
  fixture: 'programmer-fixture.mjs',
  strip: 'fragment-strip.mjs',
};

export class NorDriver {
  constructor(lab) { this.lab = lab; this.t = 0; this.boot = null; }
  rpc(x) { return rpcTcp(this.lab.ports.nor, x); }
  async status() { const r = await this.rpc({ op: 'status' }); this.boot = r.boot ?? this.boot; return r; }
  async ensureBoot() { if (this.boot == null) await this.status(); return this.boot; }
  async advance(step = 40) {
    this.t += step;
    const r = await this.rpc({ op: 'tick', boot: await this.ensureBoot(), to: this.t });
    if (r?.error) throw new Error('NOR tick: ' + r.error);
    return r;
  }
  async read(address, length) {
    const r = await this.rpc({ op: 'read', address, length });
    if (r.error) throw new Error('NOR read: ' + r.error);
    return Buffer.from(r.hex, 'hex');
  }
  async eraseSector(address, { cutAfter } = {}) {
    await this.advance();
    const r = await this.rpc({ op: 'erase', boot: await this.ensureBoot(), address, ...(cutAfter !== undefined ? { cut_after: cutAfter } : {}) });
    if (r.error) throw new Error('NOR erase@' + address + ': ' + r.error);
    return r;
  }
  async program(address, hex, { cutAfter } = {}) {
    await this.advance();
    const r = await this.rpc({ op: 'program', boot: await this.ensureBoot(), address, hex, ...(cutAfter !== undefined ? { cut_after: cutAfter } : {}) });
    if (r.error) throw new Error('NOR program@' + address + ': ' + r.error);
    return r;
  }
  // 按 16B 页块写入整镜像；fault 可在指定镜像字节偏移处用 cut_after 制造物理短写。
  async writeImage(image, { address = 0, faultAtOffset = null, faultCutBytes = 0 } = {}) {
    const { programChunks } = await import('./images.mjs');
    const chunks = programChunks(image, { address, pageBytes: 16 });
    const journal = [];
    for (const c of chunks) {
      let cutAfter;
      if (faultAtOffset != null && c.offsetInImage <= faultAtOffset && faultAtOffset < c.offsetInImage + c.bytes) {
        cutAfter = Math.max(0, faultCutBytes || (faultAtOffset - c.offsetInImage + 1));
      }
      const r = await this.program(c.address, c.hex, cutAfter !== undefined ? { cutAfter } : {});
      journal.push({ address: c.address, bytes: c.bytes, cutAfter: cutAfter ?? c.bytes, resp: r });
      if (cutAfter !== undefined && cutAfter < c.bytes) {
        return { completed: false, journal, stoppedAt: c.address, writtenInPage: cutAfter };
      }
    }
    return { completed: true, journal };
  }
}

export class EepDriver {
  constructor(lab, unit) { this.lab = lab; this.unit = String(unit); this.tick = 0; this.boot = null; }
  rpc(x) { return rpcTcp(this.lab.ports.eep, x); }
  async inspect() { const r = await this.rpc({ op: 'inspect' }); this.boot = r.boot ?? this.boot; return r; }
  async ensureBoot() { if (this.boot == null) await this.inspect(); return this.boot; }
  async tickAdvance(step = 10) {
    this.tick += step;
    return this.rpc({ op: 'tick', boot: await this.ensureBoot(), to: this.tick });
  }
  async seek(address) { const r = await this.rpc({ op: 'seek', boot: await this.ensureBoot(), address }); if (r.error) throw new Error('EEP seek: ' + r.error); return r; }
  async readAt(address, n) {
    await this.seek(address);
    const r = await this.rpc({ op: 'read', boot: await this.ensureBoot(), n });
    if (r.error) throw new Error('EEP read: ' + r.error);
    return Buffer.from(r.hex, 'hex');
  }
  async writeChunk(address, buf, { cutAfter } = {}) {
    if (buf.length > 8) throw new Error('EEP 单写最多 8 字节');
    await this.tickAdvance();
    await this.seek(address);
    const r = await this.rpc({ op: 'write', boot: await this.ensureBoot(), hex: Buffer.from(buf).toString('hex'), ...(cutAfter !== undefined ? { cut_after: cutAfter } : {}) });
    if (r.error) throw new Error('EEP write@' + address + ': ' + r.error);
    return r;
  }
  // 在任意地址写连续字节：拆成不跨 8B 页的块；faultAt 可制造页内短写。
  async writeBytes(address, data, { faultAt = null, faultPhysicalN = null } = {}) {
    const out = [];
    let pos = 0;
    while (pos < data.length) {
      const addr = address + pos;
      const pageStart = Math.floor(addr / 8) * 8;
      const room = pageStart + 8 - addr;
      const n = Math.min(room, data.length - pos);
      const chunk = data.subarray(pos, pos + n);
      let cut;
      if (faultAt != null && address + pos <= faultAt && faultAt < address + pos + n) {
        cut = faultPhysicalN ?? (faultAt - (address + pos) + 1);
      }
      const r = await this.writeChunk(addr, chunk, cut != null ? { cutAfter: Math.min(cut, chunk.length) } : {});
      out.push({ addr, n: chunk.length, cut: cut ?? chunk.length });
      if (cut != null && cut < chunk.length) return { completed: false, writes: out, stoppedAt: addr, physicalN: cut };
      pos += n;
    }
    return { completed: true, writes: out };
  }
}

export class Lab {
  constructor(root, opts = {}) {
    this.root = root;
    this.opts = { unit: '708', chip: 'M4', fixturesDir: FIXTURES, ...opts };
    this.ports = {};
    this.handles = {};
    this.paths = {
      nor: join(root, 'nor.json'),
      eep: join(root, 'eeprom.json'),
      refLog: join(root, 'reference.jsonl'),
      courseRef: join(root, 'course-ref.json'),
      courseLeg: join(root, 'course-legacy.json'),
      probe: join(root, 'probe.json'),
      boot: join(root, 'bootrom.json'),
      fixture: join(root, 'fixture.json'),
      strip: join(root, 'strip.json'),
    };
    this.nor = new NorDriver(this);
    this.eep = new EepDriver(this, this.opts.unit);
  }

  static async create(root, opts = {}) {
    mkdirSync(root, { recursive: true });
    const lab = new Lab(root, opts);
    if (opts.seed) for (const [name, obj] of Object.entries(opts.seed)) {
      const p = lab.paths[name] ?? (name.endsWith('.jsonl') ? lab.paths.refLog : join(root, name));
      if (name === 'refLog') writeFileSync(p, typeof obj === 'string' ? obj : obj.map((r) => JSON.stringify(r)).join('\n') + '\n');
      else writeFileSync(p, JSON.stringify(obj));
    }
    await lab.start();
    return lab;
  }

  async start() {
    const f = this.opts.fixturesDir;
    const args = {
      boot: [this.opts.chip, '0', this.paths.boot],
      nor: ['0', this.paths.nor],
      eep: [String(this.opts.unit), '0', this.paths.eep],
      ref: ['reference', '0', this.paths.refLog],
      courseRef: ['reference-seat', '0', this.paths.courseRef, this.paths.eep, this.paths.refLog, join(f, 'factory-cal.bin')],
      courseLeg: ['legacy-reader', '0', this.paths.courseLeg, this.paths.eep, this.paths.refLog, join(f, 'factory-cal.bin')],
      probe: [String(this.opts.unit), '0', this.paths.probe, this.paths.nor, this.paths.courseRef, this.paths.courseLeg],
    };
    if (this.opts.withFixture) args.fixture = ['0', this.paths.fixture];
    if (this.opts.withStrip) args.strip = ['0', this.paths.strip];
    for (const [name, a] of Object.entries(args)) {
      const h = spawnDevice(DEVICE_SCRIPTS[name], a, { label: name });
      this.handles[name] = h;
      this.ports[name] = await h.ready();
    }
    return this;
  }

  async restart(name) {
    const old = this.handles[name];
    const args = old ? old.args : null;
    await old?.stop();
    const h = spawnDevice(DEVICE_SCRIPTS[name], args ?? [], { label: name });
    this.handles[name] = h;
    this.ports[name] = await h.ready();
    if (name === 'nor') this.nor = new NorDriver(this);
    if (name === 'eep') this.eep = new EepDriver(this, this.opts.unit);
    return h;
  }

  async shutdown() {
    await Promise.all(Object.values(this.handles).map((h) => h.stop().catch(() => {})));
  }

  // ---- bootrom (HTTP) ----
  bootUrl() { return `http://127.0.0.1:${this.ports.boot}/boot`; }
  async bootState() { const r = await httpJson(this.bootUrl()); if (r.status !== 200) throw new Error('boot GET ' + r.status); return r.json; }
  async bootSend(body) { return httpJson(this.bootUrl(), { method: 'POST', body }); }
  async bootAct(body) {
    const state = await this.bootState();
    const r = await this.bootSend({ boot: state.boot, ...body });
    if (r.status !== 200) {
      const e = new Error(`bootrom ${body.op} 被拒 ${r.status}: ${JSON.stringify(r.json)}`);
      e.response = r.json; e.status = r.status;
      throw e;
    }
    return r.json;
  }

  // ---- calibration reference seat (TCP JSONL log) ----
  refRpc(x) { return rpcTcp(this.ports.ref, x); }
  async refInspect() { return this.refRpc({ kind: 'inspect' }); }
  async refGeneration() { return (await this.refInspect()).generation; }

  // ---- course stations (HTTP /course) ----
  courseUrl(side) { return `http://127.0.0.1:${this.ports[side === 'reference-seat' ? 'courseRef' : 'courseLeg']}/course`; }
  async courseState(side) { const r = await httpJson(this.courseUrl(side)); return r.json; }
  async courseConfirm(side, body) {
    const state = await this.courseState(side);
    const r = await httpJson(this.courseUrl(side), { method: 'POST', body: { boot: state.boot, ...body } });
    if (r.status !== 200) throw new Error(`课台 ${side} 确认被拒 ${r.status}: ${JSON.stringify(r.json)}`);
    return r.json;
  }

  // ---- ROM probe (TCP) ----
  probeRpc(x) { return rpcTcp(this.ports.probe, x); }
  async probeBoot() { const s = await this.probeRpc({ op: 'read' }); return s.boot; }

  // ---- shared programmer fixture (TCP) ----
  fixtureRpc(x) { return rpcTcp(this.ports.fixture, x); }

  // ---- fragment strip (TCP) ----
  stripRpc(x) { return rpcTcp(this.ports.strip, x); }

  // 直接读取设备落盘状态（用于故障注入后从真实介质核对）。
  readStateFile(name) { return JSON.parse(readFileSync(this.paths[name], 'utf8')); }
  writeStateFile(name, obj) { writeFileSync(this.paths[name], JSON.stringify(obj)); }
}

export { WORKSPACE };
