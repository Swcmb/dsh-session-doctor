# DSH Session Doctor

**DSH 会话日志诊断与修复插件**，用于检查和恢复无法加载的 `session.v4.jsonl.zstd` 会话文件。

插件提供 `session_doctor` 工具，支持全库扫描、损坏解释、单会话修复和批量修复；同时提供本机 HTTP 状态探针。修复过程围绕 DSH 的 Zstandard 多帧 JSONL 容器、连续事件序号和 turn/step 生命周期约束展开。

## 功能概览

| 能力 | 说明 |
|---|---|
| 会话扫描 | 递归检查 `DSH_HOME/sessions` 下的 `session.v4.jsonl.zstd`，报告健康和损坏会话 |
| 损坏解释 | 展示指定会话的断点、缺失事件数和相关生命周期问题 |
| 单会话修复 | 使用 `deep`、`splice` 或 `truncate` 策略修复指定会话 |
| 批量修复 | 对扫描到的损坏会话逐个执行 `deep` 修复 |
| 启动扫描 | 插件加载后延迟扫描会话目录，可配置是否自动修复 |
| HTTP 探针 | 通过仅限 loopback 的接口查询插件状态和扫描结果 |
| 备份与回滚 | 写入修复结果前将原文件备份到 `sessions` 根目录之外 |
| 容器保真 | 读取并重新生成 Zstandard 多帧容器，保持独立 header 帧约束 |

## 问题背景

DSH 会话文件使用 JSONL 事件流。事件的 `seq` 从 `0` 开始，必须连续递增；读取过程还会校验 turn、step、工具调用和其他事件之间的生命周期关系。

当写入中断或历史日志缺失事件时，读取器可能拒绝整个会话。例如：

```text
corrupt session log: invalid committed event at line 608:
released v2 row 607 has seq gap (expected 607, got 617)
```

这表示事件流在序号 `607` 处出现断点，后续事件从 `617` 继续。只把 `617` 改成 `607` 无法修复日志：后续事件的 turn/step 关系及 `requestSeq`、`sourceEventSeqs`、`messageSeqs`、`surfaceOp.startSeq/endSeq` 等交叉引用也必须保持一致。

Session Doctor 会解析完整容器和事件流，再按修复策略重建必要的结构关系。它无法恢复已经丢失的原始对话内容。

## 工具接口

在 DSH 对话中调用 `session_doctor`：

| 参数 | 类型 | 可选值 | 默认值 | 说明 |
|---|---|---|---|---|
| `op` | string | `scan`、`explain`、`repair`、`repairAll` | `scan` | 要执行的操作 |
| `session` | string | 会话 ID、ID 前缀或文件路径 | — | `explain` 和 `repair` 的目标会话 |
| `mode` | string | `deep`、`splice`、`truncate` | `deep` | `repair` 使用的修复策略 |

### 扫描全库

```text
session_doctor(op="scan")
```

扫描会话目录并返回：

- `total`：扫描的会话文件数
- `healthy`：未发现问题的会话数
- `damaged`：检测到问题的会话数
- `damagedSessions`：损坏文件的路径、会话 ID、事件数、帧数、问题和 seq gap 信息

该操作只读，不修改会话文件。

### 解释损坏原因

```text
session_doctor(op="explain", session="session-af178c43")
```

`session` 支持完整会话 ID、可匹配的 ID 前缀或 `session.v4.jsonl.zstd` 文件路径。操作返回诊断结果、首个可识别的 seq gap 和对应解释，不修改文件。

### 修复单个会话

```text
session_doctor(op="repair", session="session-af178c43")
```

默认使用 `deep`。也可以明确指定策略：

```text
session_doctor(op="repair", session="session-af178c43", mode="splice")
session_doctor(op="repair", session="session-af178c43", mode="truncate")
```

### 批量修复

```text
session_doctor(op="repairAll")
```

重新扫描会话目录，对每个损坏会话逐个执行 `deep` 修复，并分别返回成功状态、备份位置、修复统计或失败原因。健康会话会被跳过。

## 修复策略

| 模式 | 策略 | 数据保留特点 | 适用范围 |
|---|---|---|---|
| `deep` | 重建 turn/step 结构、补齐缺失的 retry 和 goal resume 事件、处理孤儿工具事件、重映射序号引用，并重建 compaction span | 尽可能保留断点后的有效事件；会插入结构事件，并丢弃无法与有效 assistant 工具调用关联的孤儿工具事件 | 默认策略，适用于复杂或较大的缺口 |
| `splice` | 在断点处拼接事件流、重新编号并调整后续 turn | 保留尽可能多的断点后事件 | 旧版修复策略；对大缺口或复杂生命周期断裂不保证收敛 |
| `truncate` | 从断点处截断后续事件，并按 interrupted 语义闭合未完成的生命周期 | 断点之后的事件会被丢弃 | 保守恢复，优先生成可诊断的连续日志 |

### `deep` 的处理步骤

1. 清理孤儿工具事件：当对应的 assistant 工具调用声明缺失时，移除无法关联的工具事件。
2. 补齐 `llm/retry` 链：处理只有 `llm/retry-started`、缺少对应 `llm/retry` 事件的情况。
3. 重建 turn/step 生命周期：在必要位置补充 `turn/start`、`turn/end`、`step/start` 和 `step/end` 等结构事件。
4. 补齐 goal/change replay 所需的 resume 事件。
5. 连续重编号事件，并递归重映射 `*Seq` 引用及相关 surface 引用。
6. 重建 compaction 事件的 `shadowedRange` 和 `shadowedSeqs`。
7. 重新编码多帧 Zstandard 容器，保留独立 header 帧，并执行修复结果检查。

修复只根据现存事件和 DSH 结构语义构造必要的结构事件，不会生成丢失的用户消息、模型回答或工具输出。

## 启动行为与配置

当前入口代码的默认配置为：

| 配置项 | 默认值 | 作用 |
|---|---:|---|
| `autoScan` | `true` | 插件加载后约 1.5 秒启动扫描 |
| `autoRepair` | `true` | 启动扫描发现损坏会话后，自动逐个执行 `deep` 修复 |

**注意：按当前 `index.js` 实现，默认启动行为会扫描并自动修复损坏会话。** 这会写入会话文件并生成备份。

建议先启用扫描、关闭自动修复，检查日志后再手动调用 `repair`：

```yaml
- insert:
    - id: session-doctor
      name: '@swcmb/dsh-session-doctor'
      disabled: false
      config:
        autoScan: true
        autoRepair: false
```

其他配置组合：

- `autoScan: false`：关闭启动扫描，也就不会触发启动自动修复。
- `autoScan: true`、`autoRepair: false`：只扫描并在插件日志中报告损坏会话。
- `autoScan: true`、`autoRepair: true`：扫描并自动执行 `deep` 修复。

## HTTP 接口

插件通过 DSH `webServer` 服务注册两个本机接口：

| 方法 | 路径 | 作用 |
|---|---|---|
| `GET`、`HEAD` | `/session-doctor/status` | 返回插件加载状态、版本和自动扫描配置 |
| `GET`、`HEAD` | `/session-doctor/scan` | 返回会话扫描结果 |

两个接口仅接受 loopback 请求，包括 `127.0.0.1`、`::1` 和 IPv4-mapped loopback 地址。非本机请求返回 `403`，不支持的方法返回 `405`。

HTTP 扫描接口只读，不会触发修复。

## 文件路径与备份

### 会话目录

插件优先读取环境变量 `DSH_HOME`，会话目录为：

```text
DSH_HOME/
└── sessions/
    └── <project>/
        └── session.v4.jsonl.zstd
```

当前代码在未设置 `DSH_HOME` 时回退到：

```text
D:\ai-configs\runtime\dsh
```

在其他环境中使用时，应设置正确的 `DSH_HOME`。

插件递归查找文件名为 `session.v4.jsonl.zstd` 的会话文件，并跳过名称以 `_` 开头且包含 `backup` 的目录。

### 备份目录

修复成功写盘前，原文件会备份到 `sessions` 根目录之外：

```text
DSH_HOME/
├── sessions/
└── _session-backups-out-of-root/
    └── session-doctor/
        └── <timestamp>/
            └── <project>_session.v4.jsonl.zstd
```

备份放在 `sessions` 外部，避免 DSH 将备份目录误识别为项目目录，影响会话列表扫描。

每次成功修复都会生成独立的时间戳备份。需要回滚时，可在停止 DSH 后用对应备份文件替换修复后的原文件。

## 校验与安全边界

- `scan` 和 `explain` 只读；`repair`、`repairAll` 以及启用自动修复后的启动流程会修改损坏会话文件。
- 修复前保留原始文件备份，备份位于 `sessions` 根目录之外。
- 写入后会处理 Windows `EPERM` 只读属性问题，避免修复后的文件因只读状态导致 DSH 恢复会话失败。
- 修复结果会尝试通过 `@deepseek-ai/dsh-session-format-catalog` 执行 DSH strict restore 校验，使用 `recovery: 'strict'` 和 `validation: 'transformed'`。
- 如果运行环境无法解析该格式目录模块，当前实现会跳过官方 strict 校验，并在 `verify.available` 中返回 `false`；此时操作仍可能继续写入。执行修复前应确认 DSH 宿主能够解析该模块。
- 已经能正常加载的会话可能仍存在于 DSH 内存中，退出时宿主可能用内存副本覆盖磁盘文件。不要对正在运行且已成功加载的会话执行修复；处理前应关闭 DSH。
- 插件不恢复丢失的原始内容。`deep` 可能删除孤儿工具事件，并插入用于维持日志结构的官方语义事件。

### 当前修复边界

- 当前扫描目标为 `session.v4.jsonl.zstd`，不处理其他压缩形式或独立的未压缩 JSONL 会话文件。
- 扫描能够识别 Zstandard 残帧和物理尾部截断；现有解压流程要求帧完整，因此 `repair` 无法重建不完整的 Zstandard 帧。
- `splice` 对大缺口及复杂生命周期断裂不保证修复成功；优先使用默认 `deep`。
- 如果事件行本身无法解析为 JSON，修复流程可能失败，需要结合扫描错误和原始备份进一步处理。

## 安装与集成

这是 DSH 插件包，不是独立 CLI。包名为 `@swcmb/dsh-session-doctor`，入口为 `index.js`，插件补丁由 `package.json` 中的 `dsh.bundle.patch` 指向 `cordis.patch.yml`。

插件注册项：

```yaml
- insert:
    - id: session-doctor
      name: '@swcmb/dsh-session-doctor'
      disabled: false
```

将包安装到 DSH 能够解析的插件环境，并通过对应的 Cordis profile 加载该补丁。完成加载后，DSH 工具列表中会注册 `session_doctor`。

## 开发与测试

要求运行环境支持 `node:zlib` 的 Zstandard 同步压缩和解压 API。项目使用 Node.js 内置模块，没有在 `package.json` 中声明额外的 npm runtime dependencies。

运行测试：

```bash
npm test
```

等价命令：

```bash
node tests/smoke.mjs
```

测试覆盖：

- Zstandard 多帧扫描、解压和重新打包。
- header 独立帧与帧完整性约束。
- seq gap 和 turn/step 生命周期诊断。
- `truncate`、`splice` 和 `deep` 三种修复流程。
- 修复后事件序号连续性及容器可再次解析。
- `buildTailClosers` 的 interrupted 生命周期收尾语义。

**测试样本说明：** `tests/smoke.mjs` 引用了三个本机 `D:/ai-configs/runtime/dsh/_session-backups-out-of-root/` 下的真实损坏样本路径。样本不随仓库提供；在这些路径不存在时，对应样本用例会显示为跳过。干净环境执行 `npm test` 时，不能据此认定所有真实样本修复用例均已运行。

## 项目结构

```text
.
├── index.js             # DSH 插件入口、工具注册、HTTP 路由和启动任务
├── lib/
│   ├── frames.js        # Zstandard 多帧容器解析、解压和编码
│   ├── repair.js        # 诊断、splice/truncate 修复及生命周期辅助逻辑
│   └── repair4.js       # deep 修复、引用重映射和 compaction span 重建
├── tests/
│   └── smoke.mjs        # 冒烟测试
├── cordis.patch.yml     # DSH Cordis 插件注册补丁
└── package.json         # 包元数据、导出和测试脚本
```

## License

[MIT](LICENSE)
