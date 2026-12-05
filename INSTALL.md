# 安装 dsh-speed-boost

本文件放在 zip 包根目录，供「拖进对话」安装流程中的 DSH 助手阅读执行；人类用户也可以照做。

## 重要前提（两种格式的区别）

| 格式 | 能否直接 `dsh plugin add` | 安装方式 |
|---|---|---|
| `.tgz` | ✅ 可以（pnpm 接受 tarball） | 命令行一句话 |
| `.zip` | ❌ **不可以**（实测 `ERR_PNPM_NOT_PACKAGE_DIRECTORY`，pnpm 只接受目录或 tarball） | 先解压，再 `dsh plugin add <解压目录>` |

**zip 不能直接 `dsh plugin add`**——必须先解压。

## 方式 A（推荐，命令行）：用 .tgz 一句话安装

```powershell
dsh plugin add dsh-speed-boost-0.1.1.tgz
```

`dsh plugin add` 会自动把 `dsh-speed-boost` 注册进 profile bundles，无需手改配置。

## 方式 B：zip 拖进 DSH 对话，让助手安装

1. 把 `dsh-speed-boost-0.1.1.zip` 拖进 DSH 对话输入框；
2. 对助手说：**「安装这个插件」**；
3. 助手按本文件执行以下流程（请逐条执行，不要跳过验证）：

   1. 解压 zip 到**持久目录**（解压目录必须长期保留，`dsh plugin add` 会引用该目录），例如：
      ```powershell
      Expand-Archive -Path <zip 路径> -DestinationPath "$env:USERPROFILE\.dsh\plugins\dsh-speed-boost-0.1.1" -Force
      ```
   2. 确认解压目录根直接是包内容：必须能看到 `package.json`、`cordis.patch.yml`、`index.js`、`client.js`、`INSTALL.md`（没有多余的一层包裹目录）；
   3. 注册并安装：
      ```powershell
      dsh plugin add "<解压目录>"
      ```
   4. 验证输出包含 `+ dsh-speed-boost 0.1.1`；
   5. 重启 DSH（桌面端重启应用；CLI 重新 `dsh` 启动）。

## 方式 C：zip 手动安装（不经过助手）

解压后，在解压目录（包根）里直接运行：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File install.ps1
```

`install.ps1` 会对「自身所在目录」执行 `dsh plugin add`。解压目录同样必须长期保留。

## 常见问题

- **`dsh` 不在 PATH**：用 DSH 安装目录下的 `dsh.cmd` 全路径代替，或先把它加入 PATH。
- **重复安装**：再次 add 同一目录输出 `Already up to date`，无害。
- **卸载**：`dsh plugin remove dsh-speed-boost`（或按 DSH 插件管理器界面操作）。
- **headless / 无工作区的 profile**：插件宿主半边（开销账本、命令）照常激活；归档压缩器因缺少归档集合会安全停用并给出明确提示（这是有意的降级，不是故障）。
