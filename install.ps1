# dsh-speed-boost 手动安装脚本。
# 用法：解压 zip 后，在包根目录（本文件所在目录）运行：
#   powershell -NoProfile -ExecutionPolicy Bypass -File install.ps1
# 行为：对自身所在目录执行 dsh plugin add；该目录必须长期保留。
$ErrorActionPreference = 'Stop'
$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$dsh = $null
foreach ($name in @('dsh', 'dsh.cmd')) {
  $cmd = Get-Command $name -ErrorAction SilentlyContinue
  if ($null -ne $cmd) { $dsh = $cmd.Source; break }
}
if ($null -eq $dsh) {
  throw "未找到 dsh 命令。请先安装 DeepSeek Harness 并把 dsh 加入 PATH，然后重试；或手动执行：dsh plugin add ""$dir"""
}
Write-Host "dsh-speed-boost: plugin add $dir"
& $dsh plugin add $dir
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
Write-Host "dsh-speed-boost 安装完成。重启 DSH 生效。"
