# @swcmb/dsh-session-doctor

修复 DSH 桌面端会话日志（`session.v4.jsonl.zstd`）的 **seq gap** 与 **turn/step 生命周期断裂**，让损坏会话重新加载。

## 它解决什么问题

DSH 的生产读取路径对 `compression: "none"` 和 zstd 两条分支都硬编码 `new SessionLogScanner(header, "strict")`，没有环境变量或配置项可以放宽到 `recoverable`。日志一旦断裂，会话就永久无法加载，DSH 自身不会修复。

典型报错：

```text
corrupt session log: invalid committed event at line 608:
released v2 row 607 has seq gap (expected 607, got 617)
```

`seq` 是 0 基连续事件计数器，校验规则是 `event.seq === eventCount`。`expected 607, got 617` 表示中间丢了 607–616 共 10 条事件，某一条写错数字的情形很少见。

只把 `617` 改成 `607` 是无效的：`Relationships.accept()` 还会校验 turn/step 配对，`assistant/attempt(turn=11, step=1)` 会立刻撞上「不属于任何打开着的 turn/step」。修复必须同时闭合悬挂的 turn，并同步改写所有交叉引用字段（`requestSeq`、`sourceEventSeq`、`sourceEventSeqs`、`messageSeqs`、`surfaceOp.startSeq/endSeq`）。

## 它提供什么

一个工具 `session_doctor`，通过 `op` 分发四种操作：

| op | 作用 | 是否改盘 |
|---|---|---|
| `scan` | 扫描 `DSH_HOME/sessions` 下所有会话，列出健康数、损坏数与每个断点的细节 | 否 |
| `explain` | 解释指定会话的断点成因与修复策略 | 否 |
| `repair` | 修复指定会话 | 是，且仅在严格校验通过后写盘 |
| `repairAll` | 扫全库，把每个损坏会话逐个走 deep 修复 | 是，逐个校验、逐个备份 |

`repair` 的三种模式（默认 `deep`）：

- `deep`（默认）：v2 完整修复——补 turn/step 生命周期骨架、补齐缺失的 `llm/retry` 链、清理孤儿工具事件、重编号并对嵌套在任意层级的全部 `*Seq` 引用做全量重映射。源自 2026-11-28 ~ 12-01 对 19 个真实损坏样本（含 gaps=25 / missing=266 的大缺口）的实战脚本，大缺口与小缺口都收敛。
- `splice`（旧版）：保留断点后的真实事件、重新编号、平移 turn 号。只对单点小 gap 保证收敛；大缺口样本会修不完整（产物过不了诊断）。
- `truncate`（保守）：丢弃断点及其后全部事件，用官方 `interrupted` 语义收尾。

## 安全边界

- 修复前必定把原文件备份到 **sessions 根之外**的 `DSH_HOME/_session-backups-out-of-root/session-doctor/<时间戳>/`。旧版曾把备份放进 `sessions/_session-doctor-backup/`——`listProjectDirs()` 会把 sessions 根下每个直接子目录当项目目录扫描，触发 `duplicate JSONL session id`，让整份会话列表挂掉，该坑已复发三次，绝不允许。
- 修复产物必须同时通过本插件诊断与 DSH `createRestore(header, { recovery: 'strict', validation: 'transformed' })` 校验，才会写盘；校验失败返回 `repaired: false`。
- 落盘后文件**保持可写**（EPERM 时先清只读属性再写）。只读会话日志会让 DSH 在 `commands/list` → `session.resume` 时抛 EPERM，前端命令目录整体 failed——那正是「`/goal` 等官方命令消失」的根因。
- 不凭空编造丢失的对话内容。文本、工具结果、思考过程全部原样保留；deep 模式插入的只有官方语义的结构事件。
- 安全窗口：损坏会话 DSH 根本加载不了、内存里没有缓存，所以修复落盘不会被回写覆盖。**已经能正常加载的会话不要修**——DSH 退出时会用内存副本整文件覆盖回去。
- 启动自动扫描默认关闭。它是纯报告逻辑；配置 `autoScan: true` 后会扫描并打印损坏列表。

## 会动哪些路径

| 路径 | 动作 |
|---|---|
| `DSH_HOME/sessions/**/session.v4.jsonl.zstd` | `scan` / `explain` / `repair` 读取；`repair` 成功后覆写目标文件 |
| `DSH_HOME/_session-backups-out-of-root/session-doctor/<时间戳>/` | `repair` / `repairAll` 时新建并写入原文件备份（sessions 根之外） |
| `DSH_HOME` 优先取环境变量，缺失时回落到 `D:\ai-configs\runtime\dsh` | 只读 |

## 本机安装状态

已接入 desktop profile（重启 DSH 后工具生效）：

1. `profiles/desktop/package.json` 的 `dependencies` 加入 `"@swcmb/dsh-session-doctor": "link:D:/ai-configs/plugins/dsh-session-doctor"`；
2. `profiles/desktop/cordis.patch.yml` 顶部加入 `session-doctor` 的 `insert` 条目；
3. `profiles/desktop/node_modules/@swcmb/dsh-session-doctor` 是指向插件仓库的符号链接。

修改前已备份为 `package.json.bak-before-session-doctor-20261124-100111` 与 `cordis.patch.yml.bak-before-session-doctor-20261124-100111`。

## 用法示例

在 DSH 对话中直接让模型调用工具：

```text
session_doctor(op="scan")
session_doctor(op="explain", session="session-af178c43")
session_doctor(op="repair", session="session-af178c43", mode="splice")
```

参数：

| 参数 | 类型 | 取值 | 说明 |
|---|---|---|---|
| `op` | string | `scan` / `repair` / `explain` | 默认 `scan` |
| `session` | string | 会话 id、前缀或文件路径 | `repair` / `explain` 时使用 |
| `mode` | string | `deep` / `splice` / `truncate` | `repair` 模式，默认 `deep` |

## 测试

```bash
cd D:/ai-configs/plugins/dsh-session-doctor
node tests/smoke.mjs
```

用 4 个真实损坏样本覆盖：断点落在 turn 内部、落在 turn 之间、整段 step 丢失、一次丢失 27 条事件。每项验证原始诊断命中预期断点、两种模式修复后诊断 0 问题、重打包的多帧容器可再解析、帧 1 是独立 header 帧。当前结果：**9 项通过，0 项跳过**。

## 已知边界

- 区间引用若指向被丢弃的行，该引用会被移除，避免指向错误位置。
- 插件修复存量损坏。写入中断的根因在 DSH 宿主侧，插件无法阻止新损坏产生。
- 每次 `repair` 都会生成 timestamped 备份；修复结果可直接通过备份回滚。
