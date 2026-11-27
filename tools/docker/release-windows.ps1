#requires -Version 5.1
<#
.SYNOPSIS
  Builds Big-AGI and packages the runtime artifacts needed to update a Docker container built from this repo's Dockerfile.

.DESCRIPTION
  Runs `npm run build`, stages only what the Dockerfile's runner stage uses from .next
  (BUILD_ID, top-level *.json, static/, server/) plus public/, and zips them with paths relative
  to the container root (/app). No .next/cache, node_modules or source: `next start` runs the
  compiled output, so copying src/ would not change anything.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File tools\docker\release-windows.ps1

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File tools\docker\release-windows.ps1 -SkipBuild -SkipPublic -OutputDir D:\tmp
#>
[CmdletBinding()]
param(
  # Repository root (default: two levels above this script)
  [string]$RepoRoot = '',
  # Where the staging dir and the zip are written
  [string]$OutputDir = (Join-Path $env:TEMP 'big-agi-release'),
  # Use the existing .next instead of building
  [switch]$SkipBuild,
  # Leave public/ out of the package
  [switch]$SkipPublic,
  # Keep the staging directory for inspection
  [switch]$KeepStaging
)

$ErrorActionPreference = 'Stop'

# $PSScriptRoot is not available in param() defaults, resolve the default here
if (-not $RepoRoot) { $RepoRoot = Join-Path $PSScriptRoot '..\..' }
$RepoRoot = (Resolve-Path $RepoRoot).Path
$nextDir = Join-Path $RepoRoot '.next'


function New-ReleaseZip([string]$StageDir, [string]$ZipPath, [string[]]$Items) {
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $archive = [System.IO.Compression.ZipFile]::Open($ZipPath, [System.IO.Compression.ZipArchiveMode]::Create)
  try {
    $base = (Resolve-Path $StageDir).Path.TrimEnd('\')
    foreach ($item in $Items) {
      $itemPath = Join-Path $StageDir $item
      if (Test-Path $itemPath -PathType Container) {
        Get-ChildItem -Path $itemPath -Recurse -File -Force | ForEach-Object {
          $entry = $_.FullName.Substring($base.Length + 1).Replace('\', '/')
          [void][System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($archive, $_.FullName, $entry, [System.IO.Compression.CompressionLevel]::Optimal)
        }
      } else {
        [void][System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($archive, $itemPath, $item.Replace('\', '/'), [System.IO.Compression.CompressionLevel]::Optimal)
      }
    }
  } finally {
    $archive.Dispose()
  }
}


# -- 1. build ---------------------------------------------------------------------------------------

if (-not $SkipBuild) {
  if (-not (Get-Command npm.cmd -ErrorAction SilentlyContinue)) {
    throw 'npm.cmd not found on PATH'
  }
  Write-Host '==> npm run build'
  Push-Location $RepoRoot
  try {
    & npm.cmd run build
    if ($LASTEXITCODE -ne 0) { throw "npm run build failed with exit code $LASTEXITCODE" }
  } finally {
    Pop-Location
  }
}


# -- 2. validate the build --------------------------------------------------------------------------

foreach ($rel in 'BUILD_ID', 'required-server-files.json', 'server', 'static') {
  if (-not (Test-Path (Join-Path $nextDir $rel))) {
    throw ('Missing .next/' + $rel + ' - run npm run build first (or drop -SkipBuild).')
  }
}

$buildId = (Get-Content (Join-Path $nextDir 'BUILD_ID') -Raw).Trim()
$gitSha = ''
try { $gitSha = (& git -C $RepoRoot rev-parse --short HEAD 2>$null | Out-String).Trim() } catch { }
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$stage = Join-Path $OutputDir "stage-$stamp"


# -- 3. stage the container layout (/app/...) -------------------------------------------------------

Write-Host "==> staging build $buildId"
New-Item -ItemType Directory -Force -Path `
  (Join-Path $stage '.next'), `
  (Join-Path $stage '.next\static'), `
  (Join-Path $stage '.next\server') | Out-Null

Copy-Item (Join-Path $nextDir 'BUILD_ID') -Destination (Join-Path $stage '.next') -Force
Get-ChildItem -Path $nextDir -Filter '*.json' -File | Copy-Item -Destination (Join-Path $stage '.next') -Force
Copy-Item (Join-Path $nextDir 'static\*') -Destination (Join-Path $stage '.next\static') -Recurse -Force
Copy-Item (Join-Path $nextDir 'server\*') -Destination (Join-Path $stage '.next\server') -Recurse -Force

if (-not $SkipPublic) {
  $publicDir = Join-Path $RepoRoot 'public'
  if (Test-Path $publicDir) {
    New-Item -ItemType Directory -Force -Path (Join-Path $stage 'public') | Out-Null
    Copy-Item (Join-Path $publicDir '*') -Destination (Join-Path $stage 'public') -Recurse -Force
  }
}

$releaseInfo = @(
  "build id:  $buildId"
  "git:       $gitSha"
  "packaged:  $(Get-Date -Format o)"
  "source:    $RepoRoot"
) -join [Environment]::NewLine
# no BOM: the zip is opened on Linux, and the deploy script prints this file
[System.IO.File]::WriteAllText((Join-Path $stage 'RELEASE.txt'), $releaseInfo, (New-Object System.Text.UTF8Encoding($false)))


# -- 4. zip -----------------------------------------------------------------------------------------

New-Item -ItemType Directory -Force -Path $OutputDir | Out-Null
$zip = Join-Path $OutputDir "big-agi-update-${buildId}-$stamp.zip"
if (Test-Path $zip) { Remove-Item $zip -Force }

$items = @()
foreach ($name in '.next', 'public', 'RELEASE.txt') {
  if (Test-Path (Join-Path $stage $name)) { $items += $name }
}

Write-Host '==> compressing (this can take a minute)'
# NOTE: do not use Compress-Archive: Windows PowerShell 5.1 stores backslash separators in the
# entries, which Linux unzip/python treat as literal characters. Prefer Windows' bsdtar; the
# ZipArchive fallback below writes forward-slash entry names itself.
$bsdtar = Join-Path $env:SystemRoot 'System32\tar.exe'
if (Test-Path $bsdtar) {
  & $bsdtar -a -c -f $zip -C $stage @items
  if ($LASTEXITCODE -ne 0) { throw "tar failed with exit code $LASTEXITCODE" }
} else {
  New-ReleaseZip -StageDir $stage -ZipPath $zip -Items $items
}

if (-not $KeepStaging) { Remove-Item $stage -Recurse -Force }

$sizeMb = [math]::Round((Get-Item $zip).Length / 1MB, 1)
Write-Host ''
Write-Host "release: $zip ($sizeMb MB, build $buildId)"
Write-Host ('next:    scp "' + $zip + '" user@server:/tmp/')