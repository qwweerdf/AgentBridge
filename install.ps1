# One-line installer for the `bridge` CLI on Windows (PowerShell 5+).
#
#   irm https://raw.githubusercontent.com/qwweerdf/AgentBridge/main/install.ps1 | iex
#
# What it does:
#   1. finds Node.js >= 22.15; if missing (or too old), downloads the official
#      Node.js 22 zip into %LOCALAPPDATA%\bridge\runtime\ - no admin rights needed
#   2. downloads the bundled single-file CLI (bridge.mjs) to %LOCALAPPDATA%\bridge\
#   3. creates bridge.cmd in %LOCALAPPDATA%\bridge\bin\
#   4. adds that bin dir to your user PATH if it is not already there
#
# Overrides: $env:BRIDGE_INSTALL_DIR, $env:BRIDGE_BIN_DIR, $env:BRIDGE_URL, $env:BRIDGE_NODE_VERSION

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"

$InstallDir = if ($env:BRIDGE_INSTALL_DIR) { $env:BRIDGE_INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA "bridge" }
$BinDir = if ($env:BRIDGE_BIN_DIR) { $env:BRIDGE_BIN_DIR } else { Join-Path $InstallDir "bin" }
$BridgeUrl = if ($env:BRIDGE_URL) { $env:BRIDGE_URL } else { "https://raw.githubusercontent.com/qwweerdf/AgentBridge/main/dist/bridge.mjs" }
$NodeVersion = if ($env:BRIDGE_NODE_VERSION) { $env:BRIDGE_NODE_VERSION } else { "v22.22.0" }

function Test-NodeOk([string]$exe) {
  if (-not $exe -or -not (Test-Path $exe)) { return $false }
  try {
    & $exe -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>22||(a===22&&b>=15)?0:1)" 2>$null
    return ($LASTEXITCODE -eq 0)
  } catch { return $false }
}

New-Item -ItemType Directory -Force -Path $InstallDir, $BinDir | Out-Null

# --- 1. Node.js ---
$systemNode = Get-Command node -ErrorAction SilentlyContinue
if ($systemNode -and (Test-NodeOk $systemNode.Source)) {
  $NodeExe = $systemNode.Source
} else {
  $arch = if ($env:PROCESSOR_ARCHITECTURE -eq "ARM64") { "arm64" } else { "x64" }
  $nodeDir = Join-Path $InstallDir "runtime\node-$NodeVersion-win-$arch"
  $NodeExe = Join-Path $nodeDir "node.exe"
  if (-not (Test-NodeOk $NodeExe)) {
    Write-Host "Node.js >= 22.15 not found - downloading Node.js $NodeVersion (win-$arch)..."
    $runtimeDir = Join-Path $InstallDir "runtime"
    New-Item -ItemType Directory -Force -Path $runtimeDir | Out-Null
    $zip = Join-Path $runtimeDir "node-$NodeVersion-win-$arch.zip"
    Invoke-WebRequest -Uri "https://nodejs.org/dist/$NodeVersion/node-$NodeVersion-win-$arch.zip" -OutFile $zip -UseBasicParsing
    Expand-Archive -Path $zip -DestinationPath $runtimeDir -Force
    Remove-Item -Force $zip
    if (-not (Test-NodeOk $NodeExe)) { throw "downloaded Node.js at $NodeExe failed the version check" }
  }
}

# --- 2. bridge.mjs ---
$BridgeMjs = Join-Path $InstallDir "bridge.mjs"
$localMjs = if ($PSScriptRoot) { Join-Path $PSScriptRoot "dist\bridge.mjs" } else { $null }
if ($localMjs -and (Test-Path $localMjs)) {
  Copy-Item -Force $localMjs $BridgeMjs
} else {
  Invoke-WebRequest -Uri $BridgeUrl -OutFile $BridgeMjs -UseBasicParsing
}

# --- 3. launcher ---
$launcher = Join-Path $BinDir "bridge.cmd"
Set-Content -Path $launcher -Encoding ASCII -Value @(
  "@echo off",
  "`"$NodeExe`" `"$BridgeMjs`" %*"
)

# --- 4. PATH (user scope) ---
$userPath = [Environment]::GetEnvironmentVariable("Path", "User")
if (-not $userPath) { $userPath = "" }
$parts = $userPath.Split(";") | Where-Object { $_ -ne "" }
if ($parts -notcontains $BinDir) {
  $newPath = (@($parts) + $BinDir) -join ";"
  [Environment]::SetEnvironmentVariable("Path", $newPath, "User")
  Write-Host "Added $BinDir to your user PATH - open a NEW terminal to use it."
}
if (($env:Path.Split(";")) -notcontains $BinDir) { $env:Path = "$BinDir;$env:Path" }

Write-Host "bridge installed: $launcher (node: $NodeExe)"
Write-Host "Try: bridge --help"
