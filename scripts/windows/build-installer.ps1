<#
.SYNOPSIS
  Build T3 Account Switcher for Windows 10/11 (x64 or arm64): the app exe and an NSIS installer (setup.exe).

.DESCRIPTION
  Works with either Rust toolchain:
    - MSVC (x86_64-pc-windows-msvc, needs Visual Studio Build Tools "Desktop development with C++"):
      WebView2Loader is linked into the exe statically.
    - GNU  (x86_64-pc-windows-gnu): the exe loads WebView2Loader.dll at startup, so this script ships the DLL
      from the webview2-com-sys crate inside the installer (src-tauri/tauri.windows-gnu.conf.json).

  The project path is resolved through junctions and symbolic links first; Vite refuses to build a project whose
  path differs from its real path.

  The installer never carries a Google OAuth client: if CODEX_SWITCHER_ANTIGRAVITY_CLIENT_ID/SECRET are set the
  build would embed them, so the script stops unless -AllowEmbeddedOAuthClient is given (private builds only).

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\windows\build-installer.ps1
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\windows\build-installer.ps1 -Test -TestFilter claude_
#>
param(
  [switch]$Test,
  [string]$TestFilter = '',
  [switch]$SkipNpmCi,
  [switch]$AllowEmbeddedOAuthClient
)
$ErrorActionPreference = 'Continue'

function Fail([string]$msg) { Write-Host "!! $msg" -ForegroundColor Red; exit 1 }
function Step([string]$name, [scriptblock]$cmd) {
  Write-Host "== $name ($(Get-Date -Format o))"
  & $cmd
  if ($LASTEXITCODE -ne 0) { Fail "$name failed (exit $LASTEXITCODE)" }
}
function Resolve-RealPath([string]$path, [int]$depth = 0) {
  if ($depth -gt 16) { Fail "Too many nested links under $path" }
  $full = [System.IO.Path]::GetFullPath($path).TrimEnd('\')
  $parts = $full.Split('\')
  $current = $parts[0] + '\'
  for ($i = 1; $i -lt $parts.Length; $i++) {
    $current = Join-Path $current $parts[$i]
    $item = Get-Item -LiteralPath $current -Force -ErrorAction SilentlyContinue
    if ($item -and ($item.LinkType -eq 'Junction' -or $item.LinkType -eq 'SymbolicLink') -and $item.Target) {
      $target = (@($item.Target)[0]) -replace '^\\\\\?\\', '' -replace '^\\\?\?\\', ''
      if (-not [System.IO.Path]::IsPathRooted($target)) { $target = Join-Path (Split-Path $current) $target }
      $current = Resolve-RealPath $target ($depth + 1)
    }
  }
  return $current
}

$root = Resolve-RealPath (Join-Path $PSScriptRoot '..\..')
$tauriDir = Join-Path $root 'src-tauri'
if (-not (Test-Path (Join-Path $tauriDir 'tauri.conf.json'))) { Fail "Not a T3 Account Switcher checkout: $root" }
Set-Location $root
Write-Host "Project: $root"

foreach ($tool in 'node', 'npm', 'cargo', 'rustc') {
  if (-not (Get-Command $tool -ErrorAction SilentlyContinue)) { Fail "$tool is not on PATH (see docs/WINDOWS.md)" }
}
if (-not $AllowEmbeddedOAuthClient -and ($env:CODEX_SWITCHER_ANTIGRAVITY_CLIENT_ID -or $env:CODEX_SWITCHER_ANTIGRAVITY_CLIENT_SECRET)) {
  Fail 'CODEX_SWITCHER_ANTIGRAVITY_CLIENT_* is set and would be compiled into the exe. Unset it, or pass -AllowEmbeddedOAuthClient for a private build.'
}

$hostTriple = ((rustc -vV) | Where-Object { $_ -like 'host:*' }) -replace '^host:\s*', ''
$arch = switch -Wildcard ($hostTriple) { 'x86_64-*' { 'x64' } 'aarch64-*' { 'arm64' } 'i686-*' { 'x86' } default { Fail "Unsupported host $hostTriple" } }
Write-Host "Rust host: $hostTriple ($arch)"

if (-not $SkipNpmCi) { Step 'npm ci' { npm ci --no-audit --no-fund } }

Push-Location $tauriDir
$metaJson = cargo metadata --format-version 1 --filter-platform $hostTriple --locked
$metaExit = $LASTEXITCODE
Pop-Location
if ($metaExit -ne 0) { Fail 'cargo metadata failed' }
$meta = ($metaJson -join "`n") | ConvertFrom-Json
$targetDir = $meta.target_directory

$configArgs = @()
$gnu = $hostTriple -like '*-gnu'
if ($gnu) {
  $pkg = $meta.packages | Where-Object { $_.name -eq 'webview2-com-sys' } | Select-Object -First 1
  if (-not $pkg) { Fail 'webview2-com-sys is not in the dependency graph' }
  $dll = Join-Path (Split-Path $pkg.manifest_path) "$arch\WebView2Loader.dll"
  if (-not (Test-Path $dll)) { Fail "WebView2Loader.dll not found at $dll" }
  $stage = Join-Path $tauriDir 'windows-gnu'
  New-Item -ItemType Directory -Force $stage | Out-Null
  Copy-Item $dll (Join-Path $stage 'WebView2Loader.dll') -Force
  $configArgs = @('--config', 'src-tauri\tauri.windows-gnu.conf.json')
  Write-Host "GNU toolchain: the installer ships WebView2Loader.dll ($arch) from webview2-com-sys $($pkg.version)"
}

Step 'tauri build (exe + NSIS installer)' { npm run tauri -- build --bundles nsis @configArgs }

$exe = Join-Path $targetDir 'release\codex-switcher.exe'
$setup = Get-ChildItem (Join-Path $targetDir 'release\bundle\nsis') -Filter '*-setup.exe' -ErrorAction SilentlyContinue |
  Sort-Object LastWriteTime -Descending | Select-Object -First 1
if (-not (Test-Path $exe) -or -not $setup) { Fail 'Build finished without the exe or the installer' }
if ($gnu) {
  $nsi = Join-Path $targetDir "release\nsis\$arch\installer.nsi"
  if (-not (Select-String -LiteralPath $nsi -Pattern 'WebView2Loader\.dll' -Quiet)) { Fail "The installer does not include WebView2Loader.dll ($nsi)" }
}

if ($Test) {
  Push-Location $tauriDir
  if ($TestFilter) { Step "unit tests ($TestFilter)" { cargo test --release --lib $TestFilter } }
  else { Step 'unit tests' { cargo test --release --lib } }
  Pop-Location
}

Write-Host "== done ($(Get-Date -Format o))"
foreach ($f in @((Get-Item $exe), $setup)) {
  '{0}  {1:N0} bytes  sha256 {2}' -f $f.FullName, $f.Length, (Get-FileHash $f.FullName -Algorithm SHA256).Hash.ToLower()
}
