# dsh-speed-boost

长上下文不拖慢 DSH 界面与响应的性能优化插件（基于 DSH 0.2.2-rc.5 长上下文卡顿剖析报告实现）。

核心承诺：**只提速、不动当前对话内容**。唯一会改写数据的部分是「归档会话压缩器」，它只处理「已归档且 ≥7 天未打开」的会话，且压缩前先逐字节备份。

## 功能

### Web 客户端（不动对话内容）

| 功能 | 说明 | 对应剖析报告 |
|---|---|---|
| 长文折叠 | 超过 1200 字符的助手回复/用户消息折叠为「预览行 + 展开」按钮；正在流式的行永不折叠 | B1③ |
| 轻量模式（**默认关**） | 只完整渲染最近 2 轮，更早的 user / assistant-step / tool-call 折叠成一行占位（点击展开）。实测三条真实重会话里，早期轮次已被长文折叠覆盖，轻量模式边际收益为 0；它适用于「早期轮次由大量短消息构成」的会话形状，因此保留为可选开关而非默认卖点 | B1②、B2、B10 |
| 开关 | 输入框下方两个小按钮（⚡ 轻量 / 📄 长文折叠），设置存 localStorage | — |

实现方式：捕获宿主 `conversation.chat.node` 的既有渲染器后注册包装层——只替换行内内容，ChatNodeSeat 的行骨架、锚点与滚动测量全部保留，因此不破坏宿主滚动定位与 turn-process 折叠（宿主折叠优先）。捕获失败（例如宿主升级改名）则保留宿主渲染器，安全降级。

### 宿主（不动对话内容）

| 命令 | 说明 | 对应剖析报告 |
|---|---|---|
| `/sb-stats [sessionId …]` | 每步开销账本：pre-step 链路耗时（系统提示词装配 + 插件钩子 + tokenMeter 测量）、表面节点数、每轮墙钟 | B3/B5/B9 观测 |
| `/sb-heavy [topN]` | 按日志字节数列出最重的会话（只 stat 不解码） | B4/B7 观测 |
| `/sb-warm <sessionId …>` | 手动预热：完整解码指定会话日志，命中宿主冷读缓存 | B7 |

### 归档会话压缩器（唯一改写数据的部分）

`/sb-archive` 与工具 `speed_boost_archive_sessions`（同一个执行器）：

- **硬约束**：只处理 `已归档` 且最近活动（日志 mtime 与最后事件时间取较新者）距今 ≥ 7 天的会话；正在进行的对话、近期会话、已加载会话、需要迁移的会话一律跳过；
- **先备份**：改写前把原日志逐字节复制到会话目录 `.speed-boost-backups/`（或配置的 `archive.backupRoot`）；
- **无损重编码**：同一份 JSONL 明文用更高 zstd 级别（默认 19）重编码，帧布局与宿主兼容（第一帧=头行、帧边界对齐整行）；回读校验明文逐字节一致，任何失败自动回滚；
- **默认只预览**：`/sb-archive` 是 dry-run；确认后 `/sb-archive --apply` 才改写；
- **回收空间**：备份默认保留，确认无误后 `/sb-archive --prune-backups` 清理旧备份，释放全部节省；
- 事件内容、顺序、数量完全不变，投影缓存 checkpoint 与搜索索引均不受影响。

典型流程：

```
/sb-heavy                 # 看看谁最重
/sb-archive               # 预览候选（只读）
/sb-archive --apply       # 执行压缩（自动备份 + 校验）
/sb-archive --prune-backups  # 确认无误后清理旧备份
```

## 配置

插件行 config（在插件管理器中编辑）：

| 键 | 默认 | 说明 |
|---|---|---|
| `archive.minDays` | 7 | 最近活动距今的最小天数 |
| `archive.maxSessions` | 20 | 单次最多处理的会话数 |
| `archive.maxLogBytes` | 268435456 (256 MB) | 超过该体积的日志跳过 |
| `archive.recompressLevel` | 19 | zstd 级别（1-22） |
| `archive.backupRoot` | 空 | 备份根目录；空 = 会话目录内 `.speed-boost-backups` |
| `ledger.enabled` | true | 每步开销账本开关（账本本身每步约一次 performance.now 的固定开销） |

客户端折叠设置（localStorage，无需配置）：

| 键 | 默认 | 说明 |
|---|---|---|
| `dsh-speed-boost.settings.v1.lightweight` | false | 轻量模式 |
| `…longFold` | true | 长文折叠 |
| `…longFoldChars` | 1200 | 长文阈值（字符数） |
| `…keepTurns` | 2 | 轻量模式保留完整渲染的最近轮数 |

## 与现有插件并存

- **不替换内置压缩引擎**（compaction-basic 与自定义 `ctx.compaction` 互斥，且替换会改动对话内容）——本插件默认对上下文零改动，与 compaction-basic、tool-result-pruner、spill、dsh-context、meow-memory 均可并存；
- 归档压缩只改写**已归档且长期未活动**会话的日志文件（内容不变，仅压缩比更高），不影响任何正在运行的会话；
- `/compact` 仍由内置引擎处理，与本插件无交互。

## 已知限制

- 折叠行隐藏了该行的内联操作按钮（复制/派生等），点击「展开」即恢复完整渲染；
- 轻量模式的「最新轮」由本会话已渲染行中观察到的最大轮号决定：新窗口首屏渲染后自动收敛；轮距阈值可在 localStorage 调整；实测（docs/benchmark-report.md）三条真实重会话上轻量模式相对「仅长文折叠」边际收益为 0，仅在早期轮次由大量短消息构成时才有额外收益，故默认关闭；
- 每步开销账本数据驻内存，宿主重启后清零；账本只测 pre-step 链路整体，无法细分到单个插件（宿主未提供 system-prompt 装配级事件）；
- 宿主前端消息列表本身未虚拟化（B1 根因在宿主），本插件以折叠替代，效果为「DOM 大幅削减」而非「严格窗口化」；
- 自动空闲预热未实现（避免后台解码开销），提供 `/sb-warm` 手动入口。

## 安装

发布包提供两种格式，**安装方式不同**：

| 格式 | 安装方式 |
|---|---|
| `.tgz`（推荐） | 命令行一句话：`dsh plugin add dsh-speed-boost-0.1.1.tgz`（pnpm 接受 tarball，自动注册进 profile bundles） |
| `.zip` | **不能直接 `dsh plugin add`**（实测 `ERR_PNPM_NOT_PACKAGE_DIRECTORY`，pnpm 只接受目录或 tarball）。两种装法：① 把 zip 拖进 DSH 对话、对助手说「安装这个插件」，助手按 zip 根目录的 `INSTALL.md` 流程执行（解压到持久目录 → `dsh plugin add <解压目录>`）；② 解压后手动运行包内 `install.ps1` |

详细流程见包内 `INSTALL.md`（zip 根）。`dsh plugin add` 会自动把插件注册进 profile bundles，装完重启 DSH 生效。

headless / 无工作区的 profile：宿主半边（开销账本、`/sb-*` 命令、工具）照常激活；归档压缩器因缺少归档集合会安全停用并提示（有意降级）。

## 打包

Windows（PowerShell）：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/pack.ps1
```

同时产出：

- `dist/dsh-speed-boost-<version>.zip`（zip 根即包根，含 `INSTALL.md` 与 `install.ps1`）
- `dist/dsh-speed-boost-<version>.tgz`（npm pack 布局，条目以 `package/` 为根，可直接 `dsh plugin add`）

## 开发与验证

- 宿主 API 以安装版 0.2.2-rc.5 源码核对：`ctx.sessionPersistence`（list/stat/open）、`ctx.workspaceRegistry.archivedSessionIds`、`ctx.commands.register`、`ctx.tools.register`、`agent/pre-step`（waterfall）与 `agent/turn-stopping` 事件、`conversation.chat.node` 槽位契约（dsh-cordis-client-runner 内置契约表）；
- zstd 帧结构移植自宿主 `dsh-session-persistence-jsonl/src/zstd.ts` 的 `scanZstdFrames`；
- 每个优化点与剖析报告的对应关系见 `docs/implementation.md`。

## 许可

本仓库源码可自由使用（与 DSH 插件生态一致的本地插件约定）。
