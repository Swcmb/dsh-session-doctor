/**
 * DSH session 日志容器层：多帧 zstd 的正确读写。
 *
 * ── 为什么不能直接 zstdDecompressSync ────────────────────────────────
 * `session.v4.jsonl.zstd` 是**多帧拼接**容器（一次 append 一帧）。Node 的
 * `zlib.zstdDecompressSync` 只解**第一帧**就停——对一个 353 帧的文件只返回
 * header 那一行（实测 1290083 B → 188 B / 1 行）。因此必须按 zstd 帧格式
 * 自行切分，逐帧解压再拼接。
 *
 * ── 帧结构的权威来源 ────────────────────────────────────────────────
 * DSH 自身的 `scanZstdFrames()`（dsh-session-persistence-jsonl/lib/index.js）
 * 按下列顺序遍历，不靠搜索 magic 字节（压缩数据内部可能偶然出现 magic，
 * 搜索计数会偏多）：
 *   4B magic | 1B descriptor | [1B window] | [dict] | [contentSize] |
 *   若干 block | [4B checksum]
 * descriptor 位：bit7-6 contentSizeFlag，bit5 singleSegment，bit2 checksum，
 * bit1-0 dictionaryFlag。block header 3B 小端：bit0 last，bit1-2 type，
 * bit3+ size。type=1 为 RLE（占 1B），type=3 保留（拒绝）。
 *
 * ── 编码约束（DSH 读侧强制）───────────────────────────────────────
 * 1. 帧 1 必须是**独立 header 帧**：`assertIndependentHeaderFrame` 要求其
 *    plaintext 恰好是「一整行且以换行结尾」，即只含 session header 一行。
 * 2. 不得有残帧：`finishCurrentGenerationScan` 要求
 *    `committedBytes === inputBytes`，末帧必须完整。
 */

import { zstdCompressSync, zstdDecompressSync, constants as zlibConstants } from 'node:zlib'

export const ZSTD_MAGIC = 0xfd2fb528

/** 帧结构错误（与 JSON 语法错误、seq 断点错误区分开）。 */
export class FrameError extends Error {
  constructor(message, offset) {
    super(message)
    this.name = 'FrameError'
    this.offset = offset
  }
}

/**
 * 按结构切分 zstd 多帧，完全不依赖 magic 搜索。
 *
 * @param {Buffer} buffer 会话文件原始字节
 * @returns {{frames: Array<{start:number,end:number}>, tornStart: number|undefined}}
 *   `frames` 为完整帧的字节区间；`tornStart` 非 undefined 表示末尾有残帧，
 *   其值为该残帧起始偏移（DSH 读侧会因此报 "torn physical tail"）。
 */
export function scanFrames(buffer) {
  const frames = []
  let offset = 0
  while (offset < buffer.length) {
    const start = offset
    if (buffer.length - offset < 4) return { frames, tornStart: start }
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) {
      throw new FrameError(`invalid frame magic at byte ${offset}`, offset)
    }
    offset += 4
    if (offset === buffer.length) return { frames, tornStart: start }

    const descriptor = buffer.readUInt8(offset)
    offset += 1
    // bit3/bit4 为 reserved，必须为 0
    if ((descriptor & 24) !== 0) {
      throw new FrameError(`reserved frame-header bit at byte ${offset - 1}`, offset - 1)
    }
    const contentSizeFlag = descriptor >>> 6
    const singleSegment = (descriptor & 32) !== 0
    const checksum = (descriptor & 4) !== 0
    const dictionaryFlag = descriptor & 3
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag
    const contentSizeBytes = contentSizeFlag === 0
      ? (singleSegment ? 1 : 0)
      : (1 << contentSizeFlag)
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes
    if (buffer.length - offset < remainingHeaderBytes) return { frames, tornStart: start }
    offset += remainingHeaderBytes

    for (;;) {
      if (buffer.length - offset < 3) return { frames, tornStart: start }
      const blockHeader = buffer.readUIntLE(offset, 3)
      offset += 3
      const lastBlock = (blockHeader & 1) !== 0
      const blockType = (blockHeader >>> 1) & 3
      const blockSize = blockHeader >>> 3
      if (blockType === 3) {
        throw new FrameError(`reserved block type at byte ${offset - 3}`, offset - 3)
      }
      if (blockType === 1) {
        offset += 1 // RLE：1 字节
      } else {
        if (buffer.length - offset < blockSize) return { frames, tornStart: start }
        offset += blockSize
      }
      if (lastBlock) break
    }
    if (checksum) offset += 4
    if (offset > buffer.length) return { frames, tornStart: start }
    frames.push({ start, end: offset })
  }
  return { frames, tornStart: undefined }
}

/**
 * 逐帧解压并拼接为完整 plaintext。
 *
 * @param {Buffer} buffer 会话文件原始字节
 * @returns {{plaintext: Buffer, frames: Array<{start:number,end:number}>, perFrame: string[]}}
 *   `perFrame[i]` 是第 i 帧解压后的文本，用于校验「帧 1 只含 header 一行」。
 */
export function decompressFrames(buffer) {
  const { frames, tornStart } = scanFrames(buffer)
  if (tornStart !== undefined) {
    throw new FrameError(`torn frame at byte ${tornStart}`, tornStart)
  }
  if (frames.length === 0) throw new FrameError('no complete frame', 0)
  const parts = []
  const perFrame = []
  for (const frame of frames) {
    const raw = buffer.subarray(frame.start, frame.end)
    let text
    try {
      text = zstdDecompressSync(raw).toString('utf8')
    } catch (error) {
      throw new FrameError(
        `frame at byte ${frame.start} failed to decompress: ${error instanceof Error ? error.message : String(error)}`,
        frame.start,
      )
    }
    parts.push(text)
    perFrame.push(text)
  }
  return { plaintext: Buffer.from(parts.join(''), 'utf8'), frames, perFrame }
}

/**
 * 把每帧 plaintext 压成带 checksum 的 zstd 帧（与 DSH 自身写侧一致：
 * `CHECKSUM_OPTIONS` 开 ZSTD_c_checksumFlag）。
 *
 * @param {string} text 该帧承载的完整 JSONL 片段（必须以换行结尾）
 * @returns {Buffer} 压缩后的单帧字节
 */
export function compressFrame(text) {
  if (!text.endsWith('\n')) throw new FrameError('frame plaintext must end with a newline', -1)
  return zstdCompressSync(Buffer.from(text, 'utf8'), {
    params: { [zlibConstants.ZSTD_c_checksumFlag]: 1 },
  })
}

/**
 * 按 DSH 的容器约定重新打包：帧 1 为独立 header 帧，其余每帧承载一批完整行。
 *
 * 关键点：把**未被修改的原有帧字节原样保留**能最大程度保真（不重压历史、
 * 不改变压缩产物），所以本函数支持 `reuse`：调用方传入原始字节与保留边界，
 * 已覆盖的行直接复用原帧，只有新行才重新压缩。
 *
 * @param {object} options
 * @param {string} options.headerText 第一行（session header，含换行）
 * @param {Array<{text: string, reuse?: {bytes: Buffer}}>} options.frames 后续帧
 * @returns {Buffer} 可直接写盘的多帧 zstd 容器
 */
export function encodeFrames({ headerText, frames }) {
  if (!headerText.endsWith('\n')) throw new FrameError('header frame must end with a newline', -1)
  if (headerText.indexOf('\n') !== headerText.length - 1) {
    throw new FrameError('frame 1 must be exactly one header line', -1)
  }
  const chunks = [compressFrame(headerText)]
  for (const frame of frames) {
    chunks.push(frame.reuse ? frame.reuse.bytes : compressFrame(frame.text))
  }
  return Buffer.concat(chunks)
}

/**
 * 把 plaintext 切成「header 行 + 事件行」，并校验行完整性。
 * 末行缺失换行意味着物理尾部被截断，读侧会拒绝，故这里直接报错。
 *
 * @param {Buffer} plaintext
 * @returns {{headerText: string, header: any, lines: string[]}}
 */
export function splitLines(plaintext) {
  if (plaintext.length === 0) throw new FrameError('empty plaintext', 0)
  if (plaintext[plaintext.length - 1] !== 10) {
    throw new FrameError('plaintext does not end with a newline (torn tail)', plaintext.length)
  }
  const lines = []
  let start = 0
  for (let i = 0; i < plaintext.length; i++) {
    if (plaintext[i] === 10) {
      lines.push(plaintext.subarray(start, i).toString('utf8'))
      start = i + 1
    }
  }
  if (lines.length === 0) throw new FrameError('plaintext has no complete line', 0)
  let header
  try {
    header = JSON.parse(lines[0])
  } catch (error) {
    throw new FrameError(
      `header line is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      0,
    )
  }
  if (typeof header !== 'object' || header === null || header.type !== 'session') {
    throw new FrameError('first line is not a session header', 0)
  }
  return { headerText: lines[0], header, lines: lines.slice(1) }
}