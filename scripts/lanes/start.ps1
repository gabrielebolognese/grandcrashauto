# Open the 8 lane runners as tabs in one Windows Terminal window, plus a status tab.
#   powershell -ExecutionPolicy Bypass -File scripts\lanes\start.ps1 [-Lanes T1,T2]
param([string[]]$Lanes = @('T1', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7', 'T8'))
$main = 'C:\Users\there\OneDrive\Desktop\crashgame'
$runner = Join-Path $main 'scripts\lanes\run-lane.mjs'
$status = Join-Path $main 'scripts\lanes\status.mjs'
$cmd = @('-w', 'gca', 'new-tab', '--title', 'status', 'node', $status, '--watch')
foreach ($l in $Lanes) {
  $cmd += @(';', 'new-tab', '--title', $l, '-d', "C:\gca\$l", 'node', $runner, $l)
}
Start-Process wt.exe -ArgumentList $cmd
