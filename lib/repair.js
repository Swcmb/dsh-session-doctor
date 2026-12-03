/**
 * DSH 会话日志诊断与修复。
 *
 * ── 这个模块解决什么问题 ────────────────────────────────────────────
 * DSH 的生产读取路径 `decodeCurrentGeneration()`（dsh-session-persistence-jsonl）
 * 对 `compression === "none"` 与 zstd **两条分支都硬编码**
 * `new SessionLogScanner(header, "strict")`，没有任何 env/config 开关把它放宽到
 * "recoverable"。因此日志一旦出现下列任一情况，会话就**永久无法加载**，且 DSH
 * 不会自愈：
 *
 *   1. seq 断点（seq gap）：`seq` 是 0 基连续计数器，校验为 `event.seq ===
 *      eventCount`；中间少了事件就会 `expected N, got M` 直接 throw。
 *   2. 残帧 / 撕裂尾（torn physical tail）：末帧不完整。
 *   3. 生命周期断裂：`Relationships.accept()` 要求 turn/step 成对闭合，且
 *      `turn/start` 的 turn 号必须等于 `nextTurn`（严格递增 1）。
 *
 * ── 为什么不能只改 seq 数字 ────────────────────────────────────────
 * `accept()` 同时校验配对关系：
 *   turn/start : openTurn 必须为 null 且 data.turn === nextTurn
 *   turn/end   : 必须有 openTurn 且 data.turn === openTurn 且 openStep === null
 *   step/start : 必须 turn 已开、step 未开、data.step === nextStep
 * 所以把 `617` 改成 `607` 会让 `assistant/attempt(turn=11, step=1)` 立刻撞上
 * requireStep 的「不属于任何打开着的 turn/step」。
 *
 * ── 修复策略：以「丢失段」为单位重排，而不是猜测内容 ──────────────
 * 断点处丢失的事件无法凭空还原，但**其后的事件全是真的**。所以我们：
 *   a) 以断点为界切开，丢弃断点前的截断尾巴（若它停在 turn 中途）；
 *   b) 用 DSH 自带的崩溃恢复语义补齐尾部（见 fix 的 tail 处理）；
 *   c) 把后续所有事件按新位置重新编号 —— 但**只改 seq 数字是不够的**，
 *      还要同步改写所有交叉引用的 seq 字段（requestSeq / sourceEventSeq /
 *      sourceEventSeqs / messageSeqs / surfaceOp.startSeq|endSeq），否则引用
 *      会指向错误的行。
 *
 * 本模块**不修改任何内容语义**：文本、工具结果、思考过程全部原样保留，
 * 只重排 seq 与交叉引用，并在必要时补一条官方语义的 interrupted 收尾。
 */

import { FrameError, compressFrame, decompressFrames, scanFrames, splitLines } from './frames.js'

/** 事件里所有引用「别的行的 seq」的字段名。重编号时必须同步改写。 */
const SEQ_REF_KEYS = ['requestSeq', 'sourceEventSeq']

/**
 * 官方 v3→v4 的 surface 折叠语义（session-format-v3-to-v4/relationships.ts#foldSurface）。
 * surface 是当前可见节点的有序 seq 列表；compaction/summary 的 shadowedSeqs 必须是
 * surface 的一个精确连续切片。历史 seq 重编号若只 remap 了 shadowedSeqs 而漏掉
 * shadowedRange（或把两个旧 seq 折叠成同一个），这条约束就会破裂，DSH strict 拒绝了。
 *
 * @param {Array<any>} events 事件数组（seq 已连续）
 * @returns {{ snapshots: Array<{index:number,seq:number,surface:number[]}>, invalid: Array<{index:number,seq:number,reason:string}> }}
 *   snapshots 记录每个 compaction 事件「处理前」的 surface 状态；invalid 记录校验失败项。
 */
export function simulateSurface(events) {
  const SURFACE_TYPES = new Set(['system/message', 'user/message', 'developer/message', 'assistant/message', 'tool/result'])
  const surface = []
  const snapshots = []
  const invalid = []
  let protectedHead
  for (let i = 0; i < events.length; i += 1) {
    const event = events[i]
    if (!event) continue
    // 镜像官方 foldSurface：append 入栈；replacement 用 startSeq/endSeq 定位后 splice。
    // compaction 事件不在 SURFACE_TYPES 内，foldSurface 对它是空操作，所以下面
    // 快照到的 surface 就是官方 span() 校验时使用的同一份基准。
    if (SURFACE_TYPES.has(event.type)) {
      if (event.surfaceOp === 'append') {
        if (event.type === 'system/message' && surface.length === 0) protectedHead = event.seq
        surface.push(event.seq)
      } else if (event.surfaceOp && typeof event.surfaceOp === 'object') {
        const first = surface.indexOf(event.surfaceOp.startSeq)
        const last = surface.indexOf(event.surfaceOp.endSeq)
        if (first >= 0 && last >= first) {
          const removed = surface.slice(first, last + 1)
          if (protectedHead !== undefined && removed.includes(protectedHead)) {
            // 官方：只有 system/message 且恰好替换单个节点时，保护头才能前移。
            if (event.type === 'system/message' && removed.length === 1) protectedHead = event.seq
          }
          surface.splice(first, last - first + 1, event.seq)
        }
      }
    }
    if (event.type === 'compaction/summary' || event.type === 'compaction/prune') {
      snapshots.push({ index: i, seq: event.seq, surface: surface.slice() })
      const range = event.data && event.data.shadowedRange
      const seqs = event.data && event.data.shadowedSeqs
      // 镜像官方 earlier()：range 端点必须严格早于当前事件 seq。
      const startValid = range && Number.isSafeInteger(range.start) && range.start < event.seq
      const endValid = range && Number.isSafeInteger(range.end) && range.end < event.seq
      const start = startValid ? surface.indexOf(range.start) : -1
      const end = endValid ? surface.indexOf(range.end) : -1
      const exact = start >= 0 && end >= start && Array.isArray(seqs)
        && seqs.length === end - start + 1
        && seqs.every((v, k) => v === surface[start + k])
        && !(protectedHead !== undefined && Array.isArray(seqs) && seqs.includes(protectedHead))
      if (!exact) {
        let reason = 'shadowedSeqs 与 surface 切片不一致'
        if (!startValid) reason = 'shadowedRange.start 非整数或不早于当前 seq'
        else if (!endValid) reason = 'shadowedRange.end 非整数或不早于当前 seq'
        else if (start < 0) reason = 'shadowedRange.start 不在当前 surface'
        else if (end < 0) reason = 'shadowedRange.end 不在当前 surface'
        else if (protectedHead !== undefined && Array.isArray(seqs) && seqs.includes(protectedHead)) reason = 'compaction 覆盖了受保护的系统头'
        else if (!Array.isArray(seqs)) reason = 'shadowedSeqs 不是数组'
        invalid.push({ index: i, seq: event.seq, reason })
      }
    }
  }
  return { snapshots, invalid }
}

/**
 * 用 simulateSurface 的快照重建某个 compaction 事件的 shadowedRange/shadowedSeqs。
 * 起点优先 shadowedRange.start、损坏时回退 seqs 首个可定位值；终点优先 shadowedRange.end、
 * 损坏时回退 seqs 尾部。产物是 surface 的精确连续切片（顺序、内容都由 surface 决定，
 * 不信任损坏的旧引用）。
 *
 * @returns {{range:object, seqs:number[], changed:boolean}|null}
 */
export function rebuildCompactionSpan(event, snapshot) {
  if (!event || !event.data || !Array.isArray(event.data.shadowedSeqs) || !snapshot) return null
  const seqs = event.data.shadowedSeqs
  const surface = snapshot.surface
  if (seqs.length === 0 || surface.length === 0) return null
  // 起点优先取 shadowedRange.start（官方语义里的真正起点），它通常在 surface 中；
  // 若它也损坏，再回退到 seqs 里第一个可定位值。不迷信 seqs[0]（可能被折叠坏）。
  const range = event.data.shadowedRange
  let startIdx = range && Number.isSafeInteger(range.start) ? surface.indexOf(range.start) : -1
  if (startIdx < 0) {
    for (let k = 0; k < seqs.length; k += 1) {
      const idx = surface.indexOf(seqs[k])
      if (idx >= 0) { startIdx = idx; break }
    }
  }
  // shadowedSeqs 是官方权威引用：若它头部落在 range.start 之前，说明 range 端点
  // 陈旧（典型于插入事件后的 seq 重编号），必须以 seqs 为准，不能截断。
  for (let k = 0; k < seqs.length; k += 1) {
    const idx = surface.indexOf(seqs[k])
    if (idx >= 0 && idx < startIdx) { startIdx = idx; break }
  }
  if (startIdx < 0) return null
  // 终点同理：先取 shadowedRange.end，再让 seqs 里更靠后的可定位值扩展它。
  // 真实样本 range.end=6673 已损坏，靠 seqs 尾部的 6671 定位出正确终点。
  let endIdx = range && Number.isSafeInteger(range.end) ? surface.indexOf(range.end) : -1
  for (let k = seqs.length - 1; k >= 0; k -= 1) {
    const idx = surface.indexOf(seqs[k])
    if (idx >= startIdx && idx > endIdx) { endIdx = idx; break }
  }
  if (endIdx < startIdx) {
    endIdx = startIdx
    for (let k = seqs.length - 1; k >= 0; k -= 1) {
      const idx = surface.indexOf(seqs[k])
      if (idx >= startIdx) { endIdx = idx; break }
    }
  }
  const rebuilt = surface.slice(startIdx, endIdx + 1)
  const newRange = { start: rebuilt[0], end: rebuilt[rebuilt.length - 1] }
  const old = event.data.shadowedRange
  const changed = !old || old.start !== newRange.start || old.end !== newRange.end
    || seqs.length !== rebuilt.length || seqs.some((v, k) => v !== rebuilt[k])
  return { range: newRange, seqs: rebuilt, changed }
}

/** DSH 官方解码对 sourceEventSeqs 的约束：展开区间后必须去重，且全部小于当前 seq。 */
export function flattenSeqRanges(value, maxEntries) {
  const values = []
  const issues = []
  let dropped = 0
  let hasRange = false
  if (!Array.isArray(value)) {
    issues.push({ kind: 'source-seqs-not-array', message: 'sourceEventSeqs 不是数组' })
    return { values, hasRange, issues, dropped: 1 }
  }
  for (const entry of value) {
    if (Array.isArray(entry)) {
      if (entry.length !== 2 || !Number.isSafeInteger(entry[0]) || !Number.isSafeInteger(entry[1])
        || Object.is(entry[0], -0) || Object.is(entry[1], -0)
        || entry[0] < 0 || entry[1] >= maxEntries || entry[0] > entry[1]) {
        issues.push({ kind: 'source-seqs-bad-range', message: 'sourceEventSeqs 区间不是合法 [start,end]' })
        dropped += 1
        continue
      }
      // 与官方 decodeSeqRanges 一致：区间长度不能吃掉当前 seq 之前的全部位置。
      if (entry[1] - entry[0] + 1 > maxEntries - values.length) {
        issues.push({ kind: 'source-seqs-range-exceeds', message: 'sourceEventSeqs 区间超出当前 seq 之前可用范围' })
        dropped += entry[1] - entry[0] + 1
        continue
      }
      hasRange = true
      for (let current = entry[0]; current <= entry[1]; current++) values.push(current)
      continue
    }
    if (!Number.isSafeInteger(entry) || Object.is(entry, -0) || entry < 0 || entry >= maxEntries) {
      issues.push({ kind: 'source-seqs-out-of-range', value: entry })
      dropped += 1
      continue
    }
    values.push(entry)
  }
  return { values, hasRange, issues, dropped }
}

/** 把去重后的 seq 列表压回 DSH 官方区间编码：连续 3 项以上写成 [start,end]。 */
function encodeSeqRanges(values) {
  const sorted = [...values].sort((a, b) => a - b)
  const output = []
  for (let index = 0; index < sorted.length;) {
    const start = sorted[index]
    let end = start
    while (index + 1 < sorted.length && sorted[index + 1] === end + 1) {
      index += 1
      end += 1
    }
    if (end - start >= 2) output.push([start, end])
    else if (end - start === 1) output.push(start, end)
    else output.push(start)
    index += 1
  }
  return output
}

/**
 * 修复 sourceEventSeqs 的重复 / 越界 / 区间重叠。
 * 不改语义：只丢弃重复或非法引用；非数组字段直接删除；需要重编码时按官方区间格式压缩。
 */
export function normalizeSourceEventSeqs(value, maxEntries) {
  // 官方 decodeSeqRanges 直接拒绝非数组；该字段是可选的，删除比猜一个值更安全。
  if (!Array.isArray(value)) {
    return { value: undefined, changed: true, dropped: 1, stats: { duplicates: 0, invalid: 1 } }
  }
  const flat = flattenSeqRanges(value, maxEntries)
  const seen = new Set()
  const unique = []
  for (const entry of flat.values) {
    if (!seen.has(entry)) {
      seen.add(entry)
      unique.push(entry)
    }
  }
  const duplicates = flat.values.length - unique.length
  const invalid = flat.dropped
  const originalStrict = unique.every((entry, index) => index === 0 || entry > unique[index - 1])
  if (duplicates === 0 && invalid === 0 && (!flat.hasRange || originalStrict)) {
    return { value, changed: false, dropped: 0, stats: { duplicates: 0, invalid: 0 } }
  }
  const output = flat.hasRange ? encodeSeqRanges(unique) : unique
  return {
    value: output,
    changed: true,
    dropped: duplicates + invalid,
    stats: { duplicates, invalid },
  }
}

/**
 * 递归改写一处值里所有 seq 引用。
 * @param {any} value 任意 JSON 值
 * @param {(oldSeq:number)=>number|undefined} remap 旧 seq → 新 seq；返回 undefined 表示该引用指向被丢弃的行
 * @returns {{value:any, dropped:number}} 改写后的值与被丢弃的引用计数
 */
function remapSeqRefs(value, remap) {
  let dropped = 0
  const walk = (node) => {
    if (Array.isArray(node)) return node.map(walk)
    if (node === null || typeof node !== 'object') return node
    const out = {}
    for (const [key, raw] of Object.entries(node)) {
      if (SEQ_REF_KEYS.includes(key) && typeof raw === 'number') {
        const next = remap(raw)
        if (next === undefined) { dropped += 1; continue } // 引用指向被丢弃行 → 整字段移除
        out[key] = next
        continue
      }
      // surfaceOp: { startSeq, endSeq } 指向被 shadow 的 surface 区间
      if ((key === 'startSeq' || key === 'endSeq') && typeof raw === 'number') {
        const next = remap(raw)
        if (next === undefined) { dropped += 1; continue }
        out[key] = next
        continue
      }
      // sourceEventSeqs / messageSeqs：数组，元素可能是数字或 [start, end] 区间对
      if ((key === 'sourceEventSeqs' || key === 'messageSeqs') && Array.isArray(raw)) {
        const mapped = []
        for (const item of raw) {
          if (typeof item === 'number') {
            const next = remap(item)
            if (next === undefined) { dropped += 1; continue }
            mapped.push(next)
          } else if (Array.isArray(item) && item.length === 2) {
            const a = remap(item[0])
            const b = remap(item[1])
            if (a === undefined || b === undefined || b < a) { dropped += 1; continue }
            mapped.push([a, b])
          } else {
            mapped.push(item)
          }
        }
        out[key] = mapped
        continue
      }
      out[key] = walk(raw)
    }
    return out
  }
  return { value: walk(value), dropped }
}

/** 从事件里取 turn/step 归属（不同事件类型字段位置略有差异）。 */
function ownerOf(event) {
  const data = event && typeof event.data === 'object' && event.data !== null ? event.data : {}
  return { turn: data.turn, step: data.step }
}

const GOAL_SNAPSHOT_OPERATIONS = new Set(['create', 'edit', 'pause', 'resume', 'complete', 'block'])
const GOAL_RESUMABLE_PHASES = new Set(['active', 'paused', 'blocked'])

/** 从事件负载里取出合法的 goal 快照；字段缺失时返回 undefined。 */
function readGoalSnapshot(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  if (typeof value.id !== 'string' || value.id.length === 0) return undefined
  if (!Number.isSafeInteger(value.revision) || value.revision < 1) return undefined
  if (typeof value.objective !== 'string' || value.objective.length === 0) return undefined
  if (typeof value.phase !== 'string' || !['active', 'paused', 'blocked', 'complete'].includes(value.phase)) return undefined
  if (!Number.isSafeInteger(value.maxGoalRounds) || value.maxGoalRounds < 1) return undefined
  return {
    id: value.id,
    revision: value.revision,
    objective: value.objective,
    phase: value.phase,
    maxGoalRounds: value.maxGoalRounds,
    ...value.phase === 'blocked' && value.blockedReason ? { blockedReason: value.blockedReason } : {},
  }
}

/**
 * 镜像官方 goal fold 的可诊断子集。
 *
 * DSH strict 的 goal projection 会把第一条非法 owned event 记成 failure，之后
 * 所有 host goal 访问都报 "goal replay failed at session event N"。这类损坏的
 * 典型成因不是 seq gap，而是目标已经 blocked/paused，却直接出现下一 revision
 * 的 goal round——中间的 goal/change resume 事件没有落盘。
 *
 * @param {Array<any>} events 事件数组（seq 应按顺序）
 * @param {{repair?: boolean}} [options] repair=true 时在可判定的 resume 缺口前补插事件
 * @returns {{ok: boolean, failures: Array<{seq:any,message:string,kind:string}>, events?: Array<any>, inserted: number}}
 */
export function scanGoalReplay(events, options = {}) {
  const repair = options.repair === true
  const output = []
  const failures = []
  let inserted = 0
  let current
  let roundsStarted = 0
  let createdAt
  let updatedAt
  const seenGoalIds = new Set()

  const applyChange = (event) => {
    const data = event.data
    if (!data || typeof data !== 'object' || data.kind !== 'goal/change') return 'goal/change 负载缺 kind'
    if (data.version !== 1) return `unsupported goal change version ${String(data.version)}`
    if (data.operation === 'clear') {
      if (!Number.isSafeInteger(data.clearedAt) || data.clearedAt < 0) return 'goal clear timestamp 非法'
      current = undefined
      roundsStarted = 0
      createdAt = undefined
      updatedAt = undefined
      return undefined
    }
    if (!Number.isSafeInteger(data.createdAt) || !Number.isSafeInteger(data.updatedAt)
      || !Number.isSafeInteger(data.roundsStarted)) return 'goal change 计数器不是安全整数'
    if (!GOAL_SNAPSHOT_OPERATIONS.has(data.operation)) return `goal change operation invalid: ${String(data.operation)}`
    const snapshot = readGoalSnapshot(data.goal)
    if (snapshot === undefined) return 'goal change goal 快照非法'
    if (data.operation === 'create') {
      if (snapshot.revision !== 1 || snapshot.phase !== 'active' || data.roundsStarted !== 0
        || seenGoalIds.has(snapshot.id)) return 'goal create 必须是全新 active revision-one 目标'
      seenGoalIds.add(snapshot.id)
    } else {
      if (current === undefined || snapshot.id !== current.id || snapshot.revision !== current.revision + 1
        || data.createdAt !== createdAt || data.updatedAt < updatedAt || data.roundsStarted !== roundsStarted) {
        return `goal ${data.operation} 未保留当前计数器或未推进一个 revision`
      }
      if (data.operation === 'resume'
        && (!GOAL_RESUMABLE_PHASES.has(current.phase) || snapshot.phase !== 'active')) {
        return 'goal resume 阶段转换非法'
      }
      if (data.operation === 'pause'
        && (current.phase !== 'active' || snapshot.phase !== 'paused')) return 'goal pause 阶段转换非法'
      if (data.operation === 'block'
        && (current.phase !== 'active' || snapshot.phase !== 'blocked')) return 'goal block 阶段转换非法'
      if (data.operation === 'complete' && snapshot.phase !== 'complete') return 'goal complete 阶段转换非法'
      if (data.operation === 'edit' && snapshot.phase !== current.phase) return 'goal edit 不允许改变阶段'
    }
    current = snapshot
    roundsStarted = data.roundsStarted
    createdAt = data.createdAt
    updatedAt = data.updatedAt
    return undefined
  }

  const applyGoalRound = (event, source) => {
    if (!Number.isSafeInteger(source.revision) || source.revision < 1
      || !Number.isSafeInteger(source.round) || source.round < 1) return 'goal message source 非法'
    if (current === undefined || current.phase !== 'active' || source.goalId !== current.id
      || source.revision !== current.revision || source.round !== roundsStarted + 1
      || source.round > current.maxGoalRounds) {
      return `goal round ${source.round} 不是 current active goal 的下一个 admitted round（revision ${source.revision}，已 admitted ${roundsStarted}）`
    }
    roundsStarted = source.round
    return undefined
  }

  for (const event of events) {
    if (event.type === 'goal/change') {
      const error = applyChange(event)
      if (error) failures.push({ seq: event.seq, kind: 'goal-change', message: error })
      output.push(event)
      continue
    }
    const source = event.type === 'user/message' ? event.data && event.data.source : undefined
    if (!source || source.kind !== 'goal') {
      output.push(event)
      continue
    }
    let error = applyGoalRound(event, source)
    if (error && repair && current !== undefined && source.goalId === current.id
      && GOAL_RESUMABLE_PHASES.has(current.phase)
      && Number.isSafeInteger(source.revision) && source.revision > current.revision
      && Number.isSafeInteger(source.round) && source.round === roundsStarted + 1
      && source.round <= current.maxGoalRounds) {
      const timestamp = Number.isSafeInteger(event.time) ? Math.max(updatedAt ?? 0, event.time) : (updatedAt ?? 0)
      while (current.revision < source.revision) {
        const resume = {
          seq: -1,
          type: 'goal/change',
          time: timestamp,
          data: {
            kind: 'goal/change',
            version: 1,
            operation: 'resume',
            goal: {
              id: current.id,
              revision: current.revision + 1,
              objective: current.objective,
              phase: 'active',
              maxGoalRounds: current.maxGoalRounds,
            },
            roundsStarted,
            createdAt,
            updatedAt: timestamp,
          },
        }
        output.push(resume)
        inserted += 1
        const resumeError = applyChange(resume)
        if (resumeError) {
          failures.push({ seq: event.seq, kind: 'goal-change', message: `补插 resume 失败：${resumeError}` })
          break
        }
      }
      error = applyGoalRound(event, source)
    }
    if (error) failures.push({ seq: event.seq, kind: 'goal-round', message: error })
    output.push(event)
  }

  return { ok: failures.length === 0, failures, events: repair ? output : undefined, inserted }
}

/**
 * 扫描一遍事件流，得到生命周期状态与所有问题。
 *
 * @param {Array<any>} events 事件数组（seq 已按 0 基连续）
 * @returns {object} 诊断结果
 */
export function diagnose(events) {
  const issues = []
  const gaps = []

  // ── 1. seq 连续性 ──
  let lastSeq = -1
  for (let i = 0; i < events.length; i++) {
    const seq = events[i] && typeof events[i].seq === 'number' ? events[i].seq : undefined
    if (seq === undefined) {
      issues.push({ kind: 'missing-seq', index: i, message: `事件 #${i} 缺少 seq 字段` })
      continue
    }
    if (seq !== i) {
      const expected = lastSeq + 1
      gaps.push({ index: i, expected, got: seq, missing: seq - expected })
      issues.push({
        kind: 'seq-gap',
        index: i,
        expected,
        got: seq,
        missing: seq - expected,
        type: events[i].type,
        message: `第 ${i} 条 seq 断点：期望 ${expected}，实际 ${seq}（丢失 ${seq - expected} 条）`,
      })
      // 一旦出现断点，后续 i 与 seq 的对应关系全部失效，跳过连续性检查
      break
    }
    lastSeq = seq
  }

  // ── 2. 生命周期配对（用真实 seq 配对，而不是数组下标）──
  let openTurn = null
  let openStep = null
  let nextTurn = 1
  let nextStep = 1
  const lifecycle = []
  for (const event of events) {
    const type = event && event.type
    const { turn, step } = ownerOf(event)
    switch (type) {
      case 'turn/start': {
        if (openTurn !== null) {
          lifecycle.push({
            kind: 'turn-start-while-open',
            seq: event.seq,
            message: `turn/start(${turn}) 在前一个 turn(${openTurn}) 尚未闭合时开始`,
          })
        }
        if (turn !== nextTurn) {
          lifecycle.push({
            kind: 'turn-number-jump',
            seq: event.seq,
            message: `turn/start(${turn}) 未按递增 1 开始（期望 ${nextTurn}）`,
          })
        }
        openTurn = turn
        openStep = null
        nextStep = 1
        nextTurn = turn + 1
        break
      }
      case 'turn/end': {
        if (openTurn === null) {
          lifecycle.push({
            kind: 'turn-end-without-open',
            seq: event.seq,
            message: `turn/end(${turn}) 没有对应的打开着的 turn`,
          })
        } else if (turn !== openTurn) {
          lifecycle.push({
            kind: 'turn-end-mismatch',
            seq: event.seq,
            message: `turn/end(${turn}) 与打开着的 turn(${openTurn}) 不匹配`,
          })
        } else if (openStep !== null) {
          lifecycle.push({
            kind: 'turn-end-crosses-step',
            seq: event.seq,
            message: `turn/end(${turn}) 跨过未闭合的 step(${openStep})`,
          })
        }
        openTurn = null
        openStep = null
        break
      }
      case 'step/start': {
        if (openTurn === null) {
          lifecycle.push({ kind: 'step-start-outside-turn', seq: event.seq, message: `step/start(${turn},${step}) 不在任何 turn 内` })
        } else if (openStep !== null) {
          lifecycle.push({
            kind: 'step-start-while-open',
            seq: event.seq,
            message: `step/start(${turn},${step}) 在前一个 step(${openStep}) 未闭合时开始`,
          })
        } else if (turn !== openTurn) {
          lifecycle.push({ kind: 'step-turn-mismatch', seq: event.seq, message: `step/start(${turn},${step}) 的 turn 与打开着的 ${openTurn} 不符` })
        }
        openStep = step
        nextStep = (typeof step === 'number' ? step : nextStep) + 1
        break
      }
      case 'step/end': {
        if (openStep === null) {
          lifecycle.push({ kind: 'step-end-without-open', seq: event.seq, message: `step/end(${turn},${step}) 没有打开着的 step` })
        } else if (step !== openStep) {
          lifecycle.push({ kind: 'step-end-mismatch', seq: event.seq, message: `step/end(${turn},${step}) 与打开着的 step(${openStep}) 不符` })
        }
        openStep = null
        break
      }
      default:
        break
    }
  }

  // ── 3. sourceEventSeqs 唯一性与越界 ──
  // DSH strict 会展开 [start,end] 区间，再要求每个来源 seq 唯一且 < 当前 seq。
  // 这类损坏不表现为 seq gap，旧版 diagnose 会把它判成健康，导致自动修复不触发。
  for (let i = 0; i < events.length; i++) {
    const event = events[i]
    if (!event || event.sourceEventSeqs === undefined) continue
    const limit = typeof event.seq === 'number' ? event.seq : i
    const flat = flattenSeqRanges(event.sourceEventSeqs, limit)
    const seen = new Set()
    const duplicates = []
    for (const entry of flat.values) {
      if (seen.has(entry)) duplicates.push(entry)
      seen.add(entry)
    }
    const nonIncreasing = flat.hasRange && flat.values.some((entry, index) => index > 0 && entry <= flat.values[index - 1])
    if (flat.issues.length === 0 && duplicates.length === 0 && !nonIncreasing) continue
    const detail = [
      duplicates.length ? `${duplicates.length} 个重复 seq（示例 ${duplicates.slice(0, 3).join(',')}）` : '',
      flat.issues.length ? `${flat.issues.length} 个非法/越界条目` : '',
      nonIncreasing ? '区间未按严格递增排列' : '',
    ].filter(Boolean).join('，')
    issues.push({
      kind: 'source-event-seqs',
      index: i,
      seq: event.seq,
      message: `seq ${event.seq}（数组第 ${i} 条）sourceEventSeqs 非法：${detail}；DSH strict 要求去重且全部小于当前 seq`,
    })
  }

  // ── 4. compaction shadowedSpan 精确性 ──
  // DSH v3→v4 要求 shadowedSeqs 精确等于 surface 的连续切片。历史 seq 重编号
  // 若漏改 shadowedRange 或把两个旧 seq 折叠成一个，就会破裂且 old diagnose 漏判。
  const surfaceCheck = simulateSurface(events)
  for (const bad of surfaceCheck.invalid) {
    issues.push({
      kind: 'compaction-span',
      index: bad.index,
      seq: bad.seq,
      message: `seq ${bad.seq}（数组第 ${bad.index} 条）compaction shadowedSpan 非法：${bad.reason}；DSH strict 要求精确匹配当前 surface 连续切片`,
    })
  }

  // ── 5. goal replay：goal round 必须属于当前 active goal 的下一个 admitted round ──
  // 典型损坏是 blocked/paused 之后直接出现下一 revision 的 round，中间的
  // goal/change resume 没有落盘；host 侧表现为 goal replay failed。
  const goalReplay = scanGoalReplay(events)
  for (const bad of goalReplay.failures.slice(0, 20)) {
    issues.push({
      kind: 'goal-replay',
      seq: bad.seq,
      message: `seq ${bad.seq} goal replay 损坏：${bad.message}`,
    })
  }

  // ── 6. 末尾悬挂 ──
  const tail = { openTurn, openStep }

  issues.push(...lifecycle)

  return {
    ok: issues.length === 0,
    eventCount: events.length,
    issues,
    gaps,
    tail,
    needsTailClosers: openTurn !== null,
  }
}

/**
 * 给悬挂的尾部补官方语义的收尾事件。
 *
 * 与 DSH 的 `interruptedTurnClosers()`（@deepseek-ai/dsh-session）语义一致：
 * 若 step 还开着，先 `step/end`；再 `turn/end` 带 `reason: { kind: "interrupted" }`。
 * 这两条是**合成事件**，不会凭空造内容，只是让生命周期合法闭合。
 *
 * @param {number} startSeq 新的起始 seq
 * @param {{openTurn:number|null, openStep:number|null}} tail diagnose 得到的尾部状态
 * @param {number} time 收尾事件的时间戳（用最后一条真实事件的时间，保持单调）
 * @returns {Array<any>} 合成事件
 */
export function buildTailClosers(startSeq, tail, time) {
  const closers = []
  let seq = startSeq
  if (tail.openTurn === null) return closers
  if (tail.openStep !== null) {
    closers.push({ type: 'step/end', seq: seq++, time, data: { turn: tail.openTurn, step: tail.openStep } })
  }
  closers.push({
    type: 'turn/end',
    seq: seq++,
    time,
    data: { turn: tail.openTurn, reason: { kind: 'interrupted' } },
  })
  return closers
}

/**
 * 核心修复：给定原始 plaintext，产出可被 strict 模式接受的 plaintext。
 *
 * 修复策略分两种：
 *
 *   mode = "truncate"（默认，最保守）
 *     丢弃断点及之后的所有事件，把断点前的中断尾巴用官方语义闭合。
 *     适用于断点之后没有值得保留的内容（例如只有自动重试空转）。
 *
 *   mode = "splice"（保留尽可能多的真实内容）
 *     保留断点之前的事件 + 断点**之后**的全部事件，重新编号，并在接缝处
 *     补齐生命周期（把断点前的悬挂 turn 用 interrupted 收尾，让后续事件
 *     以新的 turn 号继续）。
 *     适用于断点之后还有大量真实对话记录。
 *
 * 两种模式都不改动任何事件的内容语义。
 *
 * @param {Buffer} plaintext 原始 plaintext
 * @param {object} [options]
 * @param {'truncate'|'splice'} [options.mode]
 * @returns {object} 修复结果
 */
export function repairPlaintext(plaintext, options = {}) {
  const mode = options.mode === 'splice' ? 'splice' : 'truncate'
  const { headerText, header, lines } = splitLines(plaintext)

  const events = []
  const parseErrors = []
  for (let i = 0; i < lines.length; i++) {
    try {
      events.push(JSON.parse(lines[i]))
    } catch (error) {
      parseErrors.push({
        index: i,
        message: `第 ${i} 行无法解析为 JSON（这是物理损坏，不是 seq 问题）：${error instanceof Error ? error.message : String(error)}`,
      })
    }
  }

  const before = diagnose(events)
  // 第 0 个断点即为切分点；无断点时只修尾部悬挂
  const gap = before.gaps.length > 0 ? before.gaps[0] : null

  let kept
  let dropped = []
  let closers = []
  let spliceInfo = null

  if (gap === null) {
    // 没有 seq 断点：只需处理尾部悬挂
    kept = events.slice()
    const tailState = before.tail
    if (tailState.openTurn !== null) {
      const lastTime = kept.length > 0 ? kept[kept.length - 1].time : Date.now()
      closers = buildTailClosers(kept.length, tailState, lastTime)
      kept = kept.concat(closers)
    }
  } else if (mode === 'truncate') {
    kept = events.slice(0, gap.index)
    dropped = events.slice(gap.index)
    const pre = diagnose(kept)
    if (pre.tail.openTurn !== null) {
      const lastTime = kept.length > 0 ? kept[kept.length - 1].time : Date.now()
      closers = buildTailClosers(kept.length, pre.tail, lastTime)
      kept = kept.concat(closers)
    }
  } else {
    // splice：保留断点之后的事件，重建生命周期。
    //
    // 难点在于接缝两侧的 turn 号关系，分两种情况：
    //
    //   A. 断点落在 turn **内部**（head 末尾 turn 还开着）。
    //      此时 body 开头那几条属于「那个已被 closers 关闭的 turn」的残留，
    //      它们是孤儿片段（前面的 step/assistant 已丢失，留着也接不上生命周期），
    //      因此丢弃到 body 里第一个 turn/start 之前，从干净的 turn 边界续接。
    //      —— 这正是 b27a0100 的形态（turn 23 的 step 3 整段丢失）。
    //
    //   B. 断点落在 turn **之间**（head 末尾 turn 已正常闭合）。
    //      body 全部保留，turn 号天然衔接，无需平移。
    //      —— 这正是 d9969231 的形态（只丢了 turn 之间的间隔事件）。
    const head = events.slice(0, gap.index)
    const bodyAll = events.slice(gap.index)
    const preHead = diagnose(head)
    kept = head.slice()
    if (preHead.tail.openTurn !== null) {
      const lastTime = kept.length > 0 ? kept[kept.length - 1].time : Date.now()
      closers = buildTailClosers(kept.length, preHead.tail, lastTime)
      kept = kept.concat(closers)
    }

    // 只在情况 A 下裁掉孤儿残段
    let body = bodyAll
    let orphanDropped = 0
    if (preHead.tail.openTurn !== null) {
      const firstBoundary = bodyAll.findIndex((event) => event.type === 'turn/start')
      if (firstBoundary > 0) {
        dropped = bodyAll.slice(0, firstBoundary)
        orphanDropped = firstBoundary
        body = bodyAll.slice(firstBoundary)
      }
    }

    // head 里出现过的最大 turn 号 + 1，就是接缝后应该开始的 turn 号
    const expectedNextTurn = maxTurn(head) + 1
    const bodyFirstTurn = minTurn(body)
    const offset = bodyFirstTurn === null ? 0 : expectedNextTurn - bodyFirstTurn
    for (const event of body) {
      kept.push(shiftTurnNumbers(event, offset))
    }
    spliceInfo = { orphanDropped, offset, expectedNextTurn, bodyFirstTurn }

    const tailState = diagnose(kept).tail
    if (tailState.openTurn !== null) {
      const lastTime = kept.length > 0 ? kept[kept.length - 1].time : Date.now()
      const more = buildTailClosers(kept.length, tailState, lastTime)
      closers = closers.concat(more)
      kept = kept.concat(more)
    }
  }

  // ── 重编号：seq 必须 0 基连续；同时改写所有交叉引用 ──
  const oldToNew = new Map()
  const renumbered = []
  for (let newSeq = 0; newSeq < kept.length; newSeq++) {
    const event = kept[newSeq]
    if (typeof event.seq === 'number') oldToNew.set(event.seq, newSeq)
  }
  // 被丢弃行的旧 seq → 映射到「原本紧随其后」的那一行的新位置，用于让区间引用不至于失效
  let refDropped = 0
  for (let newSeq = 0; newSeq < kept.length; newSeq++) {
    const event = kept[newSeq]
    const { value, dropped: d } = remapSeqRefs(event, (oldSeq) => oldToNew.get(oldSeq))
    refDropped += d
    renumbered.push({ ...value, seq: newSeq })
  }

  const outLines = [headerText, ...renumbered.map((e) => JSON.stringify(e))]
  const out = Buffer.from(outLines.join('\n') + '\n', 'utf8')

  return {
    plaintext: out,
    header,
    mode,
    gap,
    spliceInfo,
    parseErrors,
    before,
    after: diagnose(renumbered),
    stats: {
      originalEvents: events.length,
      keptEvents: renumbered.length,
      syntheticClosers: closers.length,
      droppedEvents: dropped.length,
      droppedRefs: refDropped,
      bytesBefore: plaintext.length,
      bytesAfter: out.length,
    },
  }
}

/** 取事件流里最大的 turn 号。 */
function maxTurn(events) {
  let max = 0
  for (const event of events) {
    const { turn } = ownerOf(event)
    if (typeof turn === 'number' && turn > max) max = turn
  }
  return max
}

/** 取事件流里最小的 turn 号。 */
function minTurn(events) {
  let min = null
  for (const event of events) {
    const { turn } = ownerOf(event)
    if (typeof turn === 'number' && (min === null || turn < min)) min = turn
  }
  return min
}

/**
 * 把一个事件的 turn/step 号平移。
 * 只动 turn/step 归属字段，不动 seq（seq 由重编号阶段统一处理）。
 */
function shiftTurnNumbers(event, offset) {
  if (offset === 0) return event
  const shiftData = (data) => {
    if (data === null || typeof data !== 'object' || Array.isArray(data)) return data
    const out = { ...data }
    if (typeof out.turn === 'number') out.turn += offset
    return out
  }
  const out = { ...event }
  if (out.data !== undefined) out.data = shiftData(out.data)
  // message 里的内容原样保留，不碰
  return out
}

/**
 * 修复一个磁盘上的会话文件（内存中完成，不做 IO 决策）。
 *
 * @param {Buffer} buffer 会话文件原始字节
 * @param {object} [options] 透传给 repairPlaintext
 * @returns {object} 含 repairedBytes 与诊断信息
 */
export function repairBuffer(buffer, options = {}) {
  const container = decompressFrames(buffer)
  const fixed = repairPlaintext(container.plaintext, options)

  // 重新打包：帧 1 = header 独立帧，随后按每帧 ≤ MAX_FRAME_LINES 行切分。
  // 这里**不复用原帧字节**，因为重编号改了内容，原帧已失效；但完整未改动的
  // 前缀仍可复用——由 repairFile 侧判断。
  const lines = fixed.plaintext.toString('utf8').split('\n')
  const headerText = lines[0] + '\n'
  const bodyLines = lines.slice(1).filter((line) => line.length > 0)
  const frames = []
  for (let i = 0; i < bodyLines.length; i += MAX_FRAME_LINES) {
    const chunk = bodyLines.slice(i, i + MAX_FRAME_LINES)
    frames.push({ text: chunk.join('\n') + '\n' })
  }
  const repaired = encodeFramesSafe({ headerText, frames })
  return { ...fixed, bytes: repaired, originalFrames: container.frames.length }
}

/** 单个正文帧最多承载的行数（过大会失去增量写的意义，过小帧头开销高）。 */
const MAX_FRAME_LINES = 32

/** encodeFrames 的包装，统一错误类型。 */
function encodeFramesSafe(spec) {
  const chunks = [compressFrame(spec.headerText)]
  for (const frame of spec.frames) chunks.push(compressFrame(frame.text))
  return Buffer.concat(chunks)
}

export { SEQ_REF_KEYS, scanFrames, splitLines, FrameError }