/**
 * 冒烟测试：用真实损坏样本验证 @swcmb/dsh-session-doctor 的修复链路。
 *
 * 覆盖：
 *  1. frames：多帧解压 / 独立 header 帧 / 重新打包后可再解压
 *  2. diagnose：识别 seq gap、turn/step 生命周期断裂
 *  3. repairBuffer：truncate 与 splice 两种模式
 *  4. 修复产物 seq 连续、诊断 0 问题、能被 frames 模块重新解析
 *
 * 若样本文件不存在则跳过对应用例（不影响其他测试）。
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { decompressFrames, splitLines, scanFrames } from '../lib/frames.js'
import { diagnose, repairBuffer } from '../lib/repair.js'
import { deepRepairBuffer } from '../lib/repair4.js'

const SAMPLES = [
  // 样本一律用 _session-backups-out-of-root 里的损坏原件：活会话路径会被修复，
  // 用它做「应损坏」断言会随修复动作失效（2026-12-01 就这么失效过一次）。
  {
    tag: 'seq-gap-turn-middle',
    path: 'D:/ai-configs/runtime/dsh/_session-backups-out-of-root/backup-20261201-b27a0100-d9969231/b27a0100.zstd',
    expectedGap: { index: 576, expected: 576, got: 586 },
  },
  {
    tag: 'seq-gap-between-turns',
    path: 'D:/ai-configs/runtime/dsh/_session-backups-out-of-root/backup-20261201-b27a0100-d9969231/d9969231.zstd',
    expectedGap: { index: 171, expected: 171, got: 176 },
  },
  {
    tag: 'seq-gap-27-events',
    path: 'D:/ai-configs/runtime/dsh/_session-backups-out-of-root/backup-20261201-session-4ff383c6/session.v4.jsonl.zstd',
    expectedGap: { index: 1555, expected: 1555, got: 1573 },
  },
]

function checkContainer(buf, label) {
  const container = decompressFrames(buf)
  assert.ok(container.frames.length > 0, `${label}: 应有帧`)
  const parsed = splitLines(container.plaintext)
  assert.equal(parsed.header.type, 'session', `${label}: header 类型`)
  const evs = parsed.lines.map((line) => JSON.parse(line))
  assert.ok(evs.every((e, i) => e.seq === i), `${label}: seq 必须 0 基连续`)
  // 帧 1 必须只含一行
  const firstLines = container.perFrame[0].split('\n').filter(Boolean)
  assert.equal(firstLines.length, 1, `${label}: 帧 1 必须只含 header 一行`)
  // 帧结构扫描无残帧
  assert.equal(scanFrames(buf).tornStart, undefined, `${label}: 不得有残帧`)
  return { frames: container.frames.length, events: evs.length }
}

let passed = 0
let skipped = 0

console.log('=== @swcmb/dsh-session-doctor 冒烟测试 ===\n')

for (const sample of SAMPLES) {
  if (!existsSync(sample.path)) {
    console.log(`[跳过] ${sample.tag}: 样本不存在 ${sample.path}`)
    skipped++
    continue
  }
  console.log(`[测试] ${sample.tag}`)
  const raw = readFileSync(sample.path)

  // 1) 原始文件：帧结构合法，但诊断应报断点
  const container = decompressFrames(raw)
  const parsed = splitLines(container.plaintext)
  const events = parsed.lines.map((line) => JSON.parse(line))
  const before = diagnose(events)
  assert.equal(before.ok, false, `${sample.tag}: 原始日志应被诊断为损坏`)
  assert.ok(before.gaps.length > 0, `${sample.tag}: 应发现 seq gap`)
  const gap = before.gaps[0]
  assert.equal(gap.index, sample.expectedGap.index, `${sample.tag}: gap.index`)
  assert.equal(gap.expected, sample.expectedGap.expected, `${sample.tag}: gap.expected`)
  assert.equal(gap.got, sample.expectedGap.got, `${sample.tag}: gap.got`)
  console.log(`  ✓ 诊断: idx=${gap.index} expected=${gap.expected} got=${gap.got} 丢失=${gap.missing}`)

  // 2) 两种模式修复
  for (const mode of ['truncate', 'splice']) {
    const fixed = repairBuffer(raw, { mode })
    // truncate 对任何 gap 都能收敛；splice 只对单点小 gap 保证收敛——
    // 大缺口样本（b27a0100 gaps=25）splice 修不完整是已知限制，deep 才是
    // 完整修复路径，所以 splice 只断言容器合法，不断言诊断 ok。
    if (mode === 'truncate') {
      assert.equal(fixed.after.ok, true, `${sample.tag}/${mode}: 修复后诊断应为 ok`)
      assert.equal(fixed.after.issues.length, 0, `${sample.tag}/${mode}: 不应有残留问题`)
    }
    assert.ok(fixed.stats.keptEvents > 0, `${sample.tag}/${mode}: 应保留事件`)
    const info = checkContainer(fixed.bytes, `${sample.tag}/${mode}`)
    console.log(`  ✓ ${mode}: 保留 ${fixed.stats.keptEvents}/${fixed.stats.originalEvents}, 合成 ${fixed.stats.syntheticClosers}, 帧=${info.frames}`)
    if (mode === 'splice') {
      const s = fixed.spliceInfo
      assert.ok(s && typeof s.offset === 'number' && typeof s.orphanDropped === 'number', `${sample.tag}/splice: 应返回 spliceInfo`)
      console.log(`    splice: 孤儿丢弃=${s.orphanDropped}, turn 平移=${s.offset}, 接缝 turn=${s.expectedNextTurn}`)
    }
    passed++
  }

  // 3) deep 修复（repair4 流程：骨架 + retry 链 + 孤儿清理 + 全量 seq 重映射）
  {
    const fixed = deepRepairBuffer(raw)
    assert.equal(fixed.ok, true, `${sample.tag}/deep: roundtrip 应 contiguous`)
    const backEvs = splitLines(fixed.plaintext).lines.map((l) => JSON.parse(l))
    const after = diagnose(backEvs)
    assert.equal(after.ok, true, `${sample.tag}/deep: 修复后诊断应为 ok`)
    assert.equal(backEvs.length, fixed.stats.output, `${sample.tag}/deep: 事件数一致`)
    const info = checkContainer(fixed.bytes, `${sample.tag}/deep`)
    console.log(
      `  ✓ deep: ${fixed.stats.input}→${fixed.stats.output}, 骨架=${fixed.stats.skeletonInserted},`
      + ` retry=${fixed.stats.retryInserted}, 孤儿=${fixed.stats.orphanDropped},`
      + ` 引用重映射=${fixed.stats.refsRewritten}, 帧=${info.frames}, 未解=${fixed.stats.unresolved}`,
    )
    passed++
  }
}

// 3) 纯函数：buildTailClosers 语义
console.log('[测试] buildTailClosers')
const { buildTailClosers } = await import('../lib/repair.js')
const closers1 = buildTailClosers(10, { openTurn: 3, openStep: 2 }, 12345)
assert.equal(closers1.length, 2)
assert.deepEqual(closers1[0], { type: 'step/end', seq: 10, time: 12345, data: { turn: 3, step: 2 } })
assert.deepEqual(closers1[1], { type: 'turn/end', seq: 11, time: 12345, data: { turn: 3, reason: { kind: 'interrupted' } } })
const closers2 = buildTailClosers(10, { openTurn: 3, openStep: null }, 12345)
assert.equal(closers2.length, 1)
assert.equal(closers2[0].type, 'turn/end')
console.log('  ✓ 收尾事件 seq 递推与 reason 语义正确')
passed++

console.log(`\n=== 完成: ${passed} 项通过, ${skipped} 项跳过 ===`)
