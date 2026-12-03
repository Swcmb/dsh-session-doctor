/**
 * @swcmb/dsh-session-doctor · deep repair（v2 算法）。
 *
 * 源自 2026-11-28 ~ 2026-12-01 对本机 216+ 个会话、三轮共 19 个真实损坏样本的
 * 实战修复脚本（repair4.mjs）。与 lib/repair.js 的 splice / truncate 相比，deep
 * 模式多四步实战证明必需的能力：
 *
 *   1. 孤儿工具事件清理——advertise 它的 assistant/message 落在 gap 里时，
 *      tool/call / tool/result 本身无法通过校验，直接丢弃；
 *   2. llm/retry 链补全——只有 llm/retry-started 没有 llm/retry 的链会卡住
 *      strict 恢复；从最近的 request/header 恢复 provider 后按样本补插；
 *   3. turn/step 生命周期骨架插入——在断点处补 step/end → step/start（→
 *      turn 边界），否则官方 strict 校验能过、host resume 仍会报
 *      "does not match an open turn and step"；
 *   4. 全量 seq 引用重映射——重编号后把嵌套在任意层级的 *Seq 数字引用
 *      （requestSeq / sourceEventSeqs / messageSeqs …）一并改写，悬空引用
 *      回落到最近的存活 seq。
 *
 * 全程不改任何业务内容：插入的只有官方语义的结构事件（骨架 / interrupted
 * tool 收尾 / llm/retry 补齐），其余事件原样保留、仅重排 seq。
 *
 * 输出保持 zstd 多帧容器形状（每帧行数与原文件一致），保证 DSH 读侧的
 * 「帧 1 = 独立 header 帧」「无残帧」约束不被破坏。
 */
import { encodeFrames, decompressFrames, splitLines } from './frames.js'
import { flattenSeqRanges, normalizeSourceEventSeqs, rebuildCompactionSpan, scanGoalReplay, simulateSurface } from './repair.js'

/**
 * 统计事件流里违反官方 strict 的 sourceEventSeqs 条数。
 * 导出以便回归测试验证「能检测出非法」，而不只是验证「修复后为 0」。
 */
export function countInvalidSourceEventSeqs(events, report) {
  let invalidCount = 0
  for (const event of events) {
    if (event.sourceEventSeqs === undefined) continue
    const flat = flattenSeqRanges(event.sourceEventSeqs, event.seq)
    const seen = new Set()
    let invalid = flat.issues.length > 0
    for (const value of flat.values) {
      if (value >= event.seq || seen.has(value)) invalid = true
      seen.add(value)
    }
    if (flat.hasRange && flat.values.some((value, index) => index > 0 && value <= flat.values[index - 1])) invalid = true
    if (invalid) {
      invalidCount += 1
      if (report) report(event.seq)
    }
  }
  return invalidCount
}

/**
 * @param {Buffer} raw 原始 session.v4.jsonl.zstd 容器
 * @returns {{ bytes: Buffer, plaintext: Buffer, ok: boolean,
 *            stats: { input: number, output: number, orphanDropped: number,
 *                     skeletonInserted: number, retryInserted: number,
 *                     refsRewritten: number, dangling: number, unresolved: number,
 *                     sourceSeqsNormalized: number, sourceSeqsDropped: number,
 *                     sourceSeqsInvalid: number, compactionSpansRebuilt: number,
 *                     compactionSpansInvalid: number, goalResumesInserted: number,
 *                     goalReplayFailures: number, frames: number, contiguous: boolean },
 *            unresolved: string[], log: string[] }}
 *   产物必须本函数自检 ok（含 compactionSpansInvalid）且再过 verifyWithDsh 才允许落盘。
 *   注意 verifyWithDsh 对 native v4 用 validation:'transformed'，只查 codec 不做 v3→v4
 *   span() 关系校验，所以 compaction span 的正确性由本模块的自检（镜像官方 foldSurface）
 *   负责，不能依赖 verifyWithDsh。
 */
export function deepRepairBuffer(raw) {
  const log = []
  const say = (line) => log.push(line)

  const c = decompressFrames(raw)
  const { headerText, lines } = splitLines(c.plaintext)
  let evs = lines.map((l) => JSON.parse(l))
  const input = evs.length

  // ── 0a. 丢弃孤儿工具事件 ──────────────────────────────────────────
  let orphanDropped = 0
  {
    const advertised = new Set()
    const keep = []
    let dropped = 0
    for (const e of evs) {
      if (e.type === 'assistant/message') {
        for (const block of e.data?.message?.content ?? []) {
          if (block?.type === 'tool-call' && block.id) advertised.add(block.id)
        }
        keep.push(e)
        continue
      }
      if (e.type === 'tool/call' || (e.type === 'tool/result' && e.surfaceOp === 'append')) {
        const id = e.type === 'tool/call' ? e.data?.callId : e.data?.message?.toolCallId
        const orphan = id && !advertised.has(id)
        // interrupted-tool-result 是我们自己（或上游）补的结构收尾，不算孤儿。
        const repair = e.type === 'tool/result'
          && e.data?.error?.code === 'TOOL_NOT_STARTED'
          && String(e.data?.message?.id ?? '').startsWith(`interrupted-tool-result-${id}-`)
        if (orphan && !repair) {
          say(`drop orphan ${e.type} ${id} at seq ${e.seq} (advertising message is inside the gap)`)
          dropped += 1
          continue
        }
      }
      keep.push(e)
    }
    if (dropped) {
      evs = keep
      say(`orphan tool events dropped: ${dropped} | events now: ${evs.length}`)
    }
    orphanDropped = dropped
  }

  // ── 0b. retry 链盘点（插入推迟到骨架就位之后）─────────────────────
  const retryPlans = []
  {
    const scheduled = new Map()
    const needed = new Map()
    const samples = new Map()
    const fallback = new Map()
    for (const e of evs) {
      if (e.type !== 'llm/retry' && e.type !== 'llm/retry-started') continue
      const id = e.data?.retryId
      if (id === undefined) continue
      if (!needed.has(id)) needed.set(id, new Set())
      needed.get(id).add(e.data.retry)
      if (e.type === 'llm/retry') {
        if (!scheduled.has(id)) scheduled.set(id, new Set())
        scheduled.get(id).add(e.data.retry)
        samples.set(id, e.data)
      } else fallback.set(id, e.data)
    }
    for (const [id, attempts] of needed) {
      const have = scheduled.get(id) ?? new Set()
      const top = Math.max(...attempts)
      const missing = []
      for (let k = 1; k <= top; k++) if (!have.has(k)) missing.push(k)
      if (!missing.length) continue
      const sample = samples.get(id) ?? fallback.get(id)
      if (!sample) continue
      retryPlans.push({ id, missing, sample })
      say(`retry chain ${String(id).slice(0, 8)}: needs llm/retry attempts ${missing.join(',')}`)
    }
  }

  // ── 1. turn/step 状态机扫描，收集骨架插入 ─────────────────────────
  const inserts = []
  const unresolved = []
  let turn = null
  let step = null
  let nextTurn = 1
  let nextStep = 1
  const mk = (type, data, time) => ({ seq: -1, type, time, data })

  const openTools = new Map()
  function flushTools(at, stamp) {
    if (openTools.size === 0) return
    for (const [callId, info] of openTools) {
      inserts.push({
        at,
        ev: { ...mk('tool/result', {
          turn, step,
          error: { name: 'ToolNotStartedError', code: 'TOOL_NOT_STARTED' },
          message: {
            role: 'tool', source: { kind: 'tool', callId }, toolCallId: callId,
            content: [{ type: 'text', text: 'The tool call was interrupted before the Harness recorded it as started. Retry it if it is still needed.' }],
            isError: true, id: `interrupted-tool-result-${callId}-0`,
          },
        }, stamp), surfaceOp: 'append' },
      })
      say(`flushed unresolved tool ${callId} (name=${info.name}) at idx ${at}`)
    }
    openTools.clear()
  }

  function closeStep(at, stamp, emit = true) {
    if (step === null) return
    flushTools(at, stamp)
    if (emit) inserts.push({ at, ev: mk('step/end', { turn, step }, stamp) })
    step = null
    nextStep += 1
  }
  function closeTurn(at, stamp, emit = true) {
    if (turn === null) return
    closeStep(at, stamp, emit)
    flushTools(at, stamp)
    if (emit) inserts.push({ at, ev: mk('turn/end', { turn }, stamp) })
    nextTurn = turn + 1
    turn = null
  }
  function ensureTurn(target, at, stamp, label) {
    if (turn === target) return true
    if (turn !== null) closeTurn(at, stamp)
    while (nextTurn < target) {
      inserts.push({ at, ev: mk('turn/start', { turn: nextTurn }, stamp) })
      inserts.push({ at, ev: mk('turn/end', { turn: nextTurn }, stamp) })
      nextTurn += 1
    }
    if (target === nextTurn) {
      inserts.push({ at, ev: mk('turn/start', { turn: target }, stamp) })
      turn = target
      step = null
      nextStep = 1
      nextTurn = target + 1
      return true
    }
    unresolved.push(`${label} wants turn ${target} but nextTurn=${nextTurn}`)
    return false
  }
  function openStepTo(target, at, stamp, label, emitStart = true) {
    if (step === target) return true
    if (step !== null) closeStep(at, stamp)
    while (nextStep < target) {
      inserts.push({ at, ev: mk('step/start', { turn, step: nextStep }, stamp) })
      inserts.push({ at, ev: mk('step/end', { turn, step: nextStep }, stamp) })
      nextStep += 1
    }
    if (target === nextStep) {
      if (emitStart) inserts.push({ at, ev: mk('step/start', { turn, step: target }, stamp) })
      step = target
      return true
    }
    unresolved.push(`${label} wants step ${target} but nextStep=${nextStep}`)
    return false
  }

  const TURN_SCOPED = new Set(['assistant/message', 'tool/call', 'tool/result', 'system/message', 'developer/message', 'assistant/attempt', 'request/header', 'request/context', 'llm/retry', 'llm/retry-started'])
  const STEP_SCOPED = new Set(['assistant/message', 'tool/call', 'tool/result', 'system/message', 'developer/message', 'assistant/attempt', 'llm/retry-started'])

  for (let i = 0; i < evs.length; i++) {
    const e = evs[i]
    const d = e.data || {}
    const prevTime = evs[i - 1]?.time ?? e.time
    const stamp = Math.min(prevTime + 1, e.time)
    const hasTurn = typeof d.turn === 'number'
    const hasStep = typeof d.step === 'number'
    const label = `seq ${e.seq} (${e.type})`

    if (e.type === 'turn/start') {
      if (turn !== null) closeTurn(i, stamp)
      while (nextTurn < d.turn) {
        inserts.push({ at: i, ev: mk('turn/start', { turn: nextTurn }, stamp) })
        inserts.push({ at: i, ev: mk('turn/end', { turn: nextTurn }, stamp) })
        nextTurn += 1
      }
      if (d.turn !== nextTurn) unresolved.push(`${label} declares turn ${d.turn} but nextTurn=${nextTurn}`)
      turn = d.turn
      step = null
      nextStep = 1
      nextTurn = d.turn + 1
      continue
    }
    if (e.type === 'turn/end') {
      if (turn !== d.turn) unresolved.push(`${label} declares turn ${d.turn} but open turn=${turn}`)
      closeTurn(i, stamp, false)
      nextTurn = d.turn + 1
      continue
    }
    if (e.type === 'step/start') {
      if (!hasTurn || !ensureTurn(d.turn, i, stamp, label)) { unresolved.push(`${label} outside a turn`); continue }
      if (hasStep && !openStepTo(d.step, i, stamp, label, false)) continue
      continue
    }
    if (e.type === 'step/end') {
      if (!hasTurn || !ensureTurn(d.turn, i, stamp, label)) { unresolved.push(`${label} outside a turn`); continue }
      if (hasStep && !openStepTo(d.step, i, stamp, label, true)) continue
      closeStep(i, stamp, false)
      continue
    }

    if (hasTurn && TURN_SCOPED.has(e.type)) ensureTurn(d.turn, i, stamp, label)
    if (hasStep && turn !== null && STEP_SCOPED.has(e.type)) openStepTo(d.step, i, stamp, label)

    if (e.type === 'assistant/message') {
      for (const block of d.message?.content ?? []) {
        if (block?.type === 'tool-call' && block.id) openTools.set(block.id, { name: block.name, arguments: block.arguments, started: false })
      }
    } else if (e.type === 'tool/call') {
      const entry = openTools.get(d.callId)
      if (entry) entry.started = true
    } else if (e.type === 'tool/result') {
      const id = d.message?.toolCallId
      if (id) openTools.delete(id)
    }
  }
  const skeletonInserted = inserts.length
  say(`skeleton insertions: ${skeletonInserted}`)
  if (unresolved.length) {
    say(`UNRESOLVED: ${unresolved.length}`)
    for (const u of unresolved.slice(0, 20)) say(`  ! ${u}`)
  }

  // ── 2. splice 插入 ────────────────────────────────────────────────
  const merged = []
  let cursor = 0
  for (let i = 0; i <= evs.length; i++) {
    while (cursor < inserts.length && inserts[cursor].at === i) merged.push(inserts[cursor++].ev)
    if (i < evs.length) merged.push(evs[i])
  }

  // ── 2b. 补齐缺失的 llm/retry ──────────────────────────────────────
  let retryInserted = 0
  {
    const anyPolicyKey = merged.find((e) => e.type === 'llm/retry' && e.data?.policyKey !== undefined)?.data?.policyKey
    const retryInserts = []
    for (const plan of retryPlans) {
      const firstIdx = merged.findIndex((e) => (e.type === 'llm/retry' || e.type === 'llm/retry-started') && e.data?.retryId === plan.id)
      if (firstIdx < 0) continue
      const at = firstIdx
      let p = undefined
      for (let k = at - 1; k >= 0; k--) {
        if (merged[k].type === 'request/header' && merged[k].data?.header?.config?.provider) {
          p = merged[k].data.header.config.provider
          break
        }
      }
      const base = plan.sample
      for (const k of plan.missing) {
        const data = { ...structuredClone(base) }
        data.retry = k
        if (data.provider === undefined && p !== undefined) data.provider = p
        if (data.policyKey === undefined && anyPolicyKey !== undefined) data.policyKey = structuredClone(anyPolicyKey)
        retryInserts.push({ at, ev: { seq: -1, type: 'llm/retry', time: merged[at].time - 1, data } })
        say(`retry chain ${String(plan.id).slice(0, 8)}: inserting llm/retry #${k} (provider=${data.provider})`)
      }
    }
    if (retryInserts.length) {
      retryInserts.sort((a, b) => a.at - b.at || a.ev.data.retry - b.ev.data.retry)
      const out = []
      let ci = 0
      for (let i = 0; i <= merged.length; i++) {
        while (ci < retryInserts.length && retryInserts[ci].at === i) out.push(retryInserts[ci++].ev)
        if (i < merged.length) out.push(merged[i])
      }
      merged.length = 0
      merged.push(...out)
      retryInserted = retryInserts.length
      say(`after retry completion: ${merged.length}`)
    }
  }

  // ── 2b. 补插丢失的 goal/change resume ────────────────────────────
  // blocked/paused 之后直接出现下一 revision 的 goal round 时，持久化日志缺
  // 一条 resume。为了让后续所有 round 和最终 block 都能 fold，必须在第一条
  // 非法 goal round 之前补 resume；补插事件用 seq=-1 占位，下一步统一重编号。
  let goalResumesInserted = 0
  {
    const scan = scanGoalReplay(merged, { repair: true })
    goalResumesInserted = scan.inserted
    if (scan.events) {
      merged.length = 0
      merged.push(...scan.events)
    }
    say(`goal replay resumes inserted: ${goalResumesInserted}`)
  }

  // ── 3. 旧 seq → 新下标 ────────────────────────────────────────────
  const oldToNew = new Map()
  let ni = 0
  for (const e of merged) {
    if (e.seq !== -1) oldToNew.set(e.seq, ni)
    ni += 1
  }

  // ── 4. 重映射所有 *Seq 引用 ───────────────────────────────────────
  const dangling = []
  function resolve(v) {
    const hit = oldToNew.get(v)
    if (hit !== undefined) return hit
    let k = v - 1
    while (k >= 0 && !oldToNew.has(k)) k -= 1
    if (k >= 0) { dangling.push({ from: v, to: k }); return oldToNew.get(k) }
    return 0
  }
  let refCount = 0
  let sourceSeqsNormalized = 0
  let sourceSeqsDropped = 0
  function walk(node) {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) { for (const item of node) walk(item); return }
    for (const [k, v] of Object.entries(node)) {
      // shadowedRange 存的是 surface seq，但字段名不含 Seq；历史重编号必须和
      // shadowedSeqs / surfaceOp.startSeq|endSeq 一起 remap，否则 token-meter
      // 的 armed claim 会和紧随其后的 replace 差一。
      if (k === 'shadowedRange' && v && typeof v === 'object') {
        if (Number.isSafeInteger(v.start)) { v.start = resolve(v.start); refCount += 1 }
        if (Number.isSafeInteger(v.end)) { v.end = resolve(v.end); refCount += 1 }
        continue
      }
      if (/seq/i.test(k)) {
        if (typeof v === 'number') { node[k] = resolve(v); refCount += 1 }
        else if (Array.isArray(v)) remapArray(v)
        else if (v && typeof v === 'object') walk(v)
      } else if (v && typeof v === 'object') walk(v)
    }
  }
  function remapArray(arr) {
    for (let i = 0; i < arr.length; i++) {
      const v = arr[i]
      if (typeof v === 'number') { arr[i] = resolve(v); refCount += 1 }
      else if (Array.isArray(v)) remapArray(v)
      else if (v && typeof v === 'object') walk(v)
    }
  }
  const outEvs = merged.map((e, i) => {
    const clone = structuredClone(e)
    const { seq, ...rest } = clone
    walk(rest)
    // 官方 strict 会展开 sourceEventSeqs 区间并要求唯一、全部早于当前 seq。
    // 旧 seq 重映射后可能把两个不同旧 seq 折叠成同一新 seq，compact 事件本身
    // 也可能带重复引用；这里按官方约束去重，不改任何消息内容。
    if (rest.sourceEventSeqs !== undefined) {
      const normalized = normalizeSourceEventSeqs(rest.sourceEventSeqs, i)
      if (normalized.changed) {
        if (normalized.value === undefined) delete rest.sourceEventSeqs
        else rest.sourceEventSeqs = normalized.value
        sourceSeqsNormalized += 1
        sourceSeqsDropped += normalized.dropped
      }
    }
    return { seq: i, ...rest }
  })
  say(`refs rewritten: ${refCount} | dangling resolved: ${dangling.length} | sourceEventSeqs normalized: ${sourceSeqsNormalized} (dropped ${sourceSeqsDropped})`)
  const output = outEvs.length

  // ── 4b. 重建 compaction shadowedRange/shadowedSeqs ─────────────────
  // 旧 seq 的 resolve() 折叠会把两个不同旧 seq 压成同一个（如 6596），且
  // shadowedRange 字段名不含 seq 从未被 remap，导致 v3→v4 span() 校验失败。
  // 这里基于已连续编号的 outEvs 重建 surface 快照，用 surface 的精确连续切片
  // 覆盖这两个字段——不信任任何损坏的旧引用。
  let compactionSpansRebuilt = 0
  {
    const surfaceCheck = simulateSurface(outEvs)
    for (const snap of surfaceCheck.snapshots) {
      const event = outEvs[snap.index]
      const rebuilt = rebuildCompactionSpan(event, snap)
      if (rebuilt && rebuilt.changed) {
        event.data.shadowedRange = rebuilt.range
        event.data.shadowedSeqs = rebuilt.seqs
        compactionSpansRebuilt += 1
        say(`rebuilt compaction span at seq ${event.seq}: ${rebuilt.seqs.length} nodes [${rebuilt.range.start}..${rebuilt.range.end}]`)
      }
    }
  }
  say(`compaction spans rebuilt: ${compactionSpansRebuilt}`)

  // ── 5. 按「每帧行数不变」重新打包，保住帧边界形状 ──────────────────
  const frameCounts = []
  for (let i = 1; i < c.perFrame.length; i++) frameCounts.push(c.perFrame[i].split('\n').filter(Boolean).length)
  const newLines = outEvs.map((e) => JSON.stringify(e))
  const frames = []
  let idx = 0
  for (const n of frameCounts) {
    const take = Math.min(n, Math.max(0, newLines.length - idx))
    if (take > 0) frames.push({ text: newLines.slice(idx, idx + take).join('\n') + '\n' })
    idx += take
  }
  if (idx < newLines.length) frames.push({ text: newLines.slice(idx).join('\n') + '\n' })
  const header = headerText.endsWith('\n') ? headerText : headerText + '\n'
  const bytes = encodeFrames({ headerText: header, frames })

  // ── 6. roundtrip 自检 ─────────────────────────────────────────────
  const back = decompressFrames(bytes)
  const backEvs = splitLines(back.plaintext).lines.map((l) => JSON.parse(l))
  let contiguous = true
  for (let i = 0; i < backEvs.length; i++) {
    if (backEvs[i].seq !== i) { contiguous = false; say(`NOT CONTIGUOUS at ${i}: seq ${backEvs[i].seq}`); break }
  }
  const sourceSeqsInvalid = countInvalidSourceEventSeqs(backEvs, (seq) => say(`INVALID sourceEventSeqs at seq ${seq}`))
  const compactionSpansInvalid = simulateSurface(backEvs).invalid.length
  if (compactionSpansInvalid) say(`INVALID compaction spans: ${compactionSpansInvalid}`)
  const goalReplayFailures = scanGoalReplay(backEvs).failures.length
  if (goalReplayFailures) say(`INVALID goal replay events: ${goalReplayFailures}`)

  return {
    bytes,
    plaintext: back.plaintext,
    ok: contiguous && sourceSeqsInvalid === 0 && compactionSpansInvalid === 0 && goalReplayFailures === 0,
    stats: {
      input,
      output,
      orphanDropped,
      skeletonInserted,
      retryInserted,
      refsRewritten: refCount,
      dangling: dangling.length,
      unresolved: unresolved.length,
      sourceSeqsNormalized,
      sourceSeqsDropped,
      sourceSeqsInvalid,
      compactionSpansRebuilt,
      compactionSpansInvalid,
      goalResumesInserted,
      goalReplayFailures,
      frames: frames.length,
      contiguous,
    },
    unresolved,
    log,
  }
}
