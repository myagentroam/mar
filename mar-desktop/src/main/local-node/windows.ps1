# Only the Desktop host supplies the fixed operation and public instance metadata.
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$ProgressPreference = 'SilentlyContinue'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$sid = $identity.User.Value
# Never accept an installation path from IPC.
$common = [Environment]::GetFolderPath('CommonApplicationData')
$base = Join-Path $common "MyAgentRoam-$sid\Nodes"
if ($request.op -eq 'locations') {
  @{sid=$sid;base=$base} | ConvertTo-Json -Compress
  return
}
if ($sid -ne $request.sid -or $request.id -notmatch '^[a-f0-9-]{36}$' -or $request.runtime -notmatch '^node-v[0-9.]+-win-x64$') { throw 'Identity mismatch' }
$id = $request.id
$name = "MAR Desktop $sid $id"

$dir = Join-Path $base "instances\$id"
$config = Join-Path $dir 'mar-node.json'
$runtime = Join-Path $base $request.runtime
$node = Join-Path $runtime 'node.exe'
$prefix = Join-Path $dir 'installation'
$entry = Join-Path $prefix 'node_modules\@myagentroam\node\dist\main.js'
function StopNodeProcess($pattern) {
  foreach ($child in Get-CimInstance Win32_Process -Filter "Name='node.exe'") {
    if ($child.ExecutablePath -ne $node -or $child.CommandLine -notmatch $pattern) { continue }
    $process = Get-Process -Id $child.ProcessId -ErrorAction SilentlyContinue
    if (!$process -or $process.StartTime -gt $child.CreationDate.AddMilliseconds(1)) { continue }
    if (!$process.HasExited) { $process.Kill() }
    if (!$process.WaitForExit(5000)) { throw 'Node stop unconfirmed' }
  }
}
function StopInstance {
  if ($oldAdmin -and $task.State -in 'Running','Queued') {
    # Only the process-stop operation needs an elevated caller. Never run npm,
    # edit files or register tasks from an elevated management process.
    $source = @'
$ErrorActionPreference = 'Stop'
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
if ($sid -ne '{0}') {{ exit 1 }}
$node = Join-Path ([Environment]::GetFolderPath('CommonApplicationData')) 'MyAgentRoam-{0}\Nodes\{1}\node.exe'
$config = Join-Path ([Environment]::GetFolderPath('CommonApplicationData')) 'MyAgentRoam-{0}\Nodes\instances\{2}\mar-node.json'
$entry = Join-Path (Split-Path $config) 'installation\node_modules\@myagentroam\node\dist\main.js'
$name = 'MAR Desktop {0} {2}'
$task = Get-ScheduledTask -TaskPath '\' -TaskName $name
function StopNodeProcess {{ {3} }}
function StopRunning {{ {4} }}
StopRunning
'@ -f $sid,$request.runtime,$id,${function:StopNodeProcess},${function:StopRunning}
    $command = EncodeCommand $source
    $child = Start-Process -FilePath $ps -ArgumentList "-NoProfile -NonInteractive -EncodedCommand $command" -Verb RunAs -Wait -PassThru
    if ($child.ExitCode -ne 0) { throw 'Stop unconfirmed' }
    return
  }
  StopRunning
}
function StopRunning {
  if ($task -and $task.State -in 'Running','Queued') {
    Stop-ScheduledTask -InputObject $task
    for ($i=0;$i -lt 50;$i++) {
      if ((Get-ScheduledTask -TaskName $name -TaskPath '\').State -notin 'Running','Queued') { break }
      Start-Sleep -Milliseconds 100
    }
    if ($i -eq 50) { throw 'Stop unconfirmed' }
  }
  # The launcher can exit without its children. Stop the Supervisor before its worker so it
  # cannot respawn it. Upgrades change the worker entry, not its runtime or config.
  $exe = '^"?' + [regex]::Escape($node) + '"?\s+'
  $binding = ' --config "?' + [regex]::Escape($config) + '"?$'
  StopNodeProcess ($exe + '"?' + [regex]::Escape($entry) + '"? supervise --private-runtime' + $binding)
  StopNodeProcess ($exe + '(?:"[^"]+"|\S+) run' + $binding)
}
# The fixed installation belongs to the user. Never persist a Highest task
# targeting writable code. Ask Windows at launch, including sign-in launches.
$system = [Environment]::GetFolderPath('System')
$ps = Join-Path $system 'WindowsPowerShell\v1.0\powershell.exe'
function EncodeCommand([string]$text) {
  [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($text))
}
function SetLaunch([bool]$admin, [bool]$auto) {
  $principal = New-ScheduledTaskPrincipal -UserId $identity.Name -LogonType Interactive -RunLevel Limited
  $launch = @'
$ErrorActionPreference = 'Stop'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
# Reject another account without triggering automatic UAC retries.
if ($identity.User.Value -ne '{0}') {{ exit 0 }}
$base = Join-Path ([Environment]::GetFolderPath('CommonApplicationData')) 'MyAgentRoam-{0}\Nodes'
$dir = Join-Path $base 'instances\{1}'
$env:PLAYWRIGHT_BROWSERS_PATH = Join-Path $base 'browsers'
$entry = Join-Path $dir 'installation\node_modules\@myagentroam\node\dist\main.js'
$config = Join-Path $dir 'mar-node.json'
$argsLine = '"' + $entry + '" supervise --private-runtime --config "' + $config + '"'
$process = Start-Process -FilePath (Join-Path $base '{2}\node.exe') -ArgumentList $argsLine -WorkingDirectory $dir -NoNewWindow -PassThru
# Never acknowledge a wrapper with an unavailable or immediately failing Supervisor.
if ($process.WaitForExit(500)) {{ exit $process.ExitCode }}
# A sign-in launch has no waiting Desktop process.
try {{
  $ready = [Threading.EventWaitHandle]::OpenExisting('Local\MAR-Launch-{0}-{1}')
  $ready.Set() | Out-Null
  $ready.Dispose()
}} catch [Threading.WaitHandleCannotBeOpenedException] {{}}
$process.WaitForExit()
exit $process.ExitCode
'@ -f $sid,$id,$request.runtime
  if ($admin) {
    $child = EncodeCommand $launch
    $launch = @'
$ErrorActionPreference = 'Stop'
try {{
  $p = Start-Process -FilePath "$PSHOME\powershell.exe" -WorkingDirectory ([Environment]::GetFolderPath('System')) -ArgumentList '-NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand {0}' -Verb RunAs -PassThru
}} catch {{
  # A declined prompt must not trigger Task Scheduler's restart policy.
  exit 0
}}
$p.WaitForExit()
exit $p.ExitCode
'@ -f $child
  }
  $arguments = '-NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand ' + (EncodeCommand $launch)
  $mode = if ($admin) { 'RunAs' } else { 'Standard' }
  $action = New-ScheduledTaskAction -Execute $ps -Argument $arguments -WorkingDirectory $system
  # The Windows PowerShell constructor can return an empty Id even with -Id.
  # Task status reads this marker to recover the configured elevation mode.
  $action.Id = $mode
  $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
  $argsMap = @{TaskName=$name;TaskPath='\';Principal=$principal;Action=$action;Settings=$settings;Force=$true}
  if ($auto) { $argsMap.Trigger = New-ScheduledTaskTrigger -AtLogOn -User $identity.Name }
  Register-ScheduledTask @argsMap | Out-Null
}
# Task Scheduler reports the launch wrapper as running while UAC is pending.
# Wait for the same-account child before confirming a manual start or edit.
function StartInstance([bool]$admin) {
  $ready = [Threading.EventWaitHandle]::new($false,'AutoReset',"Local\MAR-Launch-$sid-$id")
  try {
    Start-ScheduledTask -TaskName $name -TaskPath '\'
    $timeout = if ($admin) { 120 } else { 15 }
    $until = [DateTime]::UtcNow.AddSeconds($timeout)
    do {
      if ($ready.WaitOne(500)) { return }
      $state = (Get-ScheduledTask -TaskName $name -TaskPath '\').State
    } while ($state -in 'Running','Queued' -and [DateTime]::UtcNow -lt $until)
    if ($state -in 'Running','Queued') { Stop-ScheduledTask -TaskName $name -TaskPath '\' }
    throw 'Node launch not confirmed'
  } finally {
    $ready.Dispose()
  }
}
# Windows PowerShell 5.1 turns redirected stderr (even npm notices) into errors.
# Scope Continue to the child only. Across UAC only the process exit code survives.
function InvokeInstaller([int]$step, [string[]]$arguments) {
  $ErrorActionPreference = 'Continue'
  $global:LASTEXITCODE = $null
  & $node @arguments 2>&1 | ForEach-Object {
    if ($step -eq 45) {
      if ("$_" -cmatch '^NODE_FFMPEG_(INSTALL_FAILED|UNAVAILABLE):') { $step = 43 }
      elseif ("$_" -cmatch '^NODE_WEB_BROWSER_INSTALL_FAILED:') { $step = 44 }
    }
  }
  if ($null -eq $LASTEXITCODE) { exit ($step * 1000 + 999) }
  if ($LASTEXITCODE -ne 0) {
    $code = if ($LASTEXITCODE -in 1..997) { $LASTEXITCODE } else { 998 }
    exit ($step * 1000 + $code)
  }
}
# ProgramData allows directory creation by ordinary users. Apply a protected
# ACL at creation, and reject pre-existing writable or redirected ancestors.
function ProtectStorage([string]$path) {
  $admins = 'S-1-5-32-544'
  $system = 'S-1-5-18'
  $info = [IO.DirectoryInfo]::new($path)
  if (!$info.Exists) {
    if ($request.op -notin 'install','cache') { return }
    $acl = [Security.AccessControl.DirectorySecurity]::new()
    $acl.SetAccessRuleProtection($true,$false)
    $acl.SetOwner([Security.Principal.SecurityIdentifier]::new($sid))
    foreach ($principal in $admins,$system,$sid) {
      $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($principal),'FullControl','ContainerInherit,ObjectInherit','None','Allow'))
    }
    $info.Create($acl)
    $info.Refresh()
  }
  if (!$info.Exists -or ($info.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Invalid node storage' }
  $acl = $info.GetAccessControl()
  $type = [Security.Principal.SecurityIdentifier]
  if ($acl.GetOwner($type).Value -ne $sid -or !$acl.AreAccessRulesProtected) { throw 'Untrusted node storage' }
  foreach ($rule in $acl.GetAccessRules($true,$true,$type)) {
    if ($rule.AccessControlType -ne 'Allow' -or $rule.IdentityReference.Value -in $admins,$system) { continue }
    if ($rule.IdentityReference.Value -ne $sid) { throw 'Unsafe node storage permissions' }
  }
}
ProtectStorage (Split-Path -Parent $base)
ProtectStorage $base
if ($request.op -eq 'cache') { return }
$task = Get-ScheduledTask -TaskPath '\' -ErrorAction Stop | Where-Object TaskName -eq $name
# Always use the registered task as the authority after an interrupted settings write.
$oldAdmin = if ($task) { $task.Actions[0].Id -eq 'RunAs' } else { $request.admin }
$oldAuto = if ($task) { [bool]$task.Triggers } else { $request.auto }
if ($task -and $request.op -ne 'status' -and $request.admin -ne $oldAdmin) { throw 'Run level changed' }
function InstallPackage {
  if ($request.version -notmatch '^\d+\.\d+\.\d+$') { throw 'Invalid version' }
  New-Item -ItemType Directory -Path $dir -Force | Out-Null
  if (!(Test-Path -LiteralPath $node)) {
    $stage = Join-Path $base ('stage-' + [guid]::NewGuid())
    New-Item -ItemType Directory -Path $stage | Out-Null
    try {
      $zip = Join-Path $stage 'runtime.zip'
      Copy-Item -LiteralPath $request.zip -Destination $zip
      if ((Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash -ne $request.digest) { throw 'Invalid runtime' }
      Add-Type -AssemblyName System.IO.Compression.FileSystem
      [IO.Compression.ZipFile]::ExtractToDirectory($zip,$stage)
      Move-Item -LiteralPath (Join-Path $stage $request.runtime) -Destination $runtime
    } finally { Remove-Item -LiteralPath $stage -Force -Recurse }
  }
  # An interrupted install can have an entrypoint but no registration yet.
  if (!$request.repair -and (Test-Path -LiteralPath $entry)) {
    $manifest = Join-Path $prefix 'node_modules\@myagentroam\node\package.json'
    if ((Test-Path -LiteralPath $manifest) -and (Get-Content -LiteralPath $manifest -Raw -Encoding UTF8 | ConvertFrom-Json).version -eq $request.version) { return }
  }
  $stage = Join-Path $dir ('package-' + [guid]::NewGuid())
  New-Item -ItemType Directory -Path $stage | Out-Null
  try {
    Set-Location -LiteralPath $stage
    foreach ($key in @(Get-ChildItem Env: | Where-Object Name -match '^(npm_|node_|playwright_|ffmpeg_|mar_)')) { Remove-Item -LiteralPath "Env:$($key.Name)" }
    $env:Path = "$runtime;$env:SystemRoot\System32;$env:SystemRoot"
    # Staged package paths are temporary, but other instances still need their browser revisions.
    $env:PLAYWRIGHT_BROWSERS_PATH = Join-Path $base 'browsers'
    $env:PLAYWRIGHT_SKIP_BROWSER_GC = '1'
    $env:npm_config_cache = Join-Path $base 'npm-cache'
    $env:npm_config_userconfig = Join-Path $base 'managed.npmrc'
    $env:npm_config_globalconfig = Join-Path $base 'global.npmrc'
    $npm = Join-Path $runtime 'node_modules\npm\bin\npm-cli.js'
    $env:npm_config_update_notifier = 'false'
    InvokeInstaller 41 @($npm, 'install', '--prefix', $stage, '--ignore-scripts', '--no-audit', '--no-fund', "@myagentroam/node@$($request.version)")
    InvokeInstaller 42 @($npm, 'rebuild', '--prefix', $stage, 'node-pty')
    InvokeInstaller 45 @((Join-Path $stage 'node_modules\@myagentroam\node\scripts\install-web-browser.mjs'))
    Set-Location -LiteralPath $base
    if (Test-Path -LiteralPath $prefix) { Remove-Item -LiteralPath $prefix -Recurse -Force }
    Move-Item -LiteralPath $stage -Destination $prefix
  } finally {
    Set-Location -LiteralPath $base
    if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Recurse -Force }
  }
}
# Validate the on-disk binding at the point of use, including after a UAC prompt.
function ReadInstanceConfig {
  if (!(Test-Path -LiteralPath $config)) { return }
  $current = Get-Content -LiteralPath $config -Encoding UTF8 -Raw | ConvertFrom-Json
  if ($current.serverUrl -cne $request.server -or ($request.nodeId -and $current.nodeId -cne $request.nodeId)) { throw 'Identity changed' }
  return $current
}
switch ($request.op) {
  'install' { InstallPackage }
  'status' {
    $data = if (Test-Path -LiteralPath $config) { Get-Content -LiteralPath $config -Encoding UTF8 -Raw | ConvertFrom-Json }
    @{ running=($task.State -eq 'Running');server=$data.serverUrl;nodeId=$data.nodeId;roots=$data.allowedRoots;pending=[bool]$data.registrationToken;auto=$oldAuto;admin=$oldAdmin;missing=(!$task -or !$data -or !(Test-Path -LiteralPath $entry) -or !(Test-Path -LiteralPath $node)) } | ConvertTo-Json -Compress
  }
  'stop' { StopInstance }
  'settings' {
    $data = ReadInstanceConfig
    if (!$data.nodeId) { throw 'Identity changed' }
    $changeRoots = $null -ne $request.settings.roots -and (ConvertTo-Json -InputObject @($data.allowedRoots) -Compress) -cne (ConvertTo-Json -InputObject @($request.settings.roots) -Compress)
    if (!$task) { throw 'Missing task' }
    $admin = if ($null -ne $request.settings.admin) { $request.settings.admin } else { $oldAdmin }
    $auto = if ($null -ne $request.settings.auto) { $request.settings.auto } else { $oldAuto }
    $changeTask = $admin -ne $oldAdmin -or $auto -ne $oldAuto
    $restart = ($changeRoots -or $admin -ne $oldAdmin) -and $task.State -in 'Running','Queued'
    $backup = "$config.previous"
    $replaced = $false
    if ($restart) { StopInstance }
    try {
      if ($changeRoots) {
        # Re-read after stopping so a concurrent Node configuration write is retained.
        $data = ReadInstanceConfig
        if (!$data.nodeId) { throw 'Identity changed' }
        $data.allowedRoots = @($request.settings.roots)
        [IO.File]::WriteAllText("$config.tmp",($data | ConvertTo-Json -Depth 64 -Compress),[Text.UTF8Encoding]::new($false))
        [IO.File]::Replace("$config.tmp",$config,$backup)
        $replaced = $true
      }
      if ($changeTask) { SetLaunch $admin $auto }
      if ($restart) { StartInstance $admin }
    } catch {
      # Windows PowerShell converts $null to an empty path for string arguments.
      if ($replaced) { [IO.File]::Replace($backup,$config,[NullString]::Value) }
      if ($changeTask) { SetLaunch $oldAdmin $oldAuto }
      if ($restart) { StartInstance $oldAdmin }
      throw
    } finally {
      Remove-Item -LiteralPath "$config.tmp" -Force -ErrorAction SilentlyContinue
    }
    if ($replaced) { Remove-Item -LiteralPath $backup -Force }
    @{restarted=$restart} | ConvertTo-Json -Compress
  }
  'start' {
    $previous = ReadInstanceConfig
    # IgnoreNew does not generate a second readiness event. Never time out and
    # stop an existing launch in response to a stale Start command.
    if ($task.State -in 'Running','Queued') { throw 'Node already starting or running' }
    if ($request.setup -and !$previous.nodeId -and !$previous.credential) {
      $json = Get-Content -LiteralPath $request.setup -Encoding UTF8 -Raw | ConvertFrom-Json
      $initial = @{serverUrl=$request.server;allowedRoots=@($request.roots);dataDirectory='data';registrationToken=[string]$json.registrationToken}
      [IO.File]::WriteAllText("$config.tmp",($initial | ConvertTo-Json -Compress),(New-Object Text.UTF8Encoding($false)))
      if (Test-Path -LiteralPath $config) { [IO.File]::Replace("$config.tmp",$config,[NullString]::Value) }
      else { Move-Item -LiteralPath "$config.tmp" -Destination $config }
    }
    if (!(Test-Path -LiteralPath $config) -or !(Test-Path -LiteralPath $entry)) { throw 'Instance not configured' }
    SetLaunch $oldAdmin $oldAuto
    StartInstance $oldAdmin
  }
  'remove' {
    if ($request.nodeId) { ReadInstanceConfig | Out-Null }
    StopInstance
    if ($task) { Unregister-ScheduledTask -TaskName $name -TaskPath '\' -Confirm:$false }
    if (Test-Path -LiteralPath $dir) {
      $data = Join-Path $dir 'data'
      if (!$request.erase -and (Test-Path -LiteralPath $data)) {
        $retained=Join-Path $base 'retained'
        New-Item -ItemType Directory -Path $retained -Force | Out-Null
        Move-Item -LiteralPath $data -Destination (Join-Path $retained $id)
      }
      [IO.Directory]::Delete($dir,$true)
    }
  }
  default {throw 'Unknown operation'}
}
