[CmdletBinding()]
param(
  [string]$Dir = '',
  [string]$BinDir = '',
  [string]$Branch = '',
  [string]$Repo = '',
  [string]$Import = '',
  [switch]$Service,
  [switch]$NoService,
  [switch]$Help
)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false

$DefaultRepo = 'https://github.com/postEntropy/milo.git'
$DefaultBranch = 'main'
$MinNodeMajor = 22
$MinNodeMinor = 13

function Show-Usage {
  @'
Milo installer for Windows (clones or updates from GitHub and builds CLI + Web UI)

Usage:
  irm https://raw.githubusercontent.com/postEntropy/milo/main/install.ps1 | iex
  & ([scriptblock]::Create((irm https://raw.githubusercontent.com/postEntropy/milo/main/install.ps1))) [options]

Options:
  -Dir <path>       Install directory (default: %LOCALAPPDATA%\milo)
  -BinDir <path>    Executable directory (default: %USERPROFILE%\.local\bin)
  -Branch <ref>     Git branch to install/update (default: main)
  -Repo <url>       Git repository URL (default: https://github.com/postEntropy/milo.git)
  -Import <path>    Restore an exported backup archive (.tar.gz) instead of running fresh setup
  -Service          Install and start milo serve as a background service without prompting
  -NoService        Skip the background service prompt
  -Help             Show this help

Environment variables:
  MILO_INSTALL_DIR, MILO_BIN_DIR, MILO_BRANCH, MILO_REPO_URL, MILO_IMPORT_ARCHIVE, MILO_SERVICE
'@
}

if ($Help) {
  Show-Usage
  return
}

if ($Service -and $NoService) {
  throw 'Use either -Service or -NoService, not both.'
}

$RepoUrl = if ($Repo) { $Repo } elseif ($env:MILO_REPO_URL) { $env:MILO_REPO_URL } else { $DefaultRepo }
$TargetBranch = if ($Branch) { $Branch } elseif ($env:MILO_BRANCH) { $env:MILO_BRANCH } else { $DefaultBranch }
$ImportArchive = if ($Import) { $Import } elseif ($env:MILO_IMPORT_ARCHIVE) { $env:MILO_IMPORT_ARCHIVE } else { '' }

$DefaultInstallDir = if ($env:LOCALAPPDATA) {
  Join-Path $env:LOCALAPPDATA 'milo'
} else {
  Join-Path $HOME '.local\share\milo'
}
$InstallDir = if ($Dir) { $Dir } elseif ($env:MILO_INSTALL_DIR) { $env:MILO_INSTALL_DIR } else { $DefaultInstallDir }
$TargetBinDir = if ($BinDir) { $BinDir } elseif ($env:MILO_BIN_DIR) { $env:MILO_BIN_DIR } else { Join-Path $HOME '.local\bin' }

$InstallService = ''
if ($Service) {
  $InstallService = '1'
} elseif ($NoService) {
  $InstallService = '0'
} elseif ($env:MILO_SERVICE) {
  $InstallService = $env:MILO_SERVICE
}

function Require-Command {
  param(
    [string]$Name,
    [string]$Hint = ''
  )
  $cmd = Get-Command $Name -ErrorAction SilentlyContinue
  if (-not $cmd) {
    $msg = "Error: '$Name' is required but was not found on PATH."
    if ($Hint) { $msg = "$msg $Hint" }
    throw $msg
  }
  return $cmd
}

function Invoke-Checked {
  param(
    [string]$Exe,
    [string[]]$CmdArgs
  )
  & $Exe @CmdArgs
  if ($LASTEXITCODE -ne 0) {
    throw "Command failed ($LASTEXITCODE): $Exe $($CmdArgs -join ' ')"
  }
}

function Test-NodeVersionOk {
  $nodeCmd = Get-Command 'node' -ErrorAction SilentlyContinue
  if (-not $nodeCmd) { return $false }
  try {
    $raw = (& node -p "process.versions.node" 2>$null | Out-String).Trim()
    if ($LASTEXITCODE -ne 0 -or -not $raw) { return $false }
    $parts = $raw.Split('.')
    $major = [int]$parts[0]
    $minor = [int]$parts[1]
    return ($major -gt $MinNodeMajor) -or ($major -eq $MinNodeMajor -and $minor -ge $MinNodeMinor)
  } catch {
    return $false
  }
}

function Check-NodeVersion {
  $raw = (& node -p "process.versions.node" | Out-String).Trim()
  if ($LASTEXITCODE -ne 0 -or -not $raw) {
    throw 'Error: failed to determine Node.js version.'
  }
  $parts = $raw.Split('.')
  $major = [int]$parts[0]
  $minor = [int]$parts[1]
  if ($major -lt $MinNodeMajor -or ($major -eq $MinNodeMajor -and $minor -lt $MinNodeMinor)) {
    throw "Error: Node.js >= $MinNodeMajor.$MinNodeMinor.0 is required (found $raw).`nMilo requires node:sqlite, which is built into Node.js 22.13+ and 24+."
  }
}

function Resolve-NpmExe {
  $npmCmd = Get-Command 'npm.cmd' -ErrorAction SilentlyContinue
  if ($npmCmd) { return $npmCmd.Source }
  $npm = Require-Command 'npm' 'Install Node.js >= 22.13 (which includes npm): winget install OpenJS.NodeJS.LTS'
  return $npm.Source
}

function Refresh-SessionPath {
  $machinePath = [Environment]::GetEnvironmentVariable('Path', 'Machine')
  $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
  $entries = @()
  $seen = @{}
  foreach ($source in @($machinePath, $userPath, $env:Path)) {
    if (-not $source) { continue }
    foreach ($entry in ($source -split ';' | Where-Object { $_ -and $_.Trim() })) {
      $trimmed = $entry.Trim()
      $key = $trimmed.ToLowerInvariant()
      if (-not $seen.ContainsKey($key)) {
        $seen[$key] = $true
        $entries += $trimmed
      }
    }
  }
  $env:Path = $entries -join ';'

  $fallbackDirs = @(
    (Join-Path $env:ProgramFiles 'Git\cmd'),
    (Join-Path ${env:ProgramFiles(x86)} 'Git\cmd'),
    (Join-Path $env:LOCALAPPDATA 'Programs\Git\cmd'),
    (Join-Path $env:ProgramFiles 'nodejs'),
    (Join-Path $env:LOCALAPPDATA 'Programs\nodejs')
  )
  foreach ($dir in $fallbackDirs) {
    if ($dir -and (Test-Path $dir)) {
      $key = $dir.TrimEnd('\').ToLowerInvariant()
      if (-not $seen.ContainsKey($key)) {
        $seen[$key] = $true
        $env:Path = "$dir;$env:Path"
      }
    }
  }
}

function Install-WithPackageManager {
  param(
    [string]$Name,
    [string]$WingetId,
    [string]$ChocoPkg,
    [string]$ScoopPkg,
    [switch]$UpgradeIfPresent
  )
  $winget = Get-Command 'winget' -ErrorAction SilentlyContinue
  if ($winget) {
    if ($UpgradeIfPresent) {
      & $winget.Source upgrade --id $WingetId --exact --accept-package-agreements --accept-source-agreements --silent
      if ($LASTEXITCODE -eq 0) {
        Refresh-SessionPath
        return
      }
    }
    Invoke-Checked $winget.Source @('install', '--id', $WingetId, '--exact', '--accept-package-agreements', '--accept-source-agreements', '--silent')
    Refresh-SessionPath
    return
  }

  $scoop = Get-Command 'scoop' -ErrorAction SilentlyContinue
  if ($scoop) {
    if ($UpgradeIfPresent) {
      & $scoop.Source update $ScoopPkg
      if ($LASTEXITCODE -eq 0) {
        Refresh-SessionPath
        return
      }
    }
    Invoke-Checked $scoop.Source @('install', $ScoopPkg)
    Refresh-SessionPath
    return
  }

  $choco = Get-Command 'choco' -ErrorAction SilentlyContinue
  if ($choco) {
    $verb = if ($UpgradeIfPresent) { 'upgrade' } else { 'install' }
    Invoke-Checked $choco.Source @($verb, $ChocoPkg, '-y')
    Refresh-SessionPath
    return
  }

  throw "Error: '$Name' is missing and no supported package manager (winget, scoop, choco) was found. Install $Name manually and re-run."
}

function Write-Utf8NoBom {
  param(
    [string]$Path,
    [string]$Content
  )
  $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllText($Path, $Content, $utf8NoBom)
}

function Write-Wrappers {
  param(
    [string]$Name,
    [string]$TargetJs,
    [string]$NodeExe,
    [string]$DestDir
  )
  $cmdPath = Join-Path $DestDir "$Name.cmd"
  $cmdLines = @(
    '@echo off',
    "if exist `"$NodeExe`" (",
    "  `"$NodeExe`" `"$TargetJs`" %*",
    ') else (',
    "  node `"$TargetJs`" %*",
    ')'
  ) -join "`r`n"
  Write-Utf8NoBom -Path $cmdPath -Content ($cmdLines + "`r`n")

  # Also emit an extensionless POSIX sh wrapper so Git Bash / MSYS users can run `milo`.
  $shPath = Join-Path $DestDir $Name
  $posixNode = $NodeExe -replace '\\', '/'
  $posixTarget = $TargetJs -replace '\\', '/'
  $shLines = @(
    '#!/usr/bin/env sh',
    'set -eu',
    "if [ -x `"$posixNode`" ]; then",
    "  exec `"$posixNode`" `"$posixTarget`" `"`$@`"",
    'fi',
    "exec node `"$posixTarget`" `"`$@`""
  ) -join "`n"
  Write-Utf8NoBom -Path $shPath -Content ($shLines + "`n")
}

function Add-ToUserPath {
  param([string]$Dir)
  $normalized = [System.IO.Path]::GetFullPath($Dir).TrimEnd('\')
  $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
  $entries = @()
  if ($userPath) {
    $entries = @($userPath -split ';' | Where-Object { $_ -and $_.Trim() })
  }
  $inUser = $false
  foreach ($entry in $entries) {
    if ($entry.Trim().TrimEnd('\') -ieq $normalized) {
      $inUser = $true
      break
    }
  }
  if (-not $inUser) {
    $newUserPath = if ($entries.Count -gt 0) { ($entries + $normalized) -join ';' } else { $normalized }
    [Environment]::SetEnvironmentVariable('Path', $newUserPath, 'User')
  }

  $sessionEntries = @()
  if ($env:Path) {
    $sessionEntries = @($env:Path -split ';' | Where-Object { $_ -and $_.Trim() })
  }
  $inSession = $false
  foreach ($entry in $sessionEntries) {
    if ($entry.Trim().TrimEnd('\') -ieq $normalized) {
      $inSession = $true
      break
    }
  }
  if (-not $inSession) {
    $env:Path = if ($env:Path) { "$normalized;$env:Path" } else { $normalized }
  }
  return (-not $inUser)
}

function Test-IsAdmin {
  try {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-Object Security.Principal.WindowsPrincipal($identity)
    return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  } catch {
    return $false
  }
}

if (-not (Get-Command 'git' -ErrorAction SilentlyContinue)) {
  Write-Host '[0/5] Installing missing prerequisite: Git...'
  Install-WithPackageManager -Name 'Git' -WingetId 'Git.Git' -ChocoPkg 'git' -ScoopPkg 'git'
}
$null = Require-Command 'git' 'Install Git for Windows: winget install Git.Git'

$hasNode = [bool](Get-Command 'node' -ErrorAction SilentlyContinue)
$nodeOk = $hasNode -and (Test-NodeVersionOk)
$hasNpm = [bool](Get-Command 'npm.cmd' -ErrorAction SilentlyContinue) -or [bool](Get-Command 'npm' -ErrorAction SilentlyContinue)
if (-not $nodeOk -or -not $hasNpm) {
  if ($hasNode -and -not $nodeOk) {
    Write-Host "[0/5] Upgrading Node.js to >= $MinNodeMajor.$MinNodeMinor..."
  } else {
    Write-Host "[0/5] Installing missing prerequisite: Node.js LTS (>= $MinNodeMajor.$MinNodeMinor)..."
  }
  Install-WithPackageManager -Name 'Node.js LTS' -WingetId 'OpenJS.NodeJS.LTS' -ChocoPkg 'nodejs-lts' -ScoopPkg 'nodejs-lts' -UpgradeIfPresent:$hasNode
  if (-not (Test-NodeVersionOk)) {
    $stdNodeDir = Join-Path $env:ProgramFiles 'nodejs'
    if (Test-Path (Join-Path $stdNodeDir 'node.exe')) {
      $env:Path = "$stdNodeDir;$env:Path"
    }
  }
}
$nodeCmd = Require-Command 'node' 'Install Node.js >= 22.13: winget install OpenJS.NodeJS.LTS'
$NpmExe = Resolve-NpmExe
Check-NodeVersion

$NodeExe = $nodeCmd.Source
$InstallParent = Split-Path -Parent $InstallDir
if ($InstallParent -and -not (Test-Path $InstallParent)) {
  New-Item -ItemType Directory -Force -Path $InstallParent | Out-Null
}
if (-not (Test-Path $TargetBinDir)) {
  New-Item -ItemType Directory -Force -Path $TargetBinDir | Out-Null
}

$GitDir = Join-Path $InstallDir '.git'
if (Test-Path $GitDir) {
  Write-Host "[1/5] Updating Milo in $InstallDir (branch: $TargetBranch)..."
  $dirty = (& git -C $InstallDir status --porcelain | Out-String).Trim()
  if ($LASTEXITCODE -ne 0) {
    throw "Failed to inspect git status in $InstallDir."
  }
  if ($dirty) {
    throw "Error: $InstallDir has uncommitted local changes. Commit or stash them first."
  }
  Invoke-Checked 'git' @('-C', $InstallDir, 'fetch', 'origin', $TargetBranch, '--tags')
  & git -C $InstallDir show-ref --verify --quiet "refs/heads/$TargetBranch"
  if ($LASTEXITCODE -eq 0) {
    Invoke-Checked 'git' @('-C', $InstallDir, 'checkout', $TargetBranch)
  } else {
    Invoke-Checked 'git' @('-C', $InstallDir, 'checkout', '-B', $TargetBranch, "origin/$TargetBranch")
  }
  Invoke-Checked 'git' @('-C', $InstallDir, 'pull', '--ff-only', 'origin', $TargetBranch)
} elseif ((Test-Path $InstallDir) -and ((Get-ChildItem -Force -Path $InstallDir | Measure-Object).Count -gt 0)) {
  throw "Error: $InstallDir exists and is not a git repository."
} else {
  Write-Host "[1/5] Cloning Milo ($TargetBranch) into $InstallDir..."
  Invoke-Checked 'git' @('clone', '--branch', $TargetBranch, $RepoUrl, $InstallDir)
}

$prevNodeEnv = $env:NODE_ENV
$hadNodeEnv = Test-Path Env:NODE_ENV
try {
  # Keep devDependencies even if NODE_ENV=production is set in the shell.
  $env:NODE_ENV = 'development'

  Write-Host '[2/5] Installing CLI dependencies...'
  if (Test-Path (Join-Path $InstallDir 'package-lock.json')) {
    Invoke-Checked $NpmExe @('--prefix', $InstallDir, 'ci', '--include=dev', '--no-audit', '--no-fund', '--loglevel=info')
  } else {
    Invoke-Checked $NpmExe @('--prefix', $InstallDir, 'install', '--include=dev', '--no-audit', '--no-fund', '--loglevel=info')
  }

  Write-Host '[3/5] Building CLI...'
  Invoke-Checked $NpmExe @('--prefix', $InstallDir, 'run', 'build')

  $WebDir = Join-Path $InstallDir 'web'
  Write-Host '[4/5] Installing Web UI dependencies...'
  if (Test-Path (Join-Path $WebDir 'package-lock.json')) {
    Invoke-Checked $NpmExe @('--prefix', $WebDir, 'ci', '--include=dev', '--no-audit', '--no-fund', '--loglevel=info')
  } else {
    Invoke-Checked $NpmExe @('--prefix', $WebDir, 'install', '--include=dev', '--no-audit', '--no-fund', '--loglevel=info')
  }

  Write-Host '[5/5] Building Web UI...'
  Invoke-Checked $NpmExe @('--prefix', $WebDir, 'run', 'build')
} finally {
  if ($hadNodeEnv) {
    $env:NODE_ENV = $prevNodeEnv
  } else {
    Remove-Item Env:NODE_ENV -ErrorAction SilentlyContinue
  }
}

Write-Wrappers -Name 'milo' -TargetJs (Join-Path $InstallDir 'dist\bin\cli.js') -NodeExe $NodeExe -DestDir $TargetBinDir
Write-Wrappers -Name 'milo-web' -TargetJs (Join-Path $InstallDir 'dist\bin\web.js') -NodeExe $NodeExe -DestDir $TargetBinDir

$MiloCmd = Join-Path $TargetBinDir 'milo.cmd'
$MiloWebCmd = Join-Path $TargetBinDir 'milo-web.cmd'

try {
  & $MiloCmd completions install *> $null
} catch {
  # Best-effort completion install.
}

$prevOutEnc = [Console]::OutputEncoding
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
try {
  $VersionStr = (& $MiloCmd --version | Out-String).Trim()
  if ($LASTEXITCODE -ne 0) {
    throw 'Error: failed to verify installed milo binary.'
  }
} finally {
  [Console]::OutputEncoding = $prevOutEnc
}

$AddedToPath = Add-ToUserPath -Dir $TargetBinDir

Write-Host ''
Write-Host "Installed Milo $VersionStr"
Write-Host "  Source:  $InstallDir"
Write-Host "  Command: $MiloCmd"
Write-Host "  Web UI:  $MiloWebCmd"
if ($AddedToPath) {
  Write-Host "  PATH:    Added $TargetBinDir to your user PATH (open a new terminal if another window cannot find 'milo')"
}

$IsInteractive = [Environment]::UserInteractive -and (-not [Console]::IsInputRedirected)
$MiloHome = if ($env:MILO_HOME -and $env:MILO_HOME.Trim()) { $env:MILO_HOME.Trim() } else { Join-Path $HOME '.milo' }
$ConfigFile = Join-Path $MiloHome 'config.yml'

if ($ImportArchive) {
  Write-Host ''
  Write-Host "Importing Milo installation from $ImportArchive..."
  if ($IsInteractive) {
    Invoke-Checked $MiloCmd @('import', $ImportArchive)
  } else {
    Invoke-Checked $MiloCmd @('import', $ImportArchive, '--yes')
  }
} elseif ($IsInteractive -and (-not (Test-Path $ConfigFile))) {
  Write-Host ''
  Write-Host "No Milo config found at $ConfigFile."
  Write-Host 'How would you like to set up Milo?'
  Write-Host "  [1] Fresh install (run 'milo setup') [default]"
  Write-Host "  [2] Import an existing installation ('milo import')"
  Write-Host '  [3] Skip for now'
  while ($true) {
    $setupReply = (Read-Host 'Choice [1]').Trim()
    if (-not $setupReply -or $setupReply -match '^(1|f|fresh)$') {
      & $MiloCmd setup
      break
    } elseif ($setupReply -match '^(2|i|import)$') {
      $importedOk = $false
      while ($true) {
        Write-Host ''
        $archiveReply = (Read-Host 'Path to backup archive (.tar.gz, or Enter to go back)').Trim()
        if (($archiveReply.StartsWith('"') -and $archiveReply.EndsWith('"') -and $archiveReply.Length -ge 2) -or
            ($archiveReply.StartsWith("'") -and $archiveReply.EndsWith("'") -and $archiveReply.Length -ge 2)) {
          $archiveReply = $archiveReply.Substring(1, $archiveReply.Length - 2)
        }
        if (-not $archiveReply) {
          break
        }
        if ($archiveReply -eq '~') {
          $archiveReply = $HOME
        } elseif ($archiveReply.StartsWith('~/') -or $archiveReply.StartsWith('~\')) {
          $archiveReply = Join-Path $HOME $archiveReply.Substring(2)
        }
        & $MiloCmd import $archiveReply
        if ($LASTEXITCODE -eq 0) {
          $importedOk = $true
          break
        }
        Write-Host "Could not import '$archiveReply'. Check the path and try again, or press Enter to go back."
      }
      if ($importedOk) { break }
    } elseif ($setupReply -match '^(3|n|no|s|skip)$') {
      break
    } else {
      Write-Host 'Please enter 1, 2, or 3.'
    }
  }
}

if (-not $InstallService) {
  if ($IsInteractive) {
    Write-Host ''
    $serviceReply = Read-Host "Install and start 'milo serve' as a background service? [y/N]"
    if ($serviceReply -match '^(y|yes)$') {
      $InstallService = '1'
    } else {
      $InstallService = '0'
    }
  } else {
    $InstallService = '0'
  }
}

if ($InstallService -eq '1' -or $InstallService -ieq 'true') {
  Write-Host ''
  Write-Host 'Installing background service...'
  if (Test-IsAdmin) {
    Invoke-Checked $MiloCmd @('service', 'install', '--system')
  } else {
    Invoke-Checked $MiloCmd @('service', 'install')
  }
}

Write-Host ''
Write-Host 'Next steps:'
Write-Host '  milo setup                 # configure provider, API key, and gateways'
if ($InstallService -eq '1' -or $InstallService -ieq 'true') {
  Write-Host '  milo service status        # check the background service'
  Write-Host '  milo service logs -f       # follow service logs'
} else {
  Write-Host '  milo serve                 # run bot gateways and web UI'
  Write-Host '  milo service install       # or install milo serve as a background service'
}
Write-Host '  milo update                # pull new commits from GitHub and rebuild'
Write-Host '  milo export / milo import  # back up or migrate ~/.milo'
