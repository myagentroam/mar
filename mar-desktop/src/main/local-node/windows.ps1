# Only the Desktop host supplies the fixed operation and public instance metadata.
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$ProgressPreference = 'SilentlyContinue'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$sid = $identity.User.Value
# Resolve known folders again after elevation. Never accept an installation path from IPC.
if ($request.managed) {
  # Standard accounts must be able to create a private root without writing to
  # any ancestor of the elevated runtime, even on the first install.
  $common = [Environment]::GetFolderPath('CommonApplicationData')
  $scope = if ($request.admin) { 'Admin' } else { 'User' }
  $base = Join-Path $common "MyAgentRoam-$scope-$sid\Nodes"
} elseif ($request.admin) {
  $base = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) "MyAgentRoam\Nodes\$sid"
} else {
  $base = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'MyAgentRoam\Node'
}
if ($request.op -eq 'locations') {
  @{sid=$sid;base=$base} | ConvertTo-Json -Compress
  return
}
if ($sid -ne $request.sid -or $request.id -notmatch '^[a-f0-9-]{36}$' -or $request.runtime -notmatch '^node-v[0-9.]+-win-x64$') { throw 'Identity mismatch' }
$id = $request.id
$name = "MAR Desktop $sid $id"
if ($request.admin -and $request.op -ne 'status' -and !([Security.Principal.WindowsPrincipal]::new($identity)).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Administrator required' }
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
  if ($task -and $task.State -in 'Running','Queued') {
    Stop-ScheduledTask -InputObject $task
    for ($i=0;$i -lt 50;$i++) {
      if ((Get-ScheduledTask -TaskName $name -TaskPath '\').State -notin 'Running','Queued') { break }
      Start-Sleep -Milliseconds 100
    }
    if ($i -eq 50) { throw 'Stop unconfirmed' }
  }
  # WScript can exit without its children. Stop the Supervisor before its worker so it
  # cannot respawn it. Upgrades change the worker entry, not its runtime or config.
  $exe = '^"?' + [regex]::Escape($node) + '"?\s+'
  $binding = ' --config "?' + [regex]::Escape($config) + '"?$'
  StopNodeProcess ($exe + '"?' + [regex]::Escape($entry) + '"? supervise --private-runtime' + $binding)
  StopNodeProcess ($exe + '(?:"[^"]+"|\S+) run' + $binding)
}
function SetLaunch {
  $level = if ($request.admin) {'Highest'} else {'Limited'}
  $principal = New-ScheduledTaskPrincipal -UserId $identity.Name -LogonType Interactive -RunLevel $level
  # Wait for the Supervisor and propagate its exit code to Task Scheduler.
  $launcher = Join-Path $dir 'supervise.vbs'
  $script = @'
Option Explicit
Dim shell, args, q, command
Set shell = CreateObject("WScript.Shell")
Set args = WScript.Arguments
If args.Count > 3 Then
  Dim environment
  Set environment = shell.Environment("Process")
  environment("PLAYWRIGHT_BROWSERS_PATH") = args(3)
End If
q = Chr(34)
command = q & args(0) & q & " " & q & args(1) & q & " supervise --private-runtime --config " & q & args(2) & q
WScript.Quit shell.Run(command, 0, True)
'@
  [IO.File]::WriteAllText($launcher, $script, [Text.Encoding]::ASCII)
  $hostPath = Join-Path $env:SystemRoot 'System32\wscript.exe'
  $launchArgs = '//B //NoLogo "{0}" "{1}" "{2}" "{3}"' -f $launcher,$node,$entry,$config
  if ($request.managed) { $launchArgs += ' "' + (Join-Path $base 'browsers') + '"' }
  $action = New-ScheduledTaskAction -Execute $hostPath -Argument $launchArgs -WorkingDirectory $dir
  $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
  $argsMap = @{TaskName=$name;TaskPath='\';Principal=$principal;Action=$action;Settings=$settings;Force=$true}
  if ($request.auto) { $argsMap.Trigger = New-ScheduledTaskTrigger -AtLogOn -User $identity.Name }
  Register-ScheduledTask @argsMap | Out-Null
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
  $owner = if ($request.admin) { $admins } else { $sid }
  $info = [IO.DirectoryInfo]::new($path)
  if (!$info.Exists) {
    if ($request.op -notin 'install','cache') { return }
    $acl = [Security.AccessControl.DirectorySecurity]::new()
    $acl.SetAccessRuleProtection($true,$false)
    $acl.SetOwner([Security.Principal.SecurityIdentifier]::new($owner))
    foreach ($principal in $admins,$system,$sid) {
      $rights = if ($request.admin -and $principal -eq $sid) {'ReadAndExecute'} else {'FullControl'}
      $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($principal),$rights,'ContainerInherit,ObjectInherit','None','Allow'))
    }
    $info.Create($acl)
    $info.Refresh()
  }
  if (!$info.Exists -or ($info.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Invalid node storage' }
  $acl = $info.GetAccessControl()
  $type = [Security.Principal.SecurityIdentifier]
  if ($acl.GetOwner($type).Value -ne $owner -or !$acl.AreAccessRulesProtected) { throw 'Untrusted node storage' }
  $readOnly = [Security.AccessControl.FileSystemRights]'ReadAndExecute,Synchronize'
  foreach ($rule in $acl.GetAccessRules($true,$true,$type)) {
    if ($rule.AccessControlType -ne 'Allow' -or $rule.IdentityReference.Value -in $admins,$system) { continue }
    if ($rule.IdentityReference.Value -ne $sid -or ($request.admin -and ($rule.FileSystemRights -band (-bnot [int]$readOnly)))) { throw 'Unsafe node storage permissions' }
  }
}
if ($request.managed) {
  ProtectStorage (Split-Path -Parent $base)
  ProtectStorage $base
}
if ($request.op -eq 'cache') { return }
$task = Get-ScheduledTask -TaskPath '\' -ErrorAction Stop | Where-Object TaskName -eq $name
function InstallPackage {
  if ($request.version -notmatch '^\d+\.\d+\.\d+$') { throw 'Invalid version' }
  if (!$request.managed) {
    if ($request.admin) { ProtectStorage $base }
    else { New-Item -ItemType Directory -Path $base -Force | Out-Null }
  }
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
  # An interrupted legacy install can have an entrypoint but no registration yet.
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
    if ($request.managed) {
      # Staged package paths are temporary, but other instances still need their browser revisions.
      $env:PLAYWRIGHT_BROWSERS_PATH = Join-Path $base 'browsers'
      $env:PLAYWRIGHT_SKIP_BROWSER_GC = '1'
    }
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
    @{ running=($task.State -eq 'Running');server=$data.serverUrl;nodeId=$data.nodeId;roots=$data.allowedRoots;pending=[bool]$data.registrationToken;auto=if($task){[bool]$task.Triggers}else{$request.auto};missing=(!$task -or !$data -or !(Test-Path -LiteralPath $entry) -or !(Test-Path -LiteralPath $node)) } | ConvertTo-Json -Compress
  }
  'stop' { StopInstance }
  'settings' {
    $data = ReadInstanceConfig
    if (!$data.nodeId) { throw 'Identity changed' }
    $changeRoots = $null -ne $request.settings.roots -and (ConvertTo-Json -InputObject @($data.allowedRoots) -Compress) -cne (ConvertTo-Json -InputObject @($request.settings.roots) -Compress)
    $restart = $changeRoots -and $task.State -in 'Running','Queued'
    $oldAuto = [bool]$task.Triggers
    if (!$task) { throw 'Missing task' }
    $changeTask = $null -ne $request.settings.auto -and $request.settings.auto -ne $oldAuto
    if ($changeTask) { $request.auto = $request.settings.auto }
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
      if ($changeTask) { SetLaunch }
      if ($restart) { Start-ScheduledTask -TaskName $name -TaskPath '\' }
    } catch {
      if ($replaced) { [IO.File]::Replace($backup,$config,$null) }
      if ($changeTask) { $request.auto = $oldAuto; SetLaunch }
      if ($restart) { Start-ScheduledTask -TaskName $name -TaskPath '\' }
      throw
    } finally {
      Remove-Item -LiteralPath "$config.tmp" -Force -ErrorAction SilentlyContinue
    }
    if ($replaced) { Remove-Item -LiteralPath $backup -Force }
  }
  'start' {
    $previous = ReadInstanceConfig
    if ($request.setup -and !$previous.nodeId -and !$previous.credential) {
      if ($task.State -in 'Running','Queued') { throw 'Registration in progress' }
      $json = Get-Content -LiteralPath $request.setup -Encoding UTF8 -Raw | ConvertFrom-Json
      $initial = @{serverUrl=$request.server;allowedRoots=@($request.roots);dataDirectory='data';registrationToken=[string]$json.registrationToken}
      [IO.File]::WriteAllText("$config.tmp",($initial | ConvertTo-Json -Compress),(New-Object Text.UTF8Encoding($false)))
      if (Test-Path -LiteralPath $config) { [IO.File]::Replace("$config.tmp",$config,$null) }
      else { Move-Item -LiteralPath "$config.tmp" -Destination $config }
    }
    if (!(Test-Path -LiteralPath $config) -or !(Test-Path -LiteralPath $entry)) { throw 'Instance not configured' }
    SetLaunch
    Start-ScheduledTask -TaskName $name -TaskPath '\'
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
