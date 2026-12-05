/**
 * dsh-speed-boost — Web 客户端半边。
 *
 * 对应剖析报告 B1/B2/B10：
 *  1) 折叠渲染：捕获宿主 conversation.chat.node 的既有渲染器
 *     （user / assistant-step / tool-call 三个最重的 kind），注册包装层——
 *     长消息折叠为「预览行 + 点击展开」（长文折叠，默认开），
 *     或按轮距折叠为一行占位（轻量模式，默认关，可在输入框下方切换）。
 *     ChatNodeSeat 的行骨架、锚点与滚动测量全部保留，折叠只替换行内内容，
 *     因此不破坏宿主滚动定位；折叠行高度固定且短，顺带降低 B2 的测量成本。
 *  2) 永不折叠正在流式的行；宿主自己的 turn-process 折叠优先。
 *  3) 轻量模式/长文折叠开关：conversation.composer.dock 内的两个小按钮，
 *     设置存 localStorage，跨会话生效。
 *
 * 注册全部经 ctx.slots.inject（随 ctx 生命周期清理）；捕获失败则保留宿主
 * 渲染器（安全降级，不影响聊天功能）。
 */
window.__ModuleLoader__.load({
  id: 'dsh-speed-boost',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const NS = 'speed-boost'
    const SETTINGS_KEY = 'dsh-speed-boost.settings.v1'
    const FOLD_KINDS = ['assistant-step', 'user', 'tool-call']
    const MAX_SESSION_STATES = 200

    const DEFAULTS = Object.freeze({
      lightweight: false,
      longFold: true,
      longFoldChars: 1200,
      keepTurns: 2,
    })

    const DICT_ZH = {
      'toggle.lightweight': '⚡ 轻量',
      'toggle.lightweight.title': '轻量模式：只完整渲染最近几轮，更早的消息折叠为一行占位（点击可展开）',
      'toggle.longFold': '📄 长文折叠',
      'toggle.longFold.title': '超长消息折叠为预览行，点击展开全文',
      'fold.expand': '展开',
      'fold.user': '用户消息',
      'fold.assistant': '助手回复',
      'fold.tool': '工具调用',
      'fold.chars': '{n}k 字符',
    }
    const DICT_EN = {
      'toggle.lightweight': '⚡ Lightweight',
      'toggle.lightweight.title': 'Lightweight mode: render only recent turns fully; older messages fold into one-line placeholders (click to expand)',
      'toggle.longFold': '📄 Fold long',
      'toggle.longFold.title': 'Fold over-long messages into a preview line; click to expand',
      'fold.expand': 'Expand',
      'fold.user': 'User message',
      'fold.assistant': 'Assistant reply',
      'fold.tool': 'Tool call',
      'fold.chars': '{n}k chars',
    }

    // ---- 设置存储（localStorage 持久化 + 订阅） ----
    function loadSettings() {
      try {
        const raw = window.localStorage.getItem(SETTINGS_KEY)
        if (!raw) return { ...DEFAULTS }
        const parsed = JSON.parse(raw)
        if (typeof parsed !== 'object' || parsed === null) return { ...DEFAULTS }
        return { ...DEFAULTS, ...parsed }
      } catch {
        return { ...DEFAULTS }
      }
    }
    const settingsStore = (() => {
      let value = loadSettings()
      const listeners = new Set()
      return {
        getSnapshot: () => value,
        subscribe(listener) {
          listeners.add(listener)
          return () => { listeners.delete(listener) }
        },
        set(patch) {
          value = { ...value, ...patch }
          try { window.localStorage.setItem(SETTINGS_KEY, JSON.stringify(value)) } catch { /* 隐私模式等 */ }
          for (const listener of [...listeners]) {
            try { listener() } catch { /* 单个订阅失败不影响其它 */ }
          }
        },
      }
    })()

    // ---- 每会话「已见最大轮号」状态（驱动轻量模式） ----
    const sessionStates = new Map()
    function createSessionState() {
      let maxTurn = -1
      const listeners = new Set()
      return {
        getSnapshot: () => maxTurn,
        subscribe(listener) {
          listeners.add(listener)
          return () => { listeners.delete(listener) }
        },
        observe(turn) {
          if (typeof turn !== 'number' || turn <= maxTurn) return
          maxTurn = turn
          for (const listener of [...listeners]) {
            try { listener() } catch { /* 同上 */ }
          }
        },
      }
    }
    function sessionStateFor(sessionId) {
      let state = sessionStates.get(sessionId)
      if (state !== undefined) {
        sessionStates.delete(sessionId)
        sessionStates.set(sessionId, state)
        return state
      }
      if (sessionStates.size >= MAX_SESSION_STATES) {
        const oldest = sessionStates.keys().next().value
        sessionStates.delete(oldest)
      }
      state = createSessionState()
      sessionStates.set(sessionId, state)
      return state
    }

    // ---- React 订阅辅助（useSyncExternalStore，缺失时降级） ----
    function useExternal(subscribe, getSnapshot) {
      const sub = React.useCallback((cb) => (subscribe ? subscribe(cb) : () => {}), [subscribe])
      const snap = React.useCallback(() => (getSnapshot ? getSnapshot() : -1), [getSnapshot])
      if (typeof React.useSyncExternalStore === 'function') {
        return React.useSyncExternalStore(sub, snap, snap)
      }
      const [value, setValue] = React.useState(snap)
      React.useEffect(() => sub(() => setValue(snap())), [sub, snap])
      return value
    }
    function useSettings() {
      const subscribe = React.useCallback((cb) => settingsStore.subscribe(cb), [])
      const getSnapshot = React.useCallback(() => settingsStore.getSnapshot(), [])
      return useExternal(subscribe, getSnapshot)
    }

    // ---- 内容提取（防御式，任何畸形节点都不抛） ----
    function nodeTurn(node) {
      const location = node?.location
      if (location?.kind === 'turn' || location?.kind === 'step') {
        return typeof location.turn?.turn === 'number' ? location.turn.turn : undefined
      }
      return undefined
    }
    function assistantText(node) {
      let total = 0
      let preview = ''
      const blocks = node?.data?.blocks
      if (Array.isArray(blocks)) {
        for (const block of blocks) {
          if (block?.kind === 'text' && typeof block.text === 'string') {
            total += block.text.length
            if (preview === '') preview = block.text.slice(0, 240)
          }
        }
      }
      if (total === 0) {
        const content = node?.data?.finalNode?.content
        if (Array.isArray(content)) {
          for (const block of content) {
            if (block?.type === 'text' && typeof block.text === 'string') {
              total += block.text.length
              if (preview === '') preview = block.text.slice(0, 240)
            }
          }
        }
      }
      return { total, preview }
    }
    function userText(node) {
      let total = 0
      let preview = ''
      const content = node?.data?.content
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block?.type === 'text' && typeof block.text === 'string') {
            total += block.text.length
            if (preview === '') preview = block.text.slice(0, 240)
          }
        }
      }
      return { total, preview }
    }
    function toolTitle(node) {
      const root = node?.data?.root
      if (root && typeof root.name === 'string' && root.name !== '') return root.name
      return undefined
    }
    function isSettledTool(node) {
      const root = node?.data?.root
      return !!root && typeof root === 'object' && 'kind' in root
    }

    function contentOf(kind, node) {
      if (kind === 'assistant-step') return assistantText(node)
      if (kind === 'user') return userText(node)
      return { total: 0, preview: toolTitle(node) ?? '' }
    }

    // ---- 折叠决策 ----
    function decideFold(kind, node, settings, maxTurn, props) {
      if (!node) return null
      const turn = nodeTurn(node)
      // 正在流式的行永不折叠
      if (node?.data?.status === 'running') return null
      // 宿主自己的 turn-process 折叠优先
      if (props?.turnProcess?.foldable === true) return null
      if (settings?.lightweight && typeof turn === 'number' && maxTurn - turn >= settings.keepTurns) {
        if (kind === 'tool-call' && !isSettledTool(node)) return null
        const content = contentOf(kind, node)
        return { reason: 'turn', turn, total: content.total, preview: content.preview }
      }
      if (settings?.longFold && (kind === 'assistant-step' || kind === 'user')) {
        const content = contentOf(kind, node)
        if (content.total > settings.longFoldChars) {
          return { reason: 'long', total: content.total, preview: content.preview }
        }
      }
      return null
    }

    // ---- 折叠行 UI ----
    const foldStyles = {
      row: {
        display: 'flex', alignItems: 'center', gap: 8,
        padding: '2px 6px', fontSize: '0.85em', lineHeight: '20px',
        height: 26, overflow: 'hidden', whiteSpace: 'nowrap',
        color: 'var(--color-text-secondary, #8b8b8b)',
        background: 'var(--color-bg-subtle, transparent)',
        border: '1px dashed var(--color-border-subtle, #c9c9c9)',
        borderRadius: 6, cursor: 'default', minWidth: 0,
      },
      label: { opacity: 0.75, flex: '0 0 auto' },
      preview: { overflow: 'hidden', textOverflow: 'ellipsis', flex: '1 1 auto', minWidth: 0 },
      size: { opacity: 0.6, flex: '0 0 auto' },
      button: {
        flex: '0 0 auto', fontSize: 'inherit', lineHeight: 'inherit',
        padding: '0 8px', height: 20, cursor: 'pointer',
        color: 'var(--color-text-accent, #247bbf)', background: 'transparent',
        border: '1px solid currentColor', borderRadius: 10,
      },
    }
    function FoldedRow({ fold, label, t, onExpand }) {
      const size = fold.total >= 1000
        ? t('fold.chars', { n: (fold.total / 1000).toFixed(1) })
        : `${fold.total} 字`
      return h('div', {
        style: foldStyles.row,
        'data-speedboost-folded': '1',
        'data-speedboost-reason': fold.reason,
        title: t('toggle.lightweight.title'),
      },
        h('span', { style: foldStyles.label }, label),
        h('span', { style: foldStyles.preview }, fold.preview || ''),
        h('span', { style: foldStyles.size }, size),
        h('button', {
          type: 'button',
          style: foldStyles.button,
          onClick: (event) => {
            if (event?.stopPropagation) event.stopPropagation()
            if (event?.preventDefault) event.preventDefault()
            onExpand()
          },
        }, t('fold.expand')),
      )
    }

    // ---- 包装器工厂 ----
    function foldLabel(t, kind) {
      if (kind === 'user') return t('fold.user')
      if (kind === 'tool-call') return t('fold.tool')
      return t('fold.assistant')
    }
    const ownedComponents = new Set()

    function makeWrapper(Host, kind, t) {
      function Wrapper(props) {
        const settings = useSettings()
        const state = props?.speedBoost?.state
        const maxTurn = useExternal(state?.subscribe, state?.getSnapshot)
        const [expanded, setExpanded] = React.useState(false)
        const node = props?.node
        const turn = nodeTurn(node)
        React.useEffect(() => {
          if (state) state.observe(turn)
        }, [state, turn])
        const fold = React.useMemo(
          () => decideFold(kind, node, settings, maxTurn, props),
          [kind, node, settings, maxTurn, props],
        )
        if (fold && !expanded) {
          return h(FoldedRow, {
            fold,
            label: foldLabel(t, kind),
            t,
            onExpand: () => setExpanded(true),
          })
        }
        return h(Host, props)
      }
      Wrapper.displayName = `SpeedBoostFold(${kind})`
      return Wrapper
    }

    // ---- 注册包装器（捕获宿主条目，失败则安全降级） ----
    // 宿主经 ctx.slots.inject(name, factory) 注册渲染器，工厂在槽位声明时才执行，
    // 因此捕获必须放在我方工厂内部（并订阅槽位变化自愈），不能只在 apply 时读一次。
    function wrapKind(ctx, kind, t) {
      const isLive = (entry) => (typeof ctx.slots.isLive === 'function' ? ctx.slots.isLive(entry) : true)
      const readEntries = () => {
        try {
          const entries = ctx.slots.entries('conversation.chat.node')
          return Array.isArray(entries) ? entries : []
        } catch { return [] }
      }
      const findHost = () => readEntries().find((entry) => (
        isLive(entry)
        && entry?.options?.key === kind
        && entry.registrant !== 'dsh-speed-boost'
        && !ownedComponents.has(entry.component)
        && typeof entry.component === 'function'
      ))
      const mineLive = () => readEntries().some((entry) => (
        ownedComponents.has(entry.component) && entry?.options?.key === kind
      ))
      const factory = () => {
        if (mineLive()) return () => {}
        const host = findHost()
        if (!host) return () => {}
        const Host = host.component
        const hostInject = typeof host.inject === 'function' ? host.inject : undefined
        const options = {
          name: 'conversation.chat.node',
          key: kind,
          inject: (...args) => {
            const [sessionId] = args
            const hostInjected = hostInject ? hostInject(...args) : {}
            const merged = hostInjected && typeof hostInjected === 'object' ? hostInjected : {}
            return { ...merged, speedBoost: { state: sessionStateFor(sessionId), kind } }
          },
        }
        if (host.locale) options.locale = host.locale
        if (host.children) options.children = host.children
        const Wrapper = makeWrapper(Host, kind, t)
        ownedComponents.add(Wrapper)
        try {
          return ctx.slots.register(options, Wrapper)
        } catch (error) {
          ownedComponents.delete(Wrapper)
          try { ctx.logger?.warn('dsh-speed-boost: 无法注册 %s 折叠渲染器：%s', kind, error?.message ?? error) } catch { /* ignore */ }
          return () => {}
        }
      }
      try { ctx.slots.inject('conversation.chat.node', factory) } catch { /* 槽位体系异常则完全降级 */ }
      let off = () => {}
      try {
        const unsub = ctx.slots.subscribe('conversation.chat.node', () => {
          if (mineLive()) return
          try { ctx.slots.inject('conversation.chat.node', factory) } catch { /* ignore */ }
        })
        if (typeof unsub === 'function') off = unsub
      } catch { /* 订阅失败则依赖工厂内捕获 */ }
      ctx.effect(() => () => { off() })
    }

    // ---- 输入框下方开关 ----
    function ToggleChip({ t }) {
      const settings = useSettings()
      const chip = (active, label, title, onToggle) => h('button', {
        type: 'button',
        'aria-pressed': active,
        title,
        onClick: (event) => {
          if (event?.stopPropagation) event.stopPropagation()
          onToggle()
        },
        style: {
          fontSize: '0.82em', lineHeight: '20px', height: 22, padding: '0 10px',
          cursor: 'pointer', borderRadius: 11, border: '1px solid',
          borderColor: 'var(--color-border-subtle, #c9c9c9)',
          background: active ? 'var(--color-bg-accent-subtle, #e3f0fb)' : 'var(--color-bg-subtle, transparent)',
          color: active ? 'var(--color-text-accent, #247bbf)' : 'var(--color-text-secondary, #8b8b8b)',
        },
      }, label)
      return h('div', { style: { display: 'inline-flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' } },
        chip(settings.lightweight, t('toggle.lightweight'), t('toggle.lightweight.title'), () => settingsStore.set({ lightweight: !settings.lightweight })),
        chip(settings.longFold, t('toggle.longFold'), t('toggle.longFold.title'), () => settingsStore.set({ longFold: !settings.longFold })),
      )
    }

    function interpolate(text, params) {
      return String(text).replace(/\{(\w+)\}/g, (_all, key) => (params && key in params ? String(params[key]) : ''))
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        try {
          // locale：可用则注册字典并绑定，不可用则回退中文
          let t = (key, params) => interpolate(DICT_ZH[key] ?? key, params)
          const locale = typeof ctx.get === 'function' ? ctx.get('locale') : undefined
          if (locale && typeof locale.register === 'function' && typeof locale.bind === 'function') {
            try {
              ctx.effect(() => locale.register(NS, { zh: DICT_ZH, en: DICT_EN }), 'dsh-speed-boost: dictionaries')
              t = locale.bind(NS)
              const tBound = (key, params) => {
                try { return t(key, params) } catch { return interpolate(DICT_ZH[key] ?? key, params) }
              }
              t = tBound
            } catch { /* 回退 */ }
          }

          for (const kind of FOLD_KINDS) wrapKind(ctx, kind, t)

          ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
            name: 'conversation.composer.dock',
            id: 'speed-boost-toggles',
            order: 40,
            label: () => 'dsh-speed-boost',
          }, () => h(ToggleChip, { t })))
        } catch (error) {
          try { ctx.logger?.warn('dsh-speed-boost: 客户端初始化失败：%s', error?.message ?? error) } catch { /* ignore */ }
        }
      },
    }
  },
})
