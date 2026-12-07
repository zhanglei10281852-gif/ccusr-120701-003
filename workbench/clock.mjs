// 场景时间轴：所有设备请求的 at/to 必须单调；测试可直接用夹具给定的历史时刻。
export class Timeline {
  constructor(start = 0) { this.t = start; }
  at(value) { if (value !== undefined) this.t = value; return this.t; }
  advance(step = 1) { this.t += step; return this.t; }
}
