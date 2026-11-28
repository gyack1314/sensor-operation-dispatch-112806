# 传感器检定台：多重分派编译与替换兼容

两家园区的水、电、温度传感器接入同一个本地检定台。检定操作 `check(读数设备, 参考设备)`
由一对设备共同决定；两个参数都按特征继承偏序比较（支持多继承，继承是传递关系）。
本工具把登记表与厂商扩展编译成**可装载、可审批、可复核**的检查工件，并在终端上执行分派。

所有读数、实现编号与校正偏移均为合成数据。

## 快速开始

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm test                       # 单元/集成测试

node src/cli.js review         # 复核：失保组合、平滑引入、在途检定处置
node src/cli.js build          # 生成 dist/*.artifact.json + manifest.json
node src/cli.js approve --artifact dist/replacement.artifact.json --by 主管 --out dist/replacement.approval.json
node src/cli.js inspect --artifact dist/replacement.artifact.json --approval dist/replacement.approval.json
node src/cli.js dispatch --artifact dist/replacement.artifact.json --pair SmartTemp,LabRef --host desk --caps labFrame,signedTemp
node src/cli.js serve          # 打开 http://127.0.0.1:8787/ 的检定台
```

原有 `node inspect-inputs.mjs` 仍只做资料外层检查，未改动。

## 分派语义

候选是**两个参数的声明类型都覆盖具体设备**的全部方法。`最大候选`指不被其他候选支配的方法：

- `A` 支配 `B`：`A` 的两个参数类型都不比 `B` 宽，且至少一项严格更专用。
- 结果三态：
  - `unique` — 恰好一个最大候选；
  - `none` — 无任何覆盖（`blocking.code = no-coverage`）；
  - `ambiguous` — 两个及以上互不支配的最大候选（`blocking.code = ambiguous`）。

歧义**只**由类型偏序决定。解析函数不接受读数，因此"两台设备此刻读数相同"不可能
成为消歧依据；报告里会明确写出这一点。也不会因为某终端恰好能解码其中一个候选
而擅自消歧。

### 能力（载荷解码）

`needs` 是实现实际需要的终端解码能力。唯一胜出后，若本终端缺少所需能力：

- 结果为 `blocked`，`blocking.code = capability-missing`，列出 `required` / `missing` /
  `available`；
- `fallbackForbidden` 列出被支配、但**本可运行**的更通用实现，并说明其校正承诺不同，
  不允许替换——否则会给出不同的校正结果。

### 明确等价

若一个等价组覆盖全部最大候选，且组内实现 `offset` 完全一致，工件可声明
`resolution = equivalent` 并执行。等价是**工件内密封的声明**，不是观测到的读数巧合；
终端可独立核验该声明。每个终端选择自己能解码的等价实现，得到的校正值相同。

## 工件与审批

- 工件 `sensor-dispatch/1`：完整特征声明、方法表（含 `offset` 校正承诺与声明出处）、
  等价组、在途保留实现、在途作业清单，外加 SHA-256 完整性摘要。
- 工件是**数据**，不携带可执行代码；`src/portable/kernel.js` 是唯一的分派内核，
  Node、浏览器与裸引擎都加载同一份源码，端点因此能各自复核。
- 审批记录另成一份密封文档，绑定工件摘要与审批人；终端装载时必须出示与所装工件
  摘要一致的审批，否则拒绝装载（`requireApproval` 默认开启）。

## 替换复核

`review` 对每个终端 × 每对已声明特征输出前/后判定与分类：

| 分类 | 含义 |
| --- | --- |
| `unchanged` | 同一实现、同一校正承诺 |
| `equivalent` | 换成已声明等价的实现（offset 相同） |
| `gained` | 原来阻断，现在可执行（平滑引入） |
| `lost` | 原来可执行，现在阻断（失去保证） |
| `changed` | 前后都能执行，但校正承诺发生变化（原保证不再成立） |
| `still-blocked` / `still-none` | 前后都阻断 / 前后都无覆盖 |

报告顶部的 `answers.lostGuarantees` / `answers.smooth` / `answers.inFlight` 直接回答
主管的两个问题：哪些组合失去保证、哪些可平滑引入。

输入资料中：升级 `joint` 只修掉 `SmartTemp+LabRef`（且只有 `desk` 能解码其双能力）；
替换 `thermo → thermo2` 让 `Temp+Reference` 与 `SmartTemp+Reference` 的校正承诺改变，
但不会让任何组合由可执行变为阻断。

## 在途检定与结果不可混用

`run-t` 已在 `desk` 上取得初读数。替换有两种模式：

- `retain-started`：旧实现被移出分派表，但作为**在途保留实现**密封进新工件，只授权
  已列出的作业编号继续。`run-t` 按原实现与原 `offset` 完成。
- `remove-before-final-reading`：不保留旧实现；`run-t` 标记 `redo-required`，旧证据
  （实现、offset、初读数反推值、来源工件摘要）保留在台账中，必须以**新作业编号**重办。

已开始的检定永远按它选中的实现继续，绝不会被静默改派到新实现。若新工件不再包含
该实现（或不再保留该作业），台账写入 `redo-required`；同一作业编号下再提交结果会被
拒绝。不同作业编号的结果不会合并。

## 检定台

`node src/cli.js serve` 启动仅绑本机的服务：审批装载工件、把同一设备组合提交给不同
终端、开始/提交检定、查看台账与替换复核。HTTP 接口：`/api/approve`、`/api/load`、
`/api/dispatch`、`/api/check/start`、`/api/check/finish`、`/api/check/carry-over`、
`/api/ledger`、`/api/review`、`/api/state`。

## 目录

```
src/parse-registry.js  登记表 DSL 解析（带文件名/行号诊断）
src/traits.js          传递闭包、多继承、环与未知基类校验
src/registry.js        方法表校验与编译
src/edits.js           增删改的确定性合并、DSL 回写
src/compile.js         工件编译、装载与自我校验
src/portable/kernel.js 可移植分派内核（零依赖，含 SHA-256）
src/deployment.js      代次编译、替换复核、在途计划
src/endpoint.js        终端：装载、解析、开始/完成/结转、台账
src/ledger.js          只追加台账与状态机（禁止结果混用）
src/approval.js        密封审批记录
src/cli.js             命令行
src/server.js          /  src/page.js  检定台
test/                  测试
```

资料目录 `inputs/`：`registry.dispatch`、`deployment.json`。产物写入 `dist/`（已忽略）。
