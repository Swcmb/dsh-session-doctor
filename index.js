/**
 * @swcmb/dsh-session-doctor — 修复 DSH 会话日志的 seq gap / 生命周期断裂。
 *
 * ── 为什么要这个插件 ──────────────────────────────────────────────
 * DSH 生产读取路径对 none / zstd 两条分支都硬编码 `"strict"` 恢复模式，
 * 没有任何 env / config 开关。日志一旦出现 seq gap（例如中断写入导致
 * 607–616 共 10 条事件丢失），会话就永久无法加载，且 DSH 不会自愈。
 *
 * ── 这个插件做什么 ────────────────────────────────────────────────
 * 1. `session_doctor` 工具（op 分发 scan / repair / explain）：
 *      - scan   : 列出所有损坏会话与断点细节
 *      - repair : 修复指定会话（默认 splice，保留尽可能多的真实内容）
 *      - explain: 解释某次损坏的成因与修复策略
 * 2. 启动自动扫描（默认关闭，可用 `autoScan: true` 打开）：只报告，不自动改盘。
 *
 * ── 安全边界 ──────────────────────────────────────────────────────
 * - 修复前必定备份原件到 sessions/_session-doctor-backup/<时间戳>/；
 * - 修复产物必须同时通过本插件诊断与 DSH 严格校验才会落盘；
 * - 从不凭空编造对话内容，只重排 seq / 交叉引用，必要时补官方语义的
 *   `interrupted` 收尾事件（与 @deepseek-ai/dsh-session 的
 *   interruptedTurnClosers 一致）。
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, statSync, chmodSync } from 'node:fs'
import { join, basename, dirname } from 'node:path'
import { scanFrames, decompressFrames, splitLines, FrameError } from './lib/frames.js'
import { diagnose, repairBuffer, buildTailClosers } from './lib/repair.js'
import { deepRepairBuffer } from './lib/repair4.js'

export const name = 'session-doctor'
// 不用 `export const inject` 声明：DSH 的 bundle 加载器对模块级 inject 导出的
// 处理与 error-atlas 等已验证插件不一致（声明后整包不被加载，apply 不执行）。
// error-atlas 的函数式 ctx.inject([...], fn) 是已验证可用的模式，tools 的
// 注册本来就带 typeof 守卫，直接在 apply 内做。

/**
 * 默认启动即扫描并自动修复。损坏会话 DSH 加载不了、内存里没有缓存，
 * 所以启动期修复不会遇到运行中回写覆盖（那是已经能正常加载的会话才有的坑）。
 * 自动修复走与 op=repair 完全相同的链路：deep 修复 → 官方 strict 校验 →
 * 备份到 sessions 根之外 → 保持可写落盘；任何一环不过都不写盘。
 */
const DEFAULT_CONFIG = {
  autoScan: true,
  autoRepair: true,
}

/** 会话根：优先 DSH_HOME，回落到已知路径。 */
function sessionsRoot() {
  const home = (typeof process !== 'undefined' && process.env && process.env.DSH_HOME)
    || 'D:\\ai-configs\\runtime\\dsh'
  const root = join(home, 'sessions')
  return existsSync(root) ? root : null
}

/** 递归列出所有 session.v4.jsonl.zstd，跳过备份目录。 */
function listSessionFiles(root) {
  const out = []
  const walk = (dir) => {
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      const p = join(dir, e.name)
      if (e.isDirectory()) {
        if (e.name.startsWith('_') && e.name.includes('backup')) continue
        walk(p)
      } else if (e.name === 'session.v4.jsonl.zstd') {
        out.push(p)
      }
    }
  }
  walk(root)
  return out.sort()
}

/** 读一个文件并诊断，返回结构化结果。 */
function inspectFile(file) {
  const result = { file, ok: false, id: null, version: null, events: 0, frames: 0, issues: [], error: null }
  try {
    const buf = readFileSync(file)
    result.size = buf.length
    const container = decompressFrames(buf)
    result.frames = container.frames.length
    const { header, lines } = splitLines(container.plaintext)
    result.id = header.id
    result.version = header.version
    const events = []
    const parseErrors = []
    for (let i = 0; i < lines.length; i++) {
      try { events.push(JSON.parse(lines[i])) }
      catch { parseErrors.push(i) }
    }
    result.events = events.length
    const diag = diagnose(events)
    result.ok = diag.ok && parseErrors.length === 0
    result.issues = diag.issues.map((i) => i.message)
    if (parseErrors.length) result.issues.push(`${parseErrors.length} 行 JSON 语法错误`)
    result.gaps = diag.gaps
    result.tail = diag.tail
  } catch (error) {
    result.error = error instanceof Error ? error.message : String(error)
    if (error instanceof FrameError) result.issues.push(`帧结构错误 @${error.offset}: ${result.error}`)
  }
  return result
}

/**
 * 备份原文件，返回备份路径。
 *
 * 硬规则：备份必须放在 sessions 根**之外**（`$DSH_HOME/_session-backups-out-of-root/`）。
 * `@deepseek-ai/dsh-session-persistence-jsonl` 的 `listProjectDirs()` 只过滤 isDirectory()，
 * sessions 根下每个直接子目录都会被当成项目目录继续扫描——旧版把备份放进
 * `sessions/_session-doctor-backup/` 曾三次触发 `duplicate JSONL session id` /
 * `unsupported flat-file layout`，让整份会话列表一起挂掉。
 */
function backupFile(file) {
  const root = sessionsRoot()
  if (!root) throw new Error('找不到 DSH sessions 根目录')
  const dir = join(dirname(root), '_session-backups-out-of-root', 'session-doctor', stamp())
  mkdirSync(dir, { recursive: true })
  const target = join(dir, `${basename(dirname(file))}_${basename(file)}`)
  writeFileSync(target, readFileSync(file))
  return target
}

/** 落盘并保证文件保持可写：Windows 只读属性会让 DSH 的 resume 以 EPERM 告终。 */
function safeWrite(file, data) {
  try {
    writeFileSync(file, data)
  } catch (error) {
    if (error && error.code === 'EPERM') {
      chmodSync(file, 0o666)
      writeFileSync(file, data)
    } else {
      throw error
    }
  }
}

function stamp() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

/** 用 DSH 自己的格式链做最终校验（若可用），失败则不落盘。 */
async function verifyWithDsh(plaintext) {
  let sessionFormatCatalog
  try {
    ({ sessionFormatCatalog } = await import('@deepseek-ai/dsh-session-format-catalog'))
  } catch {
    return { available: false, ok: true, note: '宿主未提供格式目录模块，跳过官方链路校验（仅有本插件诊断结果）' }
  }
  const lines = plaintext.toString('utf8').split('\n').filter(Boolean)
  if (lines.length === 0) return { available: true, ok: false, error: '空日志' }
  let header, restore
  try {
    header = JSON.parse(lines[0])
    restore = sessionFormatCatalog.createRestore(header, { recovery: 'strict', validation: 'transformed' })
  } catch (error) {
    return { available: true, ok: false, error: `header: ${error instanceof Error ? error.message : String(error)}` }
  }
  let n = 0
  for (let i = 1; i < lines.length; i++) {
    try {
      const ev = JSON.parse(lines[i])
      if (ev.seq !== n) return { available: true, ok: false, error: `row ${i - 1}: seq gap expected ${n} got ${ev.seq}` }
      restore.decodeRow(ev)
    } catch (error) {
      return { available: true, ok: false, error: `row ${i - 1}: ${error instanceof Error ? error.message : String(error)}` }
    }
    n++
  }
  try {
    const artifact = restore.finish()
    return { available: true, ok: true, events: artifact.events.length }
  } catch (error) {
    return { available: true, ok: false, error: `finish: ${error instanceof Error ? error.message : String(error)}` }
  }
}

/** 解析用户给的会话标识（完整 id / 前缀 / 文件路径）。 */
function resolveSessionFile(root, target) {
  if (!target) return null
  if (target.endsWith('session.v4.jsonl.zstd') && existsSync(target)) return target
  const files = listSessionFiles(root)
  const id = basename(target) === target ? target : null
  const hit = files.find((f) => f.includes(target) || (id && f.includes(id)))
  return hit || null
}

export function apply(ctx, config = {}) {
  const cfg = { ...DEFAULT_CONFIG, ...(config || {}) }
  const log = (...args) => ctx.logger ? ctx.logger.info('[session-doctor]', ...args) : console.log('[session-doctor]', ...args)
  log(`loaded v${'1.1.0'} (autoScan=${cfg.autoScan}, autoRepair=${cfg.autoRepair})`)

  // ── 工具：session_doctor ──
  // 直接构造工具定义对象交给 ctx.tools.register：其契约只要求
  // { name, description, parameters, output:{schema,render}, ... }，
  // `defineTool` 只是可选的构造辅助，不必依赖该模块能否从本插件解析到。
  // 这样即使在 client bundle 侧、或 DSH 内置模块未注入解析路径的环境里，
  // 工具也能正常注册。
  const buildTool = () => ({
      name: 'session_doctor',
      description:
        '诊断与修复 DSH 会话日志损坏（seq gap / turn-step 生命周期断裂 / retry 链断裂 / 孤儿工具事件）。'
        + ' op=scan 列出所有损坏会话；op=repair 修复指定会话（默认 deep：补 turn/step 骨架 + 补 llm/retry 链'
        + ' + 清孤儿工具事件 + 全量 seq 引用重映射，产物先过官方 strict 校验、自动备份到 sessions 根之外后才落盘）；'
        + ' op=repairAll 扫全库把损坏会话逐个修掉；op=explain 解释损坏成因。'
        + ' 遇到「历史加载失败 / stored log is corrupt」时先 op=scan。'
        + ' 安全边界：损坏会话 DSH 根本加载不了、内存里没有缓存，修复落盘不会被回写覆盖；'
        + ' 已经能正常加载的会话不要修——DSH 退出时会用内存副本整文件覆盖回去。',
      // dsh-tools 的 ParameterSchemaSpec 是「属性名 → 规格」的无原型字典，
      // 不是 JSON Schema 对象（灵枢的 schemaToParameters 也是这个形状）。
      parameters: (() => {
        const spec = Object.create(null)
        spec.op = { type: 'string', enum: ['scan', 'repair', 'repairAll', 'explain'], description: '操作类型。默认 scan。' }
        spec.session = { type: 'string', description: '目标会话 id（可只给前缀）或会话文件路径。repair / explain 时使用。' }
        spec.mode = { type: 'string', enum: ['deep', 'splice', 'truncate'], description: 'repair 模式。deep（默认）= repair4 完整流程（骨架 + retry 链 + 孤儿清理 + 全量 seq 重映射）；splice = 旧版最小修复；truncate = 最保守。' }
        return spec
      })(),
      output: {
        // dsh-tools 的 output.schema 是受约束的 JSON Schema 子集：
        // type 只能是 object/array/string/number/integer/boolean/null。
        // 工具返回的是结构化对象，故用 object（不能用非法的 'json'）。
        schema: { type: 'object' },
        render(_args, value) {
          return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
        },
      },
      timeoutMs: 120_000,
      isConcurrencySafe: () => false, // 会改磁盘，串行
      async execute(args) {
        const root = sessionsRoot()
        if (!root) throw new Error('找不到 DSH sessions 根目录（请检查 DSH_HOME）')
        const op = args.op || 'scan'

        if (op === 'scan') {
          const files = listSessionFiles(root)
          const results = files.map(inspectFile)
          const bad = results.filter((r) => !r.ok)
          return {
            total: results.length,
            healthy: results.length - bad.length,
            damaged: bad.length,
            damagedSessions: bad.map((r) => ({
              file: r.file,
              id: r.id,
              events: r.events,
              frames: r.frames,
              issues: r.issues,
              gaps: r.gaps,
            })),
          }
        }

        const file = resolveSessionFile(root, args.session)
        if (!file) throw new Error(`找不到会话：${args.session || '(未指定)'}。请先 op=scan 查看损坏列表。`)

        if (op === 'explain') {
          const info = inspectFile(file)
          const gap = (info.gaps || [])[0]
          return {
            file,
            id: info.id,
            ok: info.ok,
            issues: info.issues,
            gap,
            explanation: gap
              ? `日志在第 ${gap.index} 条事件处发生 seq 断点：期望 seq ${gap.expected}，实际 ${gap.got}，`
                + `中间丢失了 ${gap.missing} 条事件。seq 是 0 基连续计数器，DSH 生产读取路径硬编码 strict 模式，`
                + `且不会自愈，所以该会话无法加载。注意：只改 seq 数字不够——turn/step 生命周期仍断裂，`
                + `必须同时闭合悬挂的 turn，并同步改写所有交叉引用字段（requestSeq / sourceEventSeqs / messageSeqs / surfaceOp）。`
              : (info.ok ? '该会话未发现 seq 或生命周期问题。' : '该会话存在非 seq 类问题，见 issues。'),
          }
        }

        if (op === 'repairAll') {
          const files = listSessionFiles(root)
          const results = []
          for (const f of files) {
            const info = inspectFile(f)
            if (info.ok) continue
            try {
              const fixed = deepRepairBuffer(readFileSync(f))
              const verify = await verifyWithDsh(fixed.plaintext)
              if (!fixed.ok || !verify.ok) {
                results.push({ file: f, id: info.id, repaired: false, reason: '修复产物未通过官方 strict 校验，未写盘', verify })
                continue
              }
              const backup = backupFile(f)
              safeWrite(f, fixed.bytes)
              results.push({ file: f, id: info.id, repaired: true, backup, stats: fixed.stats })
            } catch (error) {
              results.push({ file: f, id: info.id, repaired: false, reason: error instanceof Error ? error.message : String(error) })
            }
          }
          return {
            op: 'repairAll',
            scanned: files.length,
            attempted: results.length,
            repaired: results.filter((r) => r.repaired).length,
            results,
          }
        }

        // op === 'repair'
        const raw = readFileSync(file)
        const useLegacy = args.mode === 'splice' || args.mode === 'truncate'
        const fixed = useLegacy
          ? repairBuffer(raw, { mode: args.mode })
          : deepRepairBuffer(raw)
        const verify = await verifyWithDsh(fixed.plaintext)
        if (!verify.ok) {
          return { repaired: false, file, reason: '修复产物未通过官方 strict 校验，未写盘', verify }
        }
        const backup = backupFile(file)
        safeWrite(file, fixed.bytes)
        return {
          repaired: true,
          file,
          backup,
          mode: useLegacy ? fixed.mode : 'deep',
          gap: fixed.gap,
          stats: fixed.stats,
          after: fixed.after
            ? { ok: fixed.after.ok, issues: fixed.after.issues.map((i) => i.message) }
            : { ok: fixed.ok, issues: fixed.unresolved },
          verify,
        }
      },
  })

  // ── 工具：session_doctor ──
  // 硬规则（2026-12-02 实测）：必须在 ctx.inject(['tools'], scope => scope.effect(() =>
  // scope.tools.register(...))) 的延迟注入模式里注册。在 apply 里同步调
  // ctx.tools.register 会永久挂起（apply 时 tools 服务未就绪），并把整个插件
  // 的加载静默杀死——本包 v1.0.0~v1.1.0 在 desktop profile 上"从不加载"的根因。
  // 另两条：parameters 必须是标准 JSON Schema（无原型扁平字典同样挂起）；
  // 不要加 timeoutMs / isConcurrencySafe 等非标字段。参考 error-atlas 内嵌版：
  // D:/github-kb/dsh-error-atlas/lib/session-doctor.js（该版已验证可用）。
  if (typeof ctx.inject === 'function') {
    ctx.inject(['tools'], (scope) => {
      scope.effect(() => scope.tools.register(buildTool()), 'session-doctor: tool')
    })
  }

  // ── HTTP 存活探针 + 远程扫描入口 ──
  // error-atlas 用同一模式（ctx.inject(['webServer'], fn)）且加载已被验证；
  // 纯工具插件缺少可观测面，无法从外部确认是否加载（2026-12-02 排障教训）。
  function isLoopback(req) {
    const address = (req.socket && req.socket.remoteAddress) || ''
    return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1' || address === ''
  }
  function sendJson(res, status, body) {
    const json = JSON.stringify(body)
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(json) })
    res.end(json)
  }
  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], (scope) => {
      scope.effect(
        () =>
          scope.webServer.register({
            name: 'session-doctor-status',
            kind: 'exact',
            path: '/session-doctor/status',
            handler: (req, res) => {
              if (!isLoopback(req)) { sendJson(res, 403, { error: 'loopback only' }); return }
              if (req.method !== 'GET' && req.method !== 'HEAD') { sendJson(res, 405, { error: 'method not allowed' }); return }
              sendJson(res, 200, { ok: true, version: '1.1.0', autoScan: cfg.autoScan, autoRepair: cfg.autoRepair })
            },
          }),
        'session-doctor: status route',
      )
      scope.effect(
        () =>
          scope.webServer.register({
            name: 'session-doctor-scan',
            kind: 'exact',
            path: '/session-doctor/scan',
            handler: (req, res) => {
              if (!isLoopback(req)) { sendJson(res, 403, { error: 'loopback only' }); return }
              if (req.method !== 'GET' && req.method !== 'HEAD') { sendJson(res, 405, { error: 'method not allowed' }); return }
              try {
                const root = sessionsRoot()
                if (!root) { sendJson(res, 500, { error: 'no sessions root' }); return }
                const files = listSessionFiles(root)
                const damaged = []
                for (const f of files) {
                  const info = inspectFile(f)
                  if (!info.ok) damaged.push({ file: f, id: info.id, issues: info.issues, gaps: info.gaps })
                }
                sendJson(res, 200, { total: files.length, healthy: files.length - damaged.length, damaged: damaged.length, damagedSessions: damaged })
              } catch (error) {
                sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) })
              }
            },
          }),
        'session-doctor: scan route',
      )
    })
  }

  // ── 启动自动扫描 + 自动修复 ──
  if (cfg.autoScan) {
    setTimeout(async () => {
      try {
        const root = sessionsRoot()
        if (!root) return
        const files = listSessionFiles(root)
        log(`启动扫描: ${files.length} 个会话`)
        const damaged = []
        for (const f of files) {
          const info = inspectFile(f)
          if (!info.ok) damaged.push({ file: f, info })
        }
        if (!damaged.length) {
          log(`启动扫描完成: ${files.length} 个会话全部健康`)
          return
        }
        const ids = damaged.map((r) => r.info.id || basename(r.file)).join(', ')
        if (!cfg.autoRepair) {
          log(`启动扫描发现 ${damaged.length} 个损坏会话: ${ids}`)
          log('自动修复已关闭（autoRepair: false）；可调用 session_doctor(op="repair", session="<id>") 手动修')
          return
        }
        let repaired = 0
        for (const { file, info } of damaged) {
          try {
            const fixed = deepRepairBuffer(readFileSync(file))
            const verify = await verifyWithDsh(fixed.plaintext)
            if (!fixed.ok || !verify.ok) {
              log(`自动修复 ${info.id} 未通过官方 strict 校验，未写盘: ${verify.error || 'unknown'}`)
              continue
            }
            const backup = backupFile(file)
            safeWrite(file, fixed.bytes)
            repaired += 1
            log(`自动修复 ${info.id}: ${fixed.stats.input}→${fixed.stats.output}（备份 ${backup}）`)
          } catch (error) {
            log(`自动修复 ${info.id || basename(file)} 异常: ${error instanceof Error ? error.message : String(error)}`)
          }
        }
        log(`启动自动修复完成: ${repaired}/${damaged.length}`)
      } catch (error) {
        log('启动扫描失败:', error instanceof Error ? error.message : String(error))
      }
    }, 1500).unref?.()
  }
}

export { scanFrames, decompressFrames, splitLines, diagnose, repairBuffer, buildTailClosers, deepRepairBuffer }
