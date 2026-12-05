/**
 * Zstandard 容器工具：与 @deepseek-ai/dsh-session-persistence-jsonl 的
 * 磁盘格式严格兼容（v0.2.2-rc.5 源码核对）：
 *  - 日志文件 = 多个完整 Zstandard 帧的拼接（每帧带校验和）；
 *  - 第一帧必须恰好包含一条 JSONL 记录：会话头行（以 0x0A 结尾）；
 *  - 之后的帧边界必须落在完整 JSONL 行边界上；
 *  - 帧结构扫描逻辑移植自宿主 zstd.ts 的 scanZstdFrames（只读、防御式）。
 */
import { constants as zstdConstants, zstdCompressSync, zstdDecompressSync } from 'node:zlib'

const ZSTD_MAGIC = 0xFD2FB528

export function zstdSyncAvailable() {
  return typeof zstdCompressSync === 'function' && typeof zstdDecompressSync === 'function'
}

/**
 * 定位完整帧区间；EOF 截断最后一帧时报告 tornStart。
 * 结构与宿主 scanZstdFrames 一致：magic → descriptor → 字典/内容尺寸 →
 * 块循环 → 校验和。
 */
export function scanFrames(buffer) {
  const frames = []
  let offset = 0
  while (offset < buffer.length) {
    const start = offset
    if (buffer.length - offset < 4) return { frames, tornStart: start }
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) {
      throw new Error(`corrupt zstd log: invalid frame magic at byte ${offset}`)
    }
    offset += 4
    if (offset === buffer.length) return { frames, tornStart: start }
    const descriptor = buffer.readUInt8(offset)
    offset += 1
    if ((descriptor & 0x18) !== 0) {
      throw new Error(`corrupt zstd log: reserved frame-header bit at byte ${offset - 1}`)
    }
    const contentSizeFlag = descriptor >>> 6
    const singleSegment = (descriptor & 0x20) !== 0
    const checksum = (descriptor & 0x04) !== 0
    const dictionaryFlag = descriptor & 0x03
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
      const blockType = (blockHeader >>> 1) & 0x03
      const blockSize = blockHeader >>> 3
      if (blockType === 0x03) {
        throw new Error(`corrupt zstd log: reserved block type at byte ${offset - 3}`)
      }
      const payloadBytes = blockType === 0x01 ? 1 : blockSize
      if (buffer.length - offset < payloadBytes) return { frames, tornStart: start }
      offset += payloadBytes
      if (lastBlock) break
    }
    if (checksum) {
      if (buffer.length - offset < 4) return { frames, tornStart: start }
      offset += 4
    }
    frames.push({ start, end: offset })
  }
  return { frames }
}

/** 解压全部完整帧并拼接为 JSONL 明文。 */
export function decompressFrames(buffer, frames) {
  const chunks = []
  for (const { start, end } of frames) {
    chunks.push(zstdDecompressSync(buffer.subarray(start, end)))
  }
  return Buffer.concat(chunks)
}

/** 单帧压缩（带校验和，与宿主 compressZstdFrame 一致）。 */
function frameAt(chunk, level) {
  return zstdCompressSync(chunk, {
    params: {
      [zstdConstants.ZSTD_c_checksumFlag]: 1,
      [zstdConstants.ZSTD_c_compressionLevel]: level,
    },
  })
}

/**
 * 把 JSONL 明文重编码为宿主兼容的帧布局：
 * 第一帧 = 头行单独成帧；后续帧 = 完整行的批量（≤ maxFrameBytes，尾部补全整行）。
 * 返回整段拼接字节。
 */
export function encodeLog(plaintext, level, maxFrameBytes = 8 * 1024 * 1024) {
  const headerEnd = plaintext.indexOf(0x0a)
  if (headerEnd < 0) throw new Error('log has no header line')
  const frames = [frameAt(plaintext.subarray(0, headerEnd + 1), level)]
  let start = headerEnd + 1
  while (start < plaintext.length) {
    let end = Math.min(start + maxFrameBytes, plaintext.length)
    while (end < plaintext.length && plaintext[end - 1] !== 0x0a) end += 1
    frames.push(frameAt(plaintext.subarray(start, end), level))
    start = end
  }
  return Buffer.concat(frames)
}

/**
 * 从明文尾部反扫最近的事件时间戳（ms epoch）。
 * 最多回看 64 行 / 8 MiB，防御式解析，找不到返回 null。
 */
export function lastEventTime(plaintext) {
  const scanBudget = 8 * 1024 * 1024
  let end = plaintext.length
  if (end > 0 && plaintext[end - 1] === 0x0a) end -= 1
  const floor = Math.max(0, end - scanBudget)
  for (let guard = 0; guard < 64 && end > floor; guard += 1) {
    const lineStart = plaintext.lastIndexOf(0x0a, end - 1) + 1
    if (lineStart >= end) break
    const line = plaintext.subarray(lineStart, end)
    try {
      const parsed = JSON.parse(line.toString('utf8'))
      if (typeof parsed?.time === 'number' && Number.isFinite(parsed.time) && parsed.time > 0) {
        return parsed.time
      }
    } catch { /* 该行不是完整 JSON，继续向前 */ }
    if (lineStart === 0) break
    end = lineStart - 1
  }
  return null
}

/** 统计明文 JSONL 行数（含头行）。 */
export function countLines(plaintext) {
  let count = 0
  for (let i = 0; i < plaintext.length; i += 1) {
    if (plaintext[i] === 0x0a) count += 1
  }
  return count
}
