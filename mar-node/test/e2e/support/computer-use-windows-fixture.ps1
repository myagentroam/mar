# Fixture for the Computer Use desktop E2E.
#
# Two top-level windows: `mar-cua-fixture` (text box, counter button) and
# `mar-cua-sentinel` (a separate window used to hold the foreground). The log
# records activation changes and, inside the button handler, the real
# GetForegroundWindow HWND at the instant the click is delivered. That is the
# only reliable proof that a background click neither needed nor took focus.
$ErrorActionPreference = 'Stop'
$base = if ($env:MAR_CU_FIXTURE_DIR) { $env:MAR_CU_FIXTURE_DIR } else { $env:TEMP }
$log = Join-Path $base 'fixture-events.log'
$eventStream = [IO.File]::Open($log, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::ReadWrite)
$eventWriter = [IO.StreamWriter]::new($eventStream)
$eventWriter.AutoFlush = $true
function Note($m) { $eventWriter.WriteLine(("{0} {1}" -f (Get-Date -Format o), $m)) }

Note ("STARTUP host={0} arch={1} interactive={2}" -f $PSVersionTable.PSVersion, $env:PROCESSOR_ARCHITECTURE, [Environment]::UserInteractive)
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Note 'STARTUP assemblies-ready'
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class Fg {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [StructLayout(LayoutKind.Sequential)] public struct Point { public int X; public int Y; }
  [DllImport("user32.dll")] private static extern IntPtr WindowFromPoint(Point p);
  public static IntPtr Hit(int x, int y) { return WindowFromPoint(new Point { X=x, Y=y }); }
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint id);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr h, System.Text.StringBuilder name, int size);
}
'@
function DescribeWindow([IntPtr]$handle) {
  if ($handle -eq [IntPtr]::Zero) { return 'none' }
  $className = [Text.StringBuilder]::new(96)
  [void][Fg]::GetClassName($handle, $className, $className.Capacity)
  [uint32]$ownerId = 0
  [void][Fg]::GetWindowThreadProcessId($handle, [ref]$ownerId)
  # A window can disappear or belong to a protected process. Keep the
  # original readiness failure and never collect titles or command lines.
  $ownerName = 'unknown'
  $session = 'unknown'
  if ($ownerId -ne 0) {
    $owner = $null
    try {
      $owner = [Diagnostics.Process]::GetProcessById($ownerId)
      $ownerName = $owner.ProcessName
      $session = $owner.SessionId
    } catch { } finally { if ($owner) { $owner.Dispose() } }
  }
  $safeName = ($ownerName -replace '[^a-zA-Z0-9_.-]', '_') -replace '^(.{64}).+$', '$1'
  $safeClass = $className.ToString() -replace '[^a-zA-Z0-9_.#-]', '_'
  return "pid=$ownerId process=$safeName session=$session class=$safeClass"
}
Note 'STARTUP interop-ready'
# Report physical screen pixels, the units used by the Driver's desktop click.
[void][Fg]::SetProcessDPIAware()
$sentinel = New-Object System.Windows.Forms.Form
$sentinel.Text = 'mar-cua-sentinel'
$sentinel.Width = 320; $sentinel.Height = 160
$sentinel.StartPosition = 'Manual'
$sentinel.Left = 700; $sentinel.Top = 430
$sentinelBackdrop = New-Object System.Windows.Forms.Label
$sentinelBackdrop.Text = 'FOREGROUND SENTINEL'; $sentinelBackdrop.Left = 20; $sentinelBackdrop.Top = 20
$sentinel.Controls.Add($sentinelBackdrop)
$sentinelButton = New-Object System.Windows.Forms.Button
$sentinelButton.Text = 'Hold foreground'
$sentinelButton.Left = 20; $sentinelButton.Top = 58; $sentinelButton.Width = 160
$sentinelButton.Add_Click({
  # Set up the experiment from within the owning process, not with a Cua
  # foreground click (which can asynchronously restore the previous window).
  [void][Fg]::SetForegroundWindow($sentinel.Handle)
  Note ('SENTINEL_ARMED ' + [Fg]::GetForegroundWindow().ToInt64())
})
$sentinel.Controls.Add($sentinelButton)

$form = New-Object System.Windows.Forms.Form
$form.Text = 'mar-cua-fixture'
$form.Width = 520; $form.Height = 360
$form.StartPosition = 'Manual'
$form.Left = 120; $form.Top = 120

$label = New-Object System.Windows.Forms.Label
$label.Text = 'CUA Windows fixture'; $label.Left = 20; $label.Top = 10; $label.Width = 300; $label.Name = 'caption'
$box = New-Object System.Windows.Forms.TextBox
$box.Name = 'entry'; $box.Left = 20; $box.Top = 40; $box.Width = 460
$count = New-Object System.Windows.Forms.Label
$count.Name = 'countLabel'; $count.Text = '0'; $count.Left = 20; $count.Top = 80; $count.Width = 120; $count.Height = 24
$button = New-Object System.Windows.Forms.Button
$button.Name = 'increment'; $button.Text = 'Increment'; $button.Left = 20; $button.Top = 112; $button.Width = 120
$n = 0
$button.Add_Click({
  $script:n++
  $count.Text = [string]$script:n
  # Authoritative: who is foreground at the instant the click is delivered?
  $h = [Fg]::GetForegroundWindow()
  $tag = 'other'
  if ($h -eq $sentinel.Handle) { $tag = 'SENTINEL' }
  elseif ($h -eq $form.Handle) { $tag = 'TARGET' }
  Note ("CLICK count=" + $script:n + " fg=" + $tag + " " + $h.ToInt64())
})
$form.Controls.Add($label); $form.Controls.Add($box); $form.Controls.Add($count); $form.Controls.Add($button)

# A real popup menu, separate from the form's HWND. Capture its item geometry
# while open and log the item's command, not merely whether the menu closed.
# A static label can be skipped by WindowFromPoint even when unobscured.
$popupTarget = New-Object System.Windows.Forms.Button
$popupTarget.TabStop = $false
$popupTarget.Text = 'Open fixture context menu'
$popupTarget.SetBounds(20, 175, 190, 32)
$popup = New-Object System.Windows.Forms.ContextMenuStrip
$popupItem = $popup.Items.Add('Run fixture menu command')
$popupItem.Add_Click({ Note 'POPUP_COMMAND' })
# Restore the original typing target only after the real menu has closed.
$popup.Add_Closed({ [void]$box.Focus() })
$popup.Add_Opened({
  $item = $popupItem.Bounds
  $point = $popup.PointToScreen([Drawing.Point]::new($item.X + 24, $item.Y + [int]($item.Height / 2)))
  Note ("POPUP_ITEM {0} {1}" -f $point.X, $point.Y)
})
$popupTarget.Add_MouseDown({ param($sender, $e) Note ("POPUP_DOWN " + $e.Button) })
$popupTarget.Add_MouseUp({ param($sender, $e) Note ("POPUP_UP " + $e.Button) })
$popupTarget.ContextMenuStrip = $popup
$form.Controls.Add($popupTarget)
# Independent foreground evidence: sample the real GetForegroundWindow HWND.
$sampler = New-Object System.Windows.Forms.Timer
$sampler.Interval = 100
$preparePopup = Join-Path $base 'prepare-popup'
$fixtureProcess = [Diagnostics.Process]::GetCurrentProcess()
try { $fixtureSession = $fixtureProcess.SessionId } finally { $fixtureProcess.Dispose() }
$script:prepared = $false
$script:ready = $false
$script:stablePoint = $null
$sampler.Add_Tick({
  if (-not $script:prepared) {
    if (-not [IO.File]::Exists($preparePopup)) { return }
    $script:prepared = $true
    # Establish the fixture's initial state once on its UI thread. Never
    # activate it again after the readiness check or during either click.
    $form.BringToFront()
    $form.Activate()
    $requested = [Fg]::SetForegroundWindow($form.Handle)
    Note ("POPUP_PREPARE foregroundRequested=$requested")
    return
  }
  if (-not $script:ready) {
    $point = $popupTarget.PointToScreen([Drawing.Point]::new(24, 16))
    $hit = [Fg]::Hit($point.X, $point.Y)
    $foreground = [Fg]::GetForegroundWindow()
    $visible = $hit -eq $popupTarget.Handle
    $active = $foreground -eq $form.Handle
    $state = "POPUP_SETUP visible=$visible active=$active hit=$hit foreground=$foreground interactive=$([Environment]::UserInteractive)"
    if ($state -ne $script:lastSetup) {
      $script:lastSetup = $state
      Note $state
      if (-not ($active -and $visible)) {
        Note ("POPUP_OWNER fixtureSession={0} foreground={1} {2}" -f $fixtureSession, $foreground, (DescribeWindow $foreground))
        if ($hit -ne $foreground) { Note ("POPUP_OWNER hit={0} {1}" -f $hit, (DescribeWindow $hit)) }
      }
    }
    if (-not ($active -and $visible)) { $script:stablePoint = $null; return }
    if ($null -eq $script:stablePoint -or -not $point.Equals($script:stablePoint)) { $script:stablePoint = $point; return }
    $script:ready = $true
    Note ("POPUP_TARGET {0} {1}" -f $point.X, $point.Y)
    Note 'FORM_READY'
  }
  $h = [Fg]::GetForegroundWindow()
  $tag = 'other'
  if ($h -eq $sentinel.Handle) { $tag = 'SENTINEL' }
  elseif ($h -eq $form.Handle) { $tag = 'TARGET' }
  $line = ("FG {0} {1}" -f $tag, $h.ToInt64())
  if ($script:lastFg -ne $line) { $script:lastFg = $line; Note $line }
})

$form.Add_Activated({ Note 'TARGET_ACTIVATED' })
$form.Add_Deactivate({ Note 'TARGET_DEACTIVATED' })

# Show the sentinel, then raise the target so the target is the active window
# while the sentinel stays a distinct top-level window.
Note 'STARTUP showing-windows'
$sentinel.Show()
$form.Show()
$sampler.Start()
Note 'FORM_SHOWN'
Note ("SENTINEL_HWND " + $sentinel.Handle.ToInt64())
Note ("TARGET_HWND " + $form.Handle.ToInt64())
try { [System.Windows.Forms.Application]::Run($form) }
finally { $eventWriter.Dispose() }
