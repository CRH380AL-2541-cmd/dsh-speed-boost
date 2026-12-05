/**
 * 归档会话压缩器。
 *
 * 安全边界（硬约束）：
 *  - 只处理 workspaceRegistry.archivedSessionIds 中的会话；
 *  - 最近活动（max(日志 mtime, 最后事件 time)）距今必须 ≥ minDays 天；
 *  - 已加载进 ctx.sessions 的会话跳过（可能正在被读写）；
 *  - 迁移中/无产物/超过 maxLogBytes/torn 尾帧的会话跳过；
 *  - 压缩前先把原日志逐字节写入备份目录；重编码后做字节级回读校验，
 *    任何失败都自动恢复原文件；
 *  - 默认 dry-run 只预览。
 *
 * 重编码 = 同内容 JSONL 明文，更高 zstd 级别（默认 19），帧布局与宿主兼容
 * （第一帧=头行；帧边界对齐完整行）。事件内容、顺序、数量完全不变，
 * 投影缓存 checkpoint 与搜索索引按 seq 关联，均不受影响。
 */
import { promises as fsp } from 'node:fs'
import { join, dirname } from 'node:path'
import { randomBytes } from 'node:crypto'
import {
  zstdSyncAvailable, scanFrames, decompressFrames, encodeLog, lastEventTime, countLines,
} from './zstd-frames.js'

const DAY_MS = 24 * 60 * 60 * 1000
const BACKUP_DIR_NAME = '.speed-boost-backups'
const TMP_PREFIX = '.speedboost-tmp-'

export function createArchivalRunner(ctx, config, workspaceRegistry) {
  const cfg = {
    minDays: 7,
    maxSessions: 20,
    maxLogBytes: 256 * 1024 * 1024,
    recompressLevel: 19,
    backupRoot: '',
    ...(config ?? {}),
  }
  // 可选服务：缺失时无法判断「已归档」状态 → 压缩路径安全停用（绝不猜测归档状态），
  // 备份清理路径只按目录与时间操作，不需要归档集合，保持可用。
  const registry = workspaceRegistry ?? (() => {
    try { return ctx.get?.('workspaceRegistry') ?? ctx.workspaceRegistry ?? undefined } catch { return undefined }
  })()
  if (!zstdSyncAvailable()) {
    return {
      async run() {
        throw new Error('当前运行时不支持 node:zlib 的 zstd 同步 API，无法重编码会话日志')
      },
    }
  }

  /** 列出全部存储会话并按硬约束过滤。 */
  async function collectCandidates(signal, onlyIds, { requireArchive = true } = {}) {
    if (requireArchive && registry === undefined) {
      throw new Error('当前环境未提供 workspaceRegistry 服务（归档集合未知）：归档压缩器无法安全判断「已归档」状态，已停用；开销账本与其余命令不受影响')
    }
    const snapshots = await ctx.sessionPersistence.list({ signal })
    const archived = new Set(registry?.archivedSessionIds ?? [])
    const wanted = onlyIds === undefined ? undefined : new Set(onlyIds)
    const out = []
    for (const snap of snapshots) {
      signal?.throwIfAborted()
      const { header } = snap
      if (wanted !== undefined && !wanted.has(header.id)) continue
      const entry = { snap, skip: undefined }
      if (!archived.has(header.id)) entry.skip = '未归档'
      else if (ctx.sessions.get(header.id) !== undefined) entry.skip = '会话已加载（可能正在使用）'
      else if (snap.formatStatus === 'migration-required') entry.skip = '需要迁移，不重编码'
      else if (snap.location === undefined || snap.location.kind !== 'jsonl' || typeof snap.location.path !== 'string') entry.skip = '无本地日志产物'
      out.push(entry)
    }
    return out
  }

  /** 执行一次扫描/压缩/备份清理。 */
  async function run({ signal, dryRun = true, minDays, maxSessions, onlyIds, pruneBackups = false } = {}) {
    const days = minDays ?? cfg.minDays
    const limit = maxSessions ?? cfg.maxSessions
    const collected = await collectCandidates(signal, onlyIds, { requireArchive: pruneBackups !== true })
    const report = {
      dryRun: dryRun === true,
      minDays: days,
      scanned: collected.length,
      inspected: 0,
      candidates: [],
      compressed: [],
      skipped: [],
      pruned: [],
      startedAt: new Date().toISOString(),
    }

    if (pruneBackups) {
      report.pruned = await pruneOldBackups(signal, collected, days)
      if (!dryRun) await appendRunLog(report)
      return report
    }

    // 阶段一：只 stat 的年龄/体积筛选（快）
    for (const entry of collected) {
      signal?.throwIfAborted()
      if (entry.skip !== undefined) { report.skipped.push({ sessionId: entry.snap.header.id, reason: entry.skip }); continue }
      const path = entry.snap.location.path
      let st
      try { st = await fsp.stat(path) } catch (error) {
        report.skipped.push({ sessionId: entry.snap.header.id, reason: `stat 失败：${error?.message ?? error}` })
        continue
      }
      if (st.size > cfg.maxLogBytes) {
        report.skipped.push({ sessionId: entry.snap.header.id, reason: `日志过大（${Math.round(st.size / 1024 / 1024)} MB > ${Math.round(cfg.maxLogBytes / 1024 / 1024)} MB）` })
        continue
      }
      const ageDays = (Date.now() - st.mtimeMs) / DAY_MS
      if (ageDays < days) {
        report.skipped.push({ sessionId: entry.snap.header.id, reason: `最近活动仅 ${ageDays.toFixed(1)} 天前（< ${days} 天）` })
        continue
      }
      report.candidates.push({
        sessionId: entry.snap.header.id,
        path,
        sizeBytes: st.size,
        eventCount: entry.snap.eventCount,
        ageDays,
        mtimeMs: st.mtimeMs,
      })
    }

    report.inspected = report.candidates.length

    // 阶段二：真正执行（dry-run 到此为止）
    if (report.dryRun) return report

    for (const candidate of report.candidates) {
      signal?.throwIfAborted()
      if (report.compressed.length >= limit) {
        report.skipped.push({ sessionId: candidate.sessionId, reason: '达到单次上限（--max）' })
        continue
      }
      const result = await compressOne(candidate, signal)
      if (result.ok) report.compressed.push(result)
      else report.skipped.push({ sessionId: candidate.sessionId, reason: result.reason })
    }
    report.candidates = []
    await appendRunLog(report)
    return report
  }

  /** 备份 → 重编码 → 原子替换 → 回读校验（失败回滚）。 */
  async function compressOne(candidate, signal) {
    const { sessionId, path } = candidate
    const failed = (reason) => ({ ok: false, sessionId, reason })
    try {
      const stBefore = await fsp.stat(path)
      const bytes = await fsp.readFile(path)
      if (bytes.length !== stBefore.size) return failed('读取期间文件变化')

      let scan
      try { scan = scanFrames(bytes) } catch (error) {
        return failed(`帧结构异常：${error?.message ?? error}`)
      }
      if (scan.tornStart !== undefined) return failed('尾部帧不完整（曾异常中断），保持原样')
      if (scan.frames.length === 0) return failed('没有完整帧')

      let plain
      try { plain = decompressFrames(bytes, scan.frames) } catch (error) {
        return failed(`解压失败：${error?.message ?? error}`)
      }

      // 二次年龄校验：以日志内最后事件时间为准（比 mtime 更严格）
      const lastTs = lastEventTime(plain)
      const activityAt = Math.max(stBefore.mtimeMs, lastTs ?? 0)
      const ageDays = (Date.now() - activityAt) / DAY_MS
      if (ageDays < cfg.minDays) return failed(`日志内最后事件仅 ${ageDays.toFixed(1)} 天前`)

      // 替换前再确认文件未被并发改动
      const stNow = await fsp.stat(path)
      if (stNow.size !== stBefore.size || stNow.mtimeMs !== stBefore.mtimeMs) return failed('并发写入，放弃本次重编码')

      // 备份（先于任何改写）
      const backupDir = backupDirFor(path)
      await fsp.mkdir(backupDir, { recursive: true })
      const backupPath = join(backupDir, `${safeName(sessionId)}.session.v4.jsonl.zstd`)
      await fsp.writeFile(backupPath, bytes)

      // 重编码
      let encoded
      try { encoded = encodeLog(plain, cfg.recompressLevel) } catch (error) {
        await fsp.rm(backupPath, { force: true })
        return failed(`重编码失败：${error?.message ?? error}`)
      }
      if (encoded.length >= bytes.length) {
        await fsp.rm(backupPath, { force: true })
        return failed('重编码无收益，保持原文件')
      }

      // 原子替换（临时文件 + rename），失败则回滚
      const tmp = join(dirname(path), TMP_PREFIX + randomBytes(6).toString('hex') + '.zstd')
      try {
        await fsp.writeFile(tmp, encoded)
        const fh = await fsp.open(tmp, 'r+')
        try { await fh.sync() } finally { await fh.close() }
        await fsp.rename(tmp, path)
      } catch (error) {
        await fsp.rm(tmp, { force: true }).catch(() => {})
        await restoreOriginal(path, bytes).catch(() => {})
        return failed(`替换失败（已回滚）：${error?.message ?? error}`)
      }

      // 回读校验：结构 + 明文逐字节一致
      try {
        const verifyBytes = await fsp.readFile(path)
        const verifyScan = scanFrames(verifyBytes)
        if (verifyScan.tornStart !== undefined) throw new Error('新文件尾部帧不完整')
        const verifyPlain = decompressFrames(verifyBytes, verifyScan.frames)
        if (!verifyPlain.equals(plain)) throw new Error('明文与原文不一致')
      } catch (error) {
        await restoreOriginal(path, bytes).catch(() => {})
        return failed(`回读校验失败（已回滚）：${error?.message ?? error}`)
      }

      return {
        ok: true,
        sessionId,
        beforeBytes: bytes.length,
        afterBytes: encoded.length,
        savedBytes: bytes.length - encoded.length,
        ratio: encoded.length / bytes.length,
        events: Math.max(0, countLines(plain) - 1), // 行数 - 头行
        backupPath,
      }
    } catch (error) {
      return failed(`异常：${error?.message ?? error}`)
    }
  }

  /** 把原字节写回（tmp + rename，尽力而为）。 */
  async function restoreOriginal(path, bytes) {
    const tmp = join(dirname(path), TMP_PREFIX + randomBytes(6).toString('hex') + '.zstd')
    await fsp.writeFile(tmp, bytes)
    const fh = await fsp.open(tmp, 'r+')
    try { await fh.sync() } finally { await fh.close() }
    await fsp.rename(tmp, path)
  }

  /** 备份目录：配置的 backupRoot，或会话目录内的 .speed-boost-backups。 */
  function backupDirFor(logPath) {
    if (cfg.backupRoot && cfg.backupRoot.trim() !== '') return cfg.backupRoot
    return join(dirname(logPath), BACKUP_DIR_NAME)
  }

  function safeName(id) {
    return Buffer.from(String(id), 'utf8').toString('hex').slice(0, 128)
  }

  /** 清理超过 minDays 天的备份（默认阈值与压缩阈值一致）。 */
  async function pruneOldBackups(signal, collected, days) {
    const dirs = new Set()
    if (cfg.backupRoot && cfg.backupRoot.trim() !== '') dirs.add(cfg.backupRoot)
    for (const entry of collected) {
      const path = entry.snap.location?.path
      if (typeof path === 'string') dirs.add(join(dirname(path), BACKUP_DIR_NAME))
    }
    const pruned = []
    for (const dir of dirs) {
      signal?.throwIfAborted()
      let names
      try { names = await fsp.readdir(dir) } catch { continue }
      for (const name of names) {
        signal?.throwIfAborted()
        if (!name.endsWith('.session.v4.jsonl.zstd')) continue
        const full = join(dir, name)
        try {
          const st = await fsp.stat(full)
          if ((Date.now() - st.mtimeMs) / DAY_MS >= days) {
            await fsp.rm(full, { force: true })
            pruned.push({ path: full, freedBytes: st.size })
          }
        } catch { /* 单个备份清理失败不影响整体 */ }
      }
    }
    return pruned
  }

  /** 追加一行运行记录到 backupRoot（或首个会话目录）的 runs.jsonl。 */
  async function appendRunLog(report) {
    try {
      const base = cfg.backupRoot && cfg.backupRoot.trim() !== ''
        ? cfg.backupRoot
        : join(dirname(report.compressed[0]?.backupPath ?? join(process.cwd(), 'x')), '..')
      await fsp.mkdir(base, { recursive: true })
      const line = JSON.stringify({
        at: report.startedAt,
        dryRun: report.dryRun,
        scanned: report.scanned,
        compressed: report.compressed.map((c) => ({ sessionId: c.sessionId, savedBytes: c.savedBytes })),
        skipped: report.skipped.slice(0, 200),
        pruned: report.pruned.length,
      }) + '\n'
      await fsp.appendFile(join(base, 'runs.jsonl'), line)
    } catch { /* 运行记录失败不影响压缩结果 */ }
  }

  return { run }
}

/** 解析 /sb-archive 的命令行参数（宽容解析，非法值回退默认）。 */
export function parseArchiveArgs(rawInput) {
  const tokens = String(rawInput ?? '').trim().split(/\s+/).filter(Boolean)
  const args = { apply: false, pruneBackups: false, minDays: undefined, maxSessions: undefined, ids: [] }
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]
    if (token === '--apply') args.apply = true
    else if (token === '--dry-run') args.apply = false
    else if (token === '--prune-backups') args.pruneBackups = true
    else if (token === '--min-days' && i + 1 < tokens.length) {
      const value = Number(tokens[i + 1])
      if (Number.isFinite(value) && value >= 1 && value <= 3650) args.minDays = Math.floor(value)
      i += 1
    } else if (token === '--max' && i + 1 < tokens.length) {
      const value = Number(tokens[i + 1])
      if (Number.isInteger(value) && value >= 1 && value <= 500) args.maxSessions = value
      i += 1
    } else if (!token.startsWith('--')) args.ids.push(token)
  }
  return args
}

export function renderArchiveReport(report) {
  const lines = []
  const title = report.pruned.length > 0
    ? 'dsh-speed-boost 备份清理'
    : (report.dryRun ? 'dsh-speed-boost 归档会话压缩【预览】' : 'dsh-speed-boost 归档会话压缩【已执行】')
  lines.push(title)
  if (report.pruned.length > 0) {
    const freed = report.pruned.reduce((sum, p) => sum + (p.freedBytes ?? 0), 0)
    lines.push(`清理 ${report.pruned.length} 个旧备份，释放 ${(freed / 1024 / 1024).toFixed(1)} MB`)
    for (const p of report.pruned.slice(0, 10)) lines.push(`  – ${p.path}`)
    return lines.join('\n')
  }
  lines.push(`扫描 ${report.scanned} 个会话；符合「已归档 + ≥${report.minDays} 天无活动」的候选 ${report.inspected ?? report.candidates.length} 个`)
  if (report.dryRun) {
    lines.push('（预览仅按文件时间与体积估算；torn 尾帧等深层问题在 --apply 时逐项检查并跳过）')
    for (const c of report.candidates) {
      lines.push(`• ${c.sessionId.slice(0, 28)}  ${(c.sizeBytes / 1024 / 1024).toFixed(1)} MB  events=${c.eventCount ?? '?'}  约 ${c.ageDays.toFixed(0)} 天前`)
    }
    for (const s of report.skipped.slice(0, 15)) lines.push(`– ${s.sessionId.slice(0, 28)}  跳过：${s.reason}`)
    if (report.candidates.length > 0) lines.push('预览未改动任何文件；确认后运行 /sb-archive --apply 执行压缩。')
    else lines.push('没有候选会话。归档一些旧会话并等待 ≥' + report.minDays + ' 天后再试。')
    return lines.join('\n')
  }
  for (const c of report.compressed) {
    lines.push(`✓ ${c.sessionId.slice(0, 28)}  ${(c.beforeBytes / 1024 / 1024).toFixed(1)} → ${(c.afterBytes / 1024 / 1024).toFixed(1)} MB（省 ${(c.savedBytes / 1024 / 1024).toFixed(1)} MB，${(c.ratio * 100).toFixed(0)}%，${c.events} 事件）`)
    lines.push(`    备份：${c.backupPath}`)
  }
  for (const s of report.skipped.slice(0, 15)) lines.push(`– ${s.sessionId.slice(0, 28)}  跳过：${s.reason}`)
  if (report.compressed.length > 0) {
    lines.push('原文件已备份。确认无误后可运行 /sb-archive --prune-backups 清理旧备份，释放全部空间。')
  }
  if (report.compressed.length === 0) lines.push('本次没有会话被压缩（见跳过原因）。')
  return lines.join('\n')
}
