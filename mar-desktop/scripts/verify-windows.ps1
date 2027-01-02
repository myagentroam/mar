# Only run inside the disposable Windows build job. Stage verified bytes, never rebuild on publish.
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:TARGET -ne 'win32-x64') { throw 'Unexpected build environment' }
$version = (Get-Content package.json -Raw | ConvertFrom-Json).version
$installer = Get-Item "out/MAR-Desktop-$version-win-x64.exe"
if ((Get-AuthenticodeSignature $installer.FullName).Status -ne 'NotSigned') { throw 'Expected an unsigned installer' }
$root = Join-Path $env:RUNNER_TEMP $env:MAR_TEST_RUN_ID
if (Test-Path $root) { throw 'Install directory in use' }
$install = Start-Process $installer.FullName -ArgumentList "/S /D=$root" -PassThru -Wait
if ($install.ExitCode -ne 0) { throw 'Installation failed' }
$app = Join-Path $root 'MAR Desktop.exe'
foreach ($helper in 'node-launcher.exe','app-keys.exe') {
  if (!(Test-Path -LiteralPath (Join-Path $root "resources/app.asar.unpacked/dist/$helper") -PathType Leaf)) {
    throw "Missing $helper"
  }
}
# Check the installed executable's PE machine, not the architecture of the NSIS stub.
$reader = [System.IO.BinaryReader]::new([System.IO.File]::OpenRead($app))
try {
  $reader.BaseStream.Position = 0x3c
  $reader.BaseStream.Position = $reader.ReadInt32() + 4
  if ($reader.ReadUInt16() -ne 0x8664) { throw 'Expected Windows x64' }
} finally { $reader.Dispose() }
# Electron Builder adds a fourth numeric revision to the Windows product version.
$installed = (Get-Item $app).VersionInfo.ProductVersion
if ([version]::Parse($installed).ToString(3) -ne $version) { throw "Expected $version, installed $installed" }
Write-Host "Verified Windows x64 product version $installed"
$process = Start-Process $app -PassThru
try {
  if (!$process.WaitForInputIdle(20000) -or $process.HasExited) { throw 'Failed to start' }
  $deadline = [DateTime]::UtcNow.AddSeconds(20)
  while (!$process.HasExited -and $process.MainWindowHandle -eq 0 -and [DateTime]::UtcNow -lt $deadline) {
    Start-Sleep -Milliseconds 100
    $process.Refresh()
  }
  if (!$process.CloseMainWindow() -or !$process.WaitForExit(20000)) { throw 'Failed to exit' }
} finally { if (!$process.HasExited) { $process.Kill($true) } }
$uninstall = Start-Process (Join-Path $root 'Uninstall MAR Desktop.exe') -ArgumentList '/S' -Wait -PassThru
if ($uninstall.ExitCode -ne 0 -or (Test-Path $app)) { throw 'Uninstallation failed' }
New-Item -ItemType Directory out/candidate | Out-Null
Copy-Item $installer.FullName out/candidate
@{target=$env:TARGET; signed=$false; version=$version; source=$env:GITHUB_SHA; run=$env:GITHUB_RUN_ID; attempt=$env:GITHUB_RUN_ATTEMPT; file=$installer.Name; sha256=(Get-FileHash $installer.FullName).Hash.ToLowerInvariant()} | ConvertTo-Json | Set-Content out/candidate/receipt.json -Encoding utf8NoBOM
