/** 查询 Windows 进程名称和命令行 */
export const WINDOWS_PROCESS_QUERY = `$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false)
$items = @(Get-CimInstance Win32_Process -Property Name,CommandLine | Select-Object Name,CommandLine)
[Console]::WriteLine((ConvertTo-Json -Compress -InputObject $items))`;

/** 逐批枚举 Claude 和 Node，仅对相同进程号和启动时间复用 Node 启动参数 */
export const WINDOWS_CLEANUP_QUERY = `$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false)
$previous = @{}
while ([Console]::ReadLine() -eq 'query') {
  $current = @{}
  $lookup = $null
  $items = @(foreach ($p in Get-Process) {
    if ($p.ProcessName -in 'claude','Claude Code') {
      @{Name=$p.ProcessName}
    } elseif ($p.ProcessName -in 'node','nodejs') {
      $key = $null
      try { $key = "$($p.Id)-$($p.StartTime.ToUniversalTime().Ticks)" } catch { $key = $null }
      if ($key -and $previous.ContainsKey($key)) {
        $current[$key] = $previous[$key]
        $current[$key]
      } else {
        if ($null -eq $lookup) {
          $lookup = @{}
          foreach ($node in Get-CimInstance Win32_Process -Filter "Name='node.exe' OR Name='nodejs.exe' OR Name='node' OR Name='nodejs'" -Property ProcessId,Name,CommandLine) {
            $lookup[$node.ProcessId.ToString()] = @{Name=$node.Name;CommandLine=$node.CommandLine}
          }
        }
        $entry = $lookup[$p.Id.ToString()]
        if (!$entry -and !$p.HasExited) { throw "process-state-unconfirmed" }
        if ($entry) {
          if ($key -and $entry.CommandLine) { $current[$key] = $entry }
          $entry
        }
      }
    }
  })
  $previous = $current
  [Console]::WriteLine((ConvertTo-Json -Compress -InputObject $items))
}`;
