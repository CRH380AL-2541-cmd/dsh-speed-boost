# Changelog

## 0.1.1 (2026-12-05)

修复 0.1.0 验证发现的两个硬缺口 + 两个建议：

- **可选注入 workspaceRegistry**：headless 等不提供该服务的 profile 下，0.1.0 整条插件 pending 不激活（`waiting for service: workspaceRegistry`）。现改为经 `ctx.get` 可选访问：缺失时归档压缩器安全停用并给出明确提示，开销账本、`/sb-*` 命令与模型工具照常激活；web profile 行为不回退。
- **双格式打包**：`scripts/pack.ps1` 同时产出 `dist/dsh-speed-boost-0.1.1.zip` 与 `dsh-speed-boost-0.1.1.tgz`（npm pack 布局，条目以 `package/` 为根，可直接 `dsh plugin add`；无 npm 时回退 Windows bsdtar 等价布局）。
- **安装文档改写**：README/CHANGES/docs/DETAIL.md 安装章节写明——tgz 命令行一句话安装；zip 拖进对话由助手按 zip 根 `INSTALL.md` 流程（解压→`dsh plugin add` 目录）安装，或手动跑 `install.ps1`；明确 zip 不能直接 `dsh plugin add`。`INSTALL.md` 与 `install.ps1` 已放进 zip 根。
- **轻量模式实测注记**：保留但默认关；文档注明实测三条真实会话上轻量模式相对「仅长文折叠」边际收益为 0，适用形状为「早期轮次由大量短消息构成」。

## 0.1.0 (2026-12-05)

首个版本（对应剖析报告 docs/profile-report.md，DSH 0.2.2-rc.5）：

- Web 客户端：user / assistant-step / tool-call 三类节点渲染器包装层——长文折叠（默认开）与轻量模式（默认关，输入框下方开关切换），折叠只替换行内内容、保留宿主锚点与滚动测量（B1/B2/B10）；
- 宿主：每步开销账本 `/sb-stats`（B3/B5/B9 观测）、会话体重报告 `/sb-heavy`、手动预热 `/sb-warm`（B7）；
- 归档会话压缩器：`/sb-archive`（默认预览，--apply 执行）与工具 `speed_boost_archive_sessions`——只处理已归档且 ≥7 天未活动的会话；备份 → 高压缩级 zstd 无损重编码 → 字节级回读校验 → 失败自动回滚；`--prune-backups` 清理旧备份；
- 明确不实现：替换 ctx.compaction 引擎（与内置 compaction-basic 互斥且会改动对话内容）、自动空闲预热（避免后台解码开销）、投影状态裁剪（宿主未暴露稳定路径）。
