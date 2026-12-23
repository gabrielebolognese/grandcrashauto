# Open everything in one Windows Terminal window: a status tab, the live preview of main on :5999, and the lane runners.
#   powershell -ExecutionPolicy Bypass -File scripts\lanes\start.ps1 [-Lanes T1,T2] [-NoPreview]
param([string[]]$Lanes = @('T1', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7', 'T8'), [switch]$NoPreview)
$main = 'C:\Users\there\OneDrive\Desktop\crashgame'
# First launch sets the feature freeze to launch + 60 h (after it: polish and fixes only). Edit control\config.json to change it.
$cfgPath = 'C:\gca\control\config.json'
$cfg = Get-Content $cfgPath -Raw | ConvertFrom-Json
if (-not $cfg.freezeAt) {
  $cfg.freezeAt = (Get-Date).ToUniversalTime().AddHours(60).ToString('yyyy-MM-ddTHH:mm:ssZ')
  [IO.File]::WriteAllText($cfgPath, ($cfg | ConvertTo-Json))  # UTF-8 without BOM (node reads it)
  Write-Host "feature freeze set to $($cfg.freezeAt)"
}
$runner = Join-Path $main 'scripts\lanes\run-lane.mjs'
$status = Join-Path $main 'scripts\lanes\status.mjs'
# ONE argument string with explicit double quotes: Windows PowerShell 5.1's Start-Process joins an -ArgumentList ARRAY
# with spaces and no quoting (a title with a space splits into two args). wt.exe splits subcommands on EVERY ';', even
# inside quotes: a ';' meant for a tab's own command line must be written '\;' (wt turns it back into ';').
$wt = "-w gca new-tab --title status -d `"$main`" node `"$status`" --watch"
if (-not $NoPreview) {
  # main only changes when a lane lands, so a dev server with debounced full reloads is the live view (port 5999).
  $preview = '$env:LIVE_PREVIEW=1\; npx vite --host --port 5999 --strictPort'  # single quotes: no $ expansion here
  $wt += " ; new-tab --title `"preview 5999`" -d `"$main`" powershell -NoExit -Command `"$preview`""
}
# the merge referee (Z11): its own worktree C:\gca\ref; idles while config.json "referee": { "on": false }
if (Test-Path 'C:\gca\ref\node_modules') {
  $wt += " ; new-tab --title referee -d `"$main`" node `"$(Join-Path $main 'scripts\lanes\referee.mjs')`""
}
foreach ($l in $Lanes) {
  $wt += " ; new-tab --title `"$l`" -d `"C:\gca\$l`" node `"$runner`" $l"
}
Write-Host "wt.exe $wt"
Start-Process wt.exe -ArgumentList $wt
