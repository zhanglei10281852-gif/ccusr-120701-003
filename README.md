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

---

# 固件更新与校准迁移工作台（workbench/）

在上述全部替身之上，`workbench/` 提供一套零依赖（Node 22+）、可反复在虚拟板上办理的编排层。所有结论都从真实设备端口与落盘介质读回取得，不允许只改版本号。

## 入口

```bash
npm test                                   # 运行全部测试（含原有 board.test.mjs，共 28 个用例）
npm run check                              # 校验 manifest/镜像 SHA256·CRC、M4/M0 适配、重定位、DP26 重建、工厂格式、标记码
npm run plan -- --priority M4-431         # 唯一治具窗口的开工前分配（可改 M0-609）
npm run demo:migration708                  # 完整 M4-708 迁移接替，产物在 local-state/migration708/
node bin/workbench.mjs ledger --root DIR   # 台账 HTTP 检查入口（GET/POST /ledger）
```

每个集成测试都在 `os.tmpdir()` 下用 `mkdtemp` 新建独立根目录、端口传 0 由系统分配，因此可在未登记的新板上重复办理，互不干扰。

## 模块

- `workbench/codec.mjs`：CRC16/CCITT-FALSE 启动标记（magic 0xCAFE、状态字节 127/63/31 独立于标记 CRC）、新版 24B/通道（format 2=12bit 物理 ADC、format 3=14bit）记录与 48B 槽、旧 16B 工厂格式与给定温度公式（ties away）、两点线性拟合与中点误差。
- `workbench/images.mjs`：manifest/源镜像双校验（SHA256、CRC32、长度、页、目标架构、栈界/对齐、重定位指针落点与 Thumb 位）；按真实银行基址重定位（A=0/B=256，仅 manifest 列出的 u32 指针）；安装后逐字节 + 物理 CRC + 向量/栈复核（原件完整性与搬入银行后完整性是两项证据）；16B 页块/64B 擦区计划；DP26 二十字节描述解析与“目标区间精确覆盖、无洞无重叠、同序号同字节才去重”的候选重建。
- `workbench/rpc.mjs`、`workbench/lab.mjs`：TCP 行 JSON / HTTP JSON 客户端与子进程生命周期；`Lab` 一次性配齐 NOR、8B 页 EEPROM、独立参比盒、reference-seat/legacy-reader 两个课台、ROM 探针、bootrom、共用治具、两槽插片；`NorDriver/EepDriver` 负责时钟推进、页内规则、`cut_after` 短写与故障注入。
- `workbench/seed.mjs`：在设备启动前构造现场快照（带旧格式副本的 EEPROM、含 A/B 镜像的 NOR、bootrom 活动区/标记、gen9 参比日志、损坏页等）。
- `workbench/update.mjs`：两区普查、安装/半写接续 `resumeImage`、候选银行必须取 bootrom 当前活动区的另一区、EEPROM 标记生命周期（每银行独立序号、模 65536 回卷）、startTrial/health/accept/rollback。
- `workbench/calibration.mjs`：参比盒当次启动代 read/commit（旧代读数不可提交）、新槽编码写入与读回逐值核对、中点误差界。
- `workbench/watchdog.mjs`：同 challenge/boardToken/窗内两个独立端（reference-seat、legacy-reader）的课台回读→探针 kick→final；`evaluateWatchdog` 执行双端、首次期限 19ms、间隔 3ms、窗内规则，并识别陈旧/前板/重开复用质询。
- `workbench/allocation.mjs`：唯一治具（900mJ、[120,1070]ms 窗、单一接脚）的开工前计划与 `FixtureLease`；两工程分配必须带设备+课方真实确认；落败板 `preserveOldBoard` 核对旧程序与工厂原档。
- `workbench/migration.mjs`：按原序列号绑定、系数有理数范围、电压/ADC 满量程桥接与通道互换核对旧精度；转换误差超过旧读取端 40mC 界时裁决 `preserve-old-only`，只给老课台保旧成绩。
- `workbench/strip-flow.mjs`：两槽插片轮换/物理重写/重启保槽、每次 fragment 后 read-slot 取证、包身份绑定（baseBuild=25/newBuild=26）、迟到同序号冲突拒绝、DP26→B(256) 的 144B 中断与接续、再演练更新另一银行 A。
- `workbench/commission.mjs`、`scenarios.mjs`：通用版本接替编排与 M4-708 命名场景（参比代重启到 9、夹具温点、cal-Y99、round708）。
- `workbench/ledger.mjs`、`ledger-server.mjs`：append-only `ledger.jsonl` 资格台账与 `classifyQualification`（legacy-served/image-staged/trial-pending/calibration-partial/awaiting-dual/qualified/accepted/rolled-back/recovered），分类只依据真实读回 + 独立启动代 + 双端证据；HTTP `/ledger` 检查入口。
- `workbench/waveform.mjs`：阶段化供电/接触波形经真实治具采样并积分能量。

## 测试与需求对照（`test/*.test.mjs`，`npm test`）

| 测试文件 | 覆盖的简报要求 |
| --- | --- |
| `board.test.mjs`（原有） | bootrom 必须先有真实读回才能试启动；旧校准读数不能在新代提交 |
| `codec-images.test.mjs` | 标记 CRC/状态单向、新槽记录、旧格式公式；22–25 源校验与 M4/M0 架构/栈；A/B 重定位 CRC；DP26 重建 SHA256=`ec40d06e…768b` 与 B 区指针；迁移裁决 |
| `hero-migration.test.mjs` | M4-708 从 gen9 实测（2560/6040、2600/6250 与 12000/29200/30000mC）→ format3 槽@80/mount205 → round708 双端 → accept B/24（标记 seq1/63/CRC1174793）→ 431 旧档与 old-A-5 保全 |
| `powerloss-forensics.test.mjs` | 写末页 cut 半写的真实页取证与接续；ROM 已选试启动后掉电重启（boot 代+1、旧 alive 不可 accept、新代重跑）；EEPROM 页首 cut5 半槽、gen6 旧提交被拒、gen9 新实测双端通过 |
| `watchdog-rollback.test.mjs` | 复刻 rollback-watchdog.json：round68 用 round67/M4-431 前板证明→仅 1 踢回→abort+标记31+回到 B/24（槽 B 字节不变、B 镜像 CRC 可读、boot 11）；round69 新质询两端 2302/2308（12ms/间隔6）→ accept A/25 seq1；探针重开后旧质询不可复用；另有迟到/窗外/错误质询踢回被拒、空记录门限失败用例；并普查 A/B 两区探针 CRC 与两课台历史质询 |
| `allocation-fixture.test.mjs` | 两分配真实确认；计划在写入前判定两块不可兼得（能耗/时间双反证）；优先 M4-431 跑完 build22/format2（M4 fit 点）共用治具单接脚拒绝第二块 attach，M0-609 保留 A/21 与 609 旧档；反转优先 M0-609 跑 build23（M0 栈界） |
| `strip-patch.test.mjs` | DP26 八投递（含 seq2 重复）两槽 i%2 物理覆盖、第 4 条后插片重启、再次重开；按 read-slot 读回重建；baseBuild24 旧包身份拒绝；B 区 144B 中断（CRC 不符）→ 仅补末页接续（CRC3073159265、指针 0x121/0x155/0x15d）→ build26 带中点界双端 accept（B 旧 seq65535 回卷 0）→ 第二次换片重建并更新 A（CRC1239417844、0x21/0x55/0x5d） |
| `repair-recovery.test.mjs` | cross-bank-repair：A 槽 page40 仅 6 字节可读的损坏（CRC 失败）而 A/25 标记 63 仍在→标记不能单独认定；A/B 物理镜像探针 CRC；参比盒重启到 epoch11 重测并重签 B 槽 gen11；旧课台从 factory-cal.bin 读 431；roundR 双端后恢复 B/24（标记回卷 0/63），损坏 A 保留为历史；未登记新板 M4-711/M4-712 无种子各自新温点重复办结，新板 EEPROM 旧区保持擦除，431/609 原档 SHA 不变 |
| `waveform-ledger.test.mjs` | 供电/接触波形经真实治具采样、单调与能量积分；`/ledger` HTTP 入口 |
| `cli-workbench.test.mjs` | `check`/`plan --priority`/`demo migration708` 可执行入口子进程验证 |

设计约束：工作台只与本机 127.0.0.1 替身和临时状态文件交互，不控制任何真实供暖设备；`fixtures/` 与 `fixtures/factory-cal.bin` 作为不可变原件只读使用，所有“搬入银行后”的完整性都以实际介质读回为准。
