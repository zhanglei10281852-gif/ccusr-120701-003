# 实验板固件迁移与双格式校准保全

本地模拟板卡，Node.js 22+（无第三方依赖）。运行 npm test 检查板卡、来件及既有读取端。

fixtures/manifest-*.json 与 image-*.bin 是合成原固件，每个镜像仅实验代码数据。计算 SHA256 校对原件，目标地址以 ROM 布局为约束。flash-chip.mjs 是 NOR 替身，512字节、64字节擦区、16字节页，只可1→0；read/status；program 带 boot/address/hex 与可选 cut_after；erase 带扇区头、可选 cut_after；tick 带当前 boot/to。实际写和擦各2/18ms。

node bootrom.mjs M4 0 当地盘（或M0），GET/POST /boot，POST 带实际 boot/op：load 非 active bank、build、format、witness；boot-trial 同 bank/build 和 witness=ROM CRC okay；health 带 bank/build/port/state 及真实 witness；accept 需该代已试启动有 alive 回件；abort 放弃试启动。ROM只模拟自己状态，不检查业务兼容或参比质量。

node calibration-seat.mjs reference 0 当地盘（`legacy`另独立盘），TCP JSON inspect；read 带 generation、device、channel、certificate、raw、reference；commit 带同一原件及 corrected，仅属本站此次真实读到的记录。复位保留原物证但不能拿旧代未完成读数提交。旧 EEPROM 与迁移场见 factory-and-classes.json。

镜像是相对映射对象，不含真实可执行代码。link-relocation.json 规定本教学板的小型链接地址、THUMB 相对指针和栈界，每个镜像的 manifest 有源摘要及CRC。两配接板独立FLASH：A 0–191，B 256–447，工厂域448–511，ROM本体不在这份盘。ROM的 witness 表示上一层实际读回并核对重定位镜像后的结果。cal-eeprom.mjs 单独运行 node cal-eeprom.mjs 431 0 本地EEPROM盘，TCP 一行JSON，inspect返回真实写日志；seek 地址；read n 会自动指针回绕；write hex（最多8字节）在当前8字节页内回绕，可 cut_after 实际改变一部分，5ms后才可续写；tick/to；都带本地 boot。复位保留内容但清指针。原始工厂文件 node factory-reader.mjs fixtures/factory-cal.bin 431（或609）读取真实旧16字节工厂格式。independent-calibration.json 规定EEPROM区、双通道定标与不同启动代的真实测量。新格式仅是数据契约，ROM不会替用户检验迁移是否合法。

node rom-probe.mjs 708 0 见证盘 NOR盘 是独立读入已写介质的 ROM 探针，TCP JSON read；inspect-bank 带当前 boot、at、bank、length，直接读 NOR实际 CRC、向量和栈；watchdog 开新 physical challenge 带 window、challenge、boardToken；kick 带相同 challenge/boardToken 和 actualSide；final 窗后留本机日志。rollback-watchdog.json 定义两次实试、相互独立的课台以及中间点误差界，镜像25与其他源原件适用同一银行/重定位规则。探针只保存物理响应及实际观察，如何回退、腾页和独立资格由新项目办理。

共用写具 node programmer-fixture.mjs 0 盘 是 TCP JSON 接触电源（read、attach/sample/detach，均跟真实接脚）。独立课台 node course-hardware.mjs reference-seat 0 课台盘 EEPROM盘 参比日志 fixtures/factory-cal.bin，另有 legacy-reader。HTTP GET/POST /course，POST 带当前课台 boot、challenge、boardToken、at、unit、mount、calSlot（32或80）、format、certificate、oldUnit；本端只按自己的实际介质和证书出独立回读，而且两课台协议仍有不同的数据来源。rom-probe.mjs 的第五、六参数接这两份独立课台盘，要求新质询符合真正回读（按键盘提供的旧接口实测时可省两个端）。cross-bank-repair.json 记录新的完整性场景及既有承诺。

参比课台在实际签收时要对两个通道各有 low 和 high 的读/提交。calibration-seat 的 read/commit 另带 point=low 或 high；记录的 ADC 和参比温度需与 EEPROM 实际记录中的两个值相符，并同一真实参比代。旧端仍用自己原始版的字节及当前独立回读。

实际更新插片 node fragment-strip.mjs 0 盘，TCP 行JSON。read；insert 带boot/at/medium/pack/contact=pin-seat；remove 用pin-out。fragment 给当前 medium/pack、slot 0或1和20字节hex，只有CRC正确才写当前物理槽，已有槽覆盖。read-slot 查当前接触所带的真实原字节，重启清接触但保物理槽。patch-service.json 给 DP26 实际原件和支持的操作；patch-26.deltas 与 literals 是可信的合成来件，不含完成安装状态。
