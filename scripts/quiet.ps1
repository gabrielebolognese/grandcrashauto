# exit 0 = quiet (no heavy job, CPU avg < 78 % over ~12 s), exit 1 = still busy at the deadline
# usage: powershell -NoProfile -ExecutionPolicy Bypass -File scripts/quiet.ps1 && node scripts/smoke.mjs --tag <tag> --mobile --seconds 3 > .smoke/<tag>.log 2>&1
$end=(Get-Date).AddMinutes(95)
while((Get-Date) -lt $end){
  $busy=@(Get-CimInstance Win32_Process -Filter "Name='node.exe'" | ? { $_.CommandLine -match 'film\.mjs|lookCompare|smoke\.mjs|health\.mjs' })
  if($busy.Count -eq 0){
    $a=(1..6 | % { (Get-CimInstance Win32_Processor | Measure-Object LoadPercentage -Average).Average; Start-Sleep 1 } | Measure-Object -Average).Average
    if($a -lt 78){ "QUIET cpu avg $a at $(Get-Date -Format HH:mm:ss)"; exit 0 }
  }
  Start-Sleep 5
}
"STILL BUSY pids $(($busy | % { $_.ProcessId }) -join ',') last cpu $a"; exit 1
