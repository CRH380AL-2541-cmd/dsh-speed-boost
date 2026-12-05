/**
 * 每步开销账本（对应剖析报告 B3/B5/B9 的观测需求）。
 *
 * 在 agent/pre-step waterfall 上以 prepend 计时整条链路 —— 系统提示词装配、
 * 插件 section/context 渲染、tokenMeter.measure 等固定开销都发生在 next()
 * 内 —— 并把每次步进记录下来（O(1) 聚合，不随会话事件数增长）。
 * agent/turn-stopping 记录每轮墙钟。
 *
 * 注意：
 *  - 账本自身只增加每次步进约一次 performance.now + Map 更新的固定开销；
 *  - 数据驻内存，重启即清零（这是刻意取舍：不注册投影，避免放大 B4/B9）；
 *  - 只观测，绝不改动消息或拦截 step。
 */
import { performance } from 'node:perf_hooks'

const MAX_TRACKED_SESSIONS = 200

function createEntry(sessionId) {
  return {
    sessionId,
    steps: 0,
    preStepMsTotal: 0,
    preStepMsMax: 0,
    preStepMsLast: 0,
    surfaceNodesLast: -1,
    turns: 0,
    turnMsTotal: 0,
    turnMsLast: 0,
    lastStepAt: 0,
    turnStartedAt: 0,
    lastTurn: -1,
  }
}

export function installLedger(ctx, config = {}) {
  if (config.enabled === false) {
    return { snapshot: () => [], reset: () => {}, dispose: () => {} }
  }
  const stats = new Map()

  const touch = (sessionId) => {
    let entry = stats.get(sessionId)
    if (entry === undefined) {
      if (stats.size >= MAX_TRACKED_SESSIONS) {
        const oldest = stats.keys().next().value
        stats.delete(oldest)
      }
      entry = createEntry(sessionId)
      stats.set(sessionId, entry)
    }
    return entry
  }

  ctx.on('agent/pre-step', async (payload, next) => {
    const started = performance.now()
    try {
      return await next()
    } finally {
      // 注意：finally 内绝不 return——会吞掉 next() 的 PreStepDecision。
      try {
        const sessionId = payload?.agent?.session?.id
        if (typeof sessionId === 'string') {
          const elapsed = performance.now() - started
          const entry = touch(sessionId)
          entry.steps += 1
          entry.preStepMsTotal += elapsed
          entry.preStepMsLast = elapsed
          if (elapsed > entry.preStepMsMax) entry.preStepMsMax = elapsed
          entry.lastStepAt = Date.now()
          const surface = payload.agent.session.surface
          entry.surfaceNodesLast = Array.isArray(surface?.nodes) ? surface.nodes.length : -1
          if (payload?.turn !== entry.lastTurn) {
            entry.lastTurn = payload?.turn ?? entry.lastTurn
            entry.turnStartedAt = started
          }
        }
      } catch { /* 账本绝不能破坏 step 链路 */ }
    }
  }, true)

  ctx.on('agent/turn-stopping', (payload) => {
    try {
      const sessionId = payload?.agent?.session?.id
      if (typeof sessionId !== 'string') return
      const entry = touch(sessionId)
      entry.turns += 1
      const elapsed = entry.turnStartedAt > 0 ? performance.now() - entry.turnStartedAt : 0
      entry.turnMsTotal += elapsed
      entry.turnMsLast = elapsed
      entry.turnStartedAt = 0
    } catch { /* 同上 */ }
  })

  return {
    snapshot(sessionIds) {
      if (sessionIds === undefined) return [...stats.values()].map((e) => ({ ...e }))
      const wanted = new Set(sessionIds)
      return [...stats.values()].filter((e) => wanted.has(e.sessionId)).map((e) => ({ ...e }))
    },
    reset() {
      stats.clear()
    },
    dispose() {
      stats.clear()
    },
  }
}

export function renderLedgerReport(ledger, sessionIds) {
  const rows = ledger.snapshot(sessionIds)
  if (rows.length === 0) {
    return '账本暂无数据。等待下一步（或新一轮）完成后重试；数据驻内存，宿主重启后清零。'
  }
  const lines = ['每步开销账本（pre-step 链路 = 系统提示词装配 + 插件钩子 + tokenMeter 测量等）']
  for (const entry of rows) {
    const avg = entry.steps > 0 ? entry.preStepMsTotal / entry.steps : 0
    lines.push(`${entry.sessionId.slice(0, 28)}`)
    lines.push(`  steps=${entry.steps}  pre-step 平均 ${avg.toFixed(1)} ms / 最大 ${entry.preStepMsMax.toFixed(1)} ms / 最近 ${entry.preStepMsLast.toFixed(1)} ms`)
    lines.push(`  表面节点 ${entry.surfaceNodesLast}  轮数 ${entry.turns}（最近一轮 ${(entry.turnMsLast / 1000).toFixed(1)} s）`)
  }
  lines.push('提示：pre-step 平均耗时越接近模型推理耗时，说明每步固定开销占比越高；')
  lines.push('surface 节点数随会话增长是 B3/B5 固定开销的直接来源，可用 /sb-archive 压缩归档会话、/compact 压缩当前会话。')
  return lines.join('\n')
}
