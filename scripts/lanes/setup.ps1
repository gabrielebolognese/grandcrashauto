# One-time setup of the 8-terminal lane system (idempotent: safe to run again, e.g. after a reboot).
#   powershell -ExecutionPolicy Bypass -File scripts\lanes\setup.ps1
# Creates C:\gca\T1..T8 worktrees (branch lane/Tn from main) + C:\gca\ref (the merge referee), installs node_modules in each, enables the git hooks,
# and creates the control folder (queues, state, logs, locks).
$ErrorActionPreference = 'Stop'
$main = 'C:\Users\there\OneDrive\Desktop\crashgame'
$root = 'C:\gca'
$ctrl = Join-Path $root 'control'
foreach ($d in @($ctrl, "$ctrl\queues", "$ctrl\state", "$ctrl\logs", "$ctrl\locks", "$ctrl\perf")) {
  New-Item -ItemType Directory -Force $d | Out-Null
}
git -C $main config core.hooksPath .githooks
foreach ($n in 1..8) {
  $lane = "T$n"
  $wt = Join-Path $root $lane
  if (-not (Test-Path $wt)) {
    $exists = git -C $main branch --list "lane/$lane"
    if ($exists) { git -C $main worktree add $wt "lane/$lane" } else { git -C $main worktree add -b "lane/$lane" $wt main }
  }
  if (-not (Test-Path (Join-Path $wt 'node_modules'))) {
    Write-Host "[$lane] npm ci..."
    Push-Location $wt
    $env:PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD = '1'
    npm ci --no-audit --no-fund --loglevel=error
    Pop-Location
  }
  $q = Join-Path $ctrl "queues\$lane.md"
  if (-not (Test-Path $q)) { Set-Content -Encoding utf8 $q "# $lane queue`n`n" }
}
# the merge referee's worktree (scripts\lanes\referee.mjs): detached, no branch, nobody else works in it
$ref = Join-Path $root 'ref'
if (-not (Test-Path $ref)) { git -C $main worktree add --detach $ref main }
if (-not (Test-Path (Join-Path $ref 'node_modules'))) {
  Write-Host '[referee] npm ci...'
  Push-Location $ref
  $env:PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD = '1'
  npm ci --no-audit --no-fund --loglevel=error
  Pop-Location
}
$inbox = Join-Path $ctrl 'inbox.md'
if (-not (Test-Path $inbox)) {
  Set-Content -Encoding utf8 $inbox @'
# Inbox: write feedback or new ideas here at any time, one line each.
# "- [T3] text" sends it straight to terminal T3; "- text" (no tag) is sorted by T1's runner.
# Lines become "- [→T3] text" once a terminal has taken them.

'@
}
Write-Host 'setup done.'
git -C $main worktree list
