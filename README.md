# 实验板固件迁移与双格式校准保全

本地模拟板卡，Node.js 22+（无第三方依赖）。运行 npm test 检查板卡、来件及既有读取端。

fixtures/manifest-*.json 与 image-*.bin 是合成原固件，每个镜像仅实验代码数据。计算 SHA256 校对原件，目标地址以 ROM 布局为约束。flash-chip.mjs 是 NOR 替身，512字节、64字节擦区、16字节页，只可1→0；read/status；program 带 boot/address/hex 与可选 cut_after；erase 带扇区头、可选 cut_after；tick 带当前 boot/to。实际写和擦各2/18ms。

node bootrom.mjs M4 0 当地盘（或M0），GET/POST /boot，POST 带实际 boot/op：load 非 active bank、build、format、witness；boot-trial 同 bank/build 和 witness=ROM CRC okay；health 带 bank/build/port/state 及真实 witness；accept 需该代已试启动有 alive 回件；abort 放弃试启动。ROM只模拟自己状态，不检查业务兼容或参比质量。

node calibration-seat.mjs reference 0 当地盘（`legacy`另独立盘），TCP JSON inspect；read 带 generation、device、channel、certificate、raw、reference；commit 带同一原件及 corrected，仅属本站此次真实读到的记录。复位保留原物证但不能拿旧代未完成读数提交。旧 EEPROM 与迁移场见 factory-and-classes.json。

镜像是相对映射对象，不含真实可执行代码。link-relocation.json 规定本教学板的小型链接地址、THUMB 相对指针和栈界，每个镜像的 manifest 有源摘要及CRC。两配接板独立FLASH：A 0–191，B 256–447，工厂域448–511，ROM本体不在这份盘。ROM的 witness 表示上一层实际读回并核对重定位镜像后的结果。cal-eeprom.mjs 单独运行 node cal-eeprom.mjs 431 0 本地EEPROM盘，TCP 一行JSON，inspect返回真实写日志；seek 地址；read n 会自动指针回绕；write hex（最多8字节）在当前8字节页内回绕，可 cut_after 实际改变一部分，5ms后才可续写；tick/to；都带本地 boot。复位保留内容但清指针。原始工厂文件 node factory-reader.mjs fixtures/factory-cal.bin 431（或609）读取真实旧16字节工厂格式。independent-calibration.json 规定EEPROM区、双通道定标与不同启动代的真实测量。新格式仅是数据契约，ROM不会替用户检验迁移是否合法。
