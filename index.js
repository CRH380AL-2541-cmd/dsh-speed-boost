/**
 * dsh-speed-boost — 宿主（Host）半边。
 *
 * 目标：只提速、不动当前对话内容。
 *  1) 每步开销账本（对应剖析报告 B3/B5/B9 的观测需求）：在 agent/pre-step
 *     waterfall 上以 prepend 计时整条链路（系统提示词装配、tokenMeter 测量、
 *     其它插件钩子），并记录表面节点数；agent/turn-stopping 记录每轮墙钟。
 *     数据驻内存（O(会话数)，不随事件数增长），经 /sb-stats 读取。
 *  2) 归档会话压缩器（任务要求的「附带」功能，唯一会改写数据的部分）：
 *     - 只处理「已归档（workspaceRegistry.archivedSessionIds）且最近活动
 *       ≥ minDays 天」的会话；正在进行的对话与近期会话绝不触碰；
 *     - 压缩前先把原日志逐字节备份（.speed-boost-backups/）；
 *     - 用更高 zstd 级别无损重编码日志（字节级校验，失败自动回滚）；
 *     - 默认 dry-run 只预览，--apply 才改写；--prune-backups 清理旧备份。
 *  3) /sb-heavy 会话体重报告（B4/B7 观测）；/sb-warm 手动预热（B7）。
 *
 * 不替换 ctx.compaction（与内置 compaction-basic 互斥且会改动对话内容，
 * 见剖析报告第四节 1、2 条）——本插件默认对上下文零改动。
 *
 * 注册说明：ctx.commands.register / ctx.tools.register 内部已通过
 * layers.effect(this.ctx, …) 绑定上下文生命周期（v0.2.2-rc.5 源码确认），
 * 故不重复包 ctx.effect；ctx.on 监听器随 ctx 自动清理。
 */
import z from '@deepseek-ai/schemastery'
import { createArchivalRunner, parseArchiveArgs, renderArchiveReport } from './lib/archival.js'
import { installLedger, renderLedgerReport } from './lib/ledger.js'

export const name = 'dsh-speed-boost'

// 注意：workspaceRegistry 故意不进 inject——headless 等 profile 不提供该服务，
// 硬注入会让整条插件（含账本与命令）pending 不激活（0.1.0 实测缺口）。
// 改为经 ctx.get 可选访问：缺失时归档压缩器安全停用，账本与其余命令不受影响。
export const inject = ['commands', 'sessionPersistence', 'sessions', 'tools']

export const Config = z.object({
  archive: z.object({
    minDays: z.number().min(1).max(3650).default(7),
    maxSessions: z.number().min(1).max(500).default(20),
    maxLogBytes: z.number().min(1048576).default(268435456),
    recompressLevel: z.number().min(1).max(22).default(19),
    backupRoot: z.string().default(''),
  }).description('归档会话压缩器选项'),
  ledger: z.object({
    enabled: z.boolean().default(true),
  }).description('每步开销账本开关'),
})

export function apply(ctx, config) {
  const archiveConfig = {
    minDays: 7,
    maxSessions: 20,
    maxLogBytes: 256 * 1024 * 1024,
    recompressLevel: 19,
    backupRoot: '',
    ...(config?.archive ?? {}),
  }
  const ledgerConfig = { enabled: true, ...(config?.ledger ?? {}) }

  // 可选服务：缺失（如 headless profile）时归档功能安全停用，其余功能照常
  const workspaceRegistry = (() => {
    try { return ctx.get('workspaceRegistry') ?? undefined } catch { return undefined }
  })()
  const archival = createArchivalRunner(ctx, archiveConfig, workspaceRegistry)
  const ledger = installLedger(ctx, ledgerConfig)

  // /sb-archive —— 归档会话压缩器（默认预览）
  ctx.commands.register({
    name: 'sb-archive',
    description: '压缩已归档且长期未打开的会话（默认只预览，--apply 才改写；压缩前自动备份）',
    input: { hint: '[--apply] [--dry-run] [--min-days N] [--max N] [--prune-backups] [sessionId …]' },
    handler: async (invocation) => {
      try {
        const args = parseArchiveArgs(invocation.rawInput)
        const report = await archival.run({
          signal: invocation.signal,
          dryRun: args.apply !== true,
          minDays: args.minDays,
          maxSessions: args.maxSessions,
          onlyIds: args.ids.length > 0 ? args.ids : undefined,
          pruneBackups: args.pruneBackups === true,
        })
        return { kind: 'success', text: renderArchiveReport(report) }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return { kind: 'error', text: `dsh-speed-boost 归档压缩失败：${message}` }
      }
    },
  })

  // /sb-stats —— 每步开销账本
  ctx.commands.register({
    name: 'sb-stats',
    description: '查看每步开销账本：pre-step 链路耗时、表面节点数、每轮墙钟',
    input: { hint: '[sessionId …]（缺省=当前会话）' },
    handler: (invocation) => {
      const ids = invocation.rawInput.trim().split(/\s+/).filter(Boolean)
      const target = ids.length > 0 ? ids : [invocation.agent.session.id]
      return { kind: 'success', text: renderLedgerReport(ledger, target) }
    },
  })

  // /sb-heavy —— 会话体重报告
  ctx.commands.register({
    name: 'sb-heavy',
    description: '按会话日志字节数列出最重的会话（只 stat 不解码）',
    input: { hint: '[topN=10]' },
    handler: async (invocation) => {
      try {
        const parsed = parseInt(invocation.rawInput.trim(), 10)
        const topN = Math.min(100, Math.max(1, Number.isFinite(parsed) ? parsed : 10))
        const list = await ctx.sessionPersistence.list({ signal: invocation.signal })
        const archived = new Set(workspaceRegistry?.archivedSessionIds ?? [])
        const rows = list
          .map((snap) => ({
            id: snap.header.id,
            sizeBytes: snap.sizeBytes ?? 0,
            eventCount: snap.eventCount,
            archived: archived.has(snap.header.id),
          }))
          .sort((left, right) => right.sizeBytes - left.sizeBytes)
          .slice(0, topN)
        if (rows.length === 0) return { kind: 'success', text: '没有找到任何会话。' }
        const lines = rows.map((row, index) => {
          const mb = (row.sizeBytes / 1024 / 1024).toFixed(1)
          const tag = row.archived ? '  [已归档]' : ''
          return `${String(index + 1).padStart(2)}. ${row.id.slice(0, 32)}  ${mb} MB  events=${row.eventCount ?? '?'}${tag}`
        })
        lines.push('')
        lines.push('提示：已归档的会话可运行 /sb-archive（默认只预览）压缩；/sb-warm <id> 手动预热。')
        return { kind: 'success', text: lines.join('\n') }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return { kind: 'error', text: `dsh-speed-boost 会话扫描失败：${message}` }
      }
    },
  })

  // /sb-warm —— 手动预热（命中宿主冷读 memo）
  ctx.commands.register({
    name: 'sb-warm',
    description: '手动预热：完整解码指定会话日志（命中宿主冷读缓存，下次打开更快）',
    input: { hint: '<sessionId …>' },
    handler: async (invocation) => {
      const ids = invocation.rawInput.trim().split(/\s+/).filter(Boolean)
      if (ids.length === 0) return { kind: 'error', text: '用法：/sb-warm <sessionId …>' }
      const lines = []
      for (const id of ids.slice(0, 8)) {
        invocation.signal?.throwIfAborted()
        const started = Date.now()
        let handle
        try {
          handle = await ctx.sessionPersistence.open(id, 'read', { signal: invocation.signal })
          const { events } = await handle.read(0, Number.MAX_SAFE_INTEGER, { signal: invocation.signal })
          lines.push(`${id.slice(0, 32)}  解码 ${events.length} 事件，耗时 ${Date.now() - started} ms`)
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          lines.push(`${id.slice(0, 32)}  失败：${message}`)
        } finally {
          try { await handle?.close() } catch { /* 关闭失败不阻断 */ }
        }
      }
      return { kind: 'success', text: lines.join('\n') }
    },
  })

  // 模型可调用的工具形态（与 /sb-archive 同一执行器）
  ctx.tools.register({
    name: 'speed_boost_archive_sessions',
    description: [
      '压缩已归档且长期未活动的会话日志（zstd 更高级别无损重编码），释放磁盘。',
      '安全边界：只处理「已归档」且最近活动距今 ≥ minDays 天的会话；正在进行的对话与近期会话绝不触碰；改写前先把原日志逐字节备份，校验失败自动回滚。',
      '默认 dryRun=true 只预览候选与原因；确认后再传 dryRun=false 真正压缩。',
    ].join('\n'),
    parameters: {
      type: 'object',
      properties: {
        dryRun: { type: 'boolean', description: 'true 只预览候选会话（默认 true）', default: true },
        minDays: { type: 'number', description: '最近活动距今的最小天数，1-3650（默认 7）', default: 7 },
        maxSessions: { type: 'number', description: '单次最多处理的会话数，1-500（默认 20）', default: 20 },
        sessionIds: { type: 'array', items: { type: 'string' }, description: '可选：只处理这些会话 id（仍受归档与天数约束，≤50 个）' },
      },
      required: [],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          dryRun: { type: 'boolean' },
          scanned: { type: 'number' },
          candidates: { type: 'number' },
          compressed: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                sessionId: { type: 'string' },
                beforeBytes: { type: 'number' },
                afterBytes: { type: 'number' },
                savedBytes: { type: 'number' },
                ratio: { type: 'number' },
              },
              required: ['sessionId'],
              additionalProperties: false,
            },
          },
          skipped: {
            type: 'array',
            items: {
              type: 'object',
              properties: { sessionId: { type: 'string' }, reason: { type: 'string' } },
              required: ['sessionId', 'reason'],
              additionalProperties: false,
            },
          },
          summary: { type: 'string' },
        },
        required: ['dryRun', 'scanned', 'candidates', 'compressed', 'skipped', 'summary'],
        additionalProperties: false,
      },
      render: (_args, value) => [{
        type: 'text',
        text: typeof value?.summary === 'string' ? value.summary : '见结构化结果',
      }],
    },
    timeoutMs: 3600000,
    async execute(args, exec) {
      const arg = (args ?? {})
      if (arg.dryRun !== undefined && typeof arg.dryRun !== 'boolean') {
        throw new Error('dryRun 必须是布尔值')
      }
      if (arg.minDays !== undefined && (!Number.isFinite(arg.minDays) || arg.minDays < 1 || arg.minDays > 3650)) {
        throw new Error('minDays 必须在 1-3650 之间')
      }
      if (arg.maxSessions !== undefined && (!Number.isInteger(arg.maxSessions) || arg.maxSessions < 1 || arg.maxSessions > 500)) {
        throw new Error('maxSessions 必须是 1-500 的整数')
      }
      if (arg.sessionIds !== undefined && (
        !Array.isArray(arg.sessionIds)
        || arg.sessionIds.length > 50
        || arg.sessionIds.some((id) => typeof id !== 'string')
      )) {
        throw new Error('sessionIds 必须是长度 ≤50 的字符串数组')
      }
      const report = await archival.run({
        signal: exec.signal,
        dryRun: arg.dryRun !== false,
        minDays: arg.minDays,
        maxSessions: arg.maxSessions,
        onlyIds: Array.isArray(arg.sessionIds) && arg.sessionIds.length > 0 ? arg.sessionIds : undefined,
      })
      return {
        dryRun: report.dryRun,
        scanned: report.scanned,
        candidates: report.inspected ?? report.candidates.length,
        compressed: report.compressed.map((entry) => ({
          sessionId: entry.sessionId,
          beforeBytes: entry.beforeBytes,
          afterBytes: entry.afterBytes,
          savedBytes: entry.savedBytes,
          ratio: entry.ratio,
        })),
        skipped: report.skipped.map((entry) => ({ sessionId: entry.sessionId, reason: entry.reason })),
        summary: renderArchiveReport(report),
      }
    },
  })
}
