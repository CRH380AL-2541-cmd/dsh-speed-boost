# 一键打包 dsh-speed-boost：同时产出 zip 与 .tgz（npm pack 格式）。
# 用法（PowerShell）：powershell -NoProfile -ExecutionPolicy Bypass -File scripts/pack.ps1 [-OutDir dist]
param(
  [string]$OutDir = "dist"
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$pkgPath = Join-Path $root 'package.json'
$pkg = Get-Content $pkgPath -Raw -Encoding UTF8 | ConvertFrom-Json
$pkgName = [string]$pkg.name
$pkgVersion = [string]$pkg.version

$required = @(
  'package.json', 'cordis.patch.yml', 'index.js', 'client.js',
  'icon.svg', 'README.md', 'CHANGES.md', 'INSTALL.md', 'install.ps1',
  'lib/archival.js', 'lib/ledger.js', 'lib/zstd-frames.js',
  'locale/en.json', 'locale/zh.json', 'docs/DETAIL.md'
)
foreach ($rel in $required) {
  $src = Join-Path $root $rel
  if (-not (Test-Path $src)) { throw "missing file: $rel" }
}

# 暂存区：包内容直接放在 package/ 下（zip 取内容作根；tar -C 引用 package 得到 npm 布局）
$stage = Join-Path $root '.pack-stage'
if (Test-Path $stage) { Remove-Item $stage -Recurse -Force }
$dest = Join-Path $stage "package"
New-Item -ItemType Directory -Path $dest -Force | Out-Null

foreach ($rel in @('package.json','cordis.patch.yml','index.js','client.js','icon.svg','README.md','CHANGES.md','INSTALL.md','install.ps1')) {
  Copy-Item (Join-Path $root $rel) (Join-Path $dest $rel)
}
foreach ($dir in @('lib', 'locale', 'docs', 'scripts')) {
  $src = Join-Path $root $dir
  if (Test-Path $src) { Copy-Item $src (Join-Path $dest $dir) -Recurse }
}

# 校验打包清单：files 字段中每个条目都应在暂存区有对应文件
$staged = Get-ChildItem -Path $dest -Recurse -File | ForEach-Object { $_.FullName.Substring($dest.Length + 1).Replace('\', '/') }
foreach ($pattern in @($pkg.files)) {
  if ($null -eq $pattern -or [string]$pattern -eq '') { continue }
  $hit = $false
  foreach ($stagedName in $staged) {
    if ($stagedName -like $pattern -or $stagedName.StartsWith([string]$pattern + '/') -or $pattern -like ('*' + $stagedName + '*')) { $hit = $true; break }
  }
  if (-not $hit) { Write-Warning "files entry has no staged file: $pattern" }
}

$zipDir = Join-Path $root $OutDir
New-Item -ItemType Directory -Path $zipDir -Force | Out-Null
$zip = Join-Path $zipDir "$pkgName-$pkgVersion.zip"
$tgz = Join-Path $zipDir "$pkgName-$pkgVersion.tgz"
if (Test-Path $zip) { Remove-Item $zip -Force }
if (Test-Path $tgz) { Remove-Item $tgz -Force }

# zip：暂存 package/ 的内容作为 zip 根（解压即包根）
$items = Get-ChildItem -Path $dest -Force | ForEach-Object { $_.FullName }
Compress-Archive -Path $items -DestinationPath $zip
Write-Host "packed zip: $zip"

# tgz：优先 npm pack（官方 npm 布局：条目以 package/ 为根，本地 cache 避免全局写入）；
# 失败或没有 npm 时回退 Windows bsdtar 等价布局
$tgzOk = $false
$npm = $null
foreach ($candidate in @('npm.cmd', 'npm')) {
  $cmd = Get-Command $candidate -ErrorAction SilentlyContinue
  if ($null -ne $cmd) { $npm = $cmd.Source; break }
}
if ($null -ne $npm) {
  $npmCache = Join-Path $stage ".npm-cache"
  & $npm pack $dest --pack-destination $zipDir --cache $npmCache --no-audit --no-fund | Out-Null
  $npmExit = $LASTEXITCODE
  $produced = Join-Path $zipDir "$pkgName-$pkgVersion.tgz"
  if ($npmExit -eq 0 -and (Test-Path $produced)) {
    Write-Host "packed tgz (npm pack): $produced"
    $tgzOk = $true
  } else {
    Write-Warning "npm pack 失败（exit $npmExit），回退 bsdtar 布局"
  }
}
if (-not $tgzOk) {
  $tar = 'C:\Windows\System32\tar.exe'
  if (-not (Test-Path $tar)) { throw "未找到 npm 与 tar，无法生成 .tgz（请安装 Node.js 或使用 Windows tar）" }
  & $tar -czf $tgz -C $stage package
  if ($LASTEXITCODE -ne 0) { throw "tar failed (exit $LASTEXITCODE)" }
  Write-Host "packed tgz (bsdtar): $tgz"
}

Remove-Item $stage -Recurse -Force
Write-Host "done: $zip  +  $tgz"
