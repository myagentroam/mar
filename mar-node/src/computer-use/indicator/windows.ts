// The WinForms helper draws an input-transparent, non-activating primary-display overlay.
export function windowsIndicatorScript(): string {
  return `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms
Add-Type -ReferencedAssemblies System.Drawing,System.Windows.Forms -TypeDefinition @'
using System;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

public sealed class MarComputerUseIndicatorForm : Form {
  const int WS_EX_TRANSPARENT = 0x00000020;
  const int WS_EX_TOOLWINDOW = 0x00000080;
  const int WS_EX_LAYERED = 0x00080000;
  const int WS_EX_NOACTIVATE = 0x08000000;
  const int WM_NCHITTEST = 0x0084;
  const int WM_MOUSEACTIVATE = 0x0021;
  const int WM_DISPLAYCHANGE = 0x007E;
  const int HTTRANSPARENT = -1;
  const int MA_NOACTIVATE = 3;

  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  public static void EnablePhysicalPixelCoordinates() { SetProcessDPIAware(); }

  public MarComputerUseIndicatorForm() {
    FormBorderStyle = FormBorderStyle.None;
    ShowInTaskbar = false;
    StartPosition = FormStartPosition.Manual;
    TopMost = true;
    BackColor = Color.Magenta;
    TransparencyKey = Color.Magenta;
    Bounds = Screen.PrimaryScreen.Bounds;
    DoubleBuffered = true;
  }

  protected override bool ShowWithoutActivation { get { return true; } }
  protected override CreateParams CreateParams {
    get {
      CreateParams value = base.CreateParams;
      value.ExStyle |= WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW | WS_EX_LAYERED | WS_EX_NOACTIVATE;
      return value;
    }
  }

  protected override void WndProc(ref Message message) {
    if (message.Msg == WM_NCHITTEST) { message.Result = (IntPtr)HTTRANSPARENT; return; }
    if (message.Msg == WM_MOUSEACTIVATE) { message.Result = (IntPtr)MA_NOACTIVATE; return; }
    if (message.Msg == WM_DISPLAYCHANGE) {
      BeginInvoke((MethodInvoker)(() => Bounds = Screen.PrimaryScreen.Bounds));
    }
    base.WndProc(ref message);
  }

  protected override void OnPaint(PaintEventArgs eventArgs) {
    base.OnPaint(eventArgs);
    Graphics graphics = eventArgs.Graphics;
    using (Pen border = new Pen(Color.FromArgb(255, 255, 128, 0), 4))
      graphics.DrawRectangle(border, 2, 2, ClientSize.Width - 5, ClientSize.Height - 5);
    using (Brush plate = new SolidBrush(Color.FromArgb(255, 255, 128, 0)))
      graphics.FillRectangle(plate, 10, 10, 112, 27);
    using (Font font = new Font("Segoe UI", 9, FontStyle.Bold, GraphicsUnit.Point))
    using (Brush text = new SolidBrush(Color.White))
      graphics.DrawString("AI CONTROL", font, text, 16, 15);
  }
}

public static class MarComputerUseIndicatorLifetime {
  static void CloseForm(MarComputerUseIndicatorForm form) {
    try {
      if (!form.IsDisposed) form.BeginInvoke((MethodInvoker)(() => form.Close()));
    } catch (InvalidOperationException) { }
  }

  public static void WatchOwnerPipe(Stream input, MarComputerUseIndicatorForm form) {
    Thread thread = new Thread(() => {
      try { while (input.ReadByte() != -1) { } }
      finally { CloseForm(form); }
    });
    thread.IsBackground = true;
    thread.Start();
  }
}
'@
[MarComputerUseIndicatorForm]::EnablePhysicalPixelCoordinates()
$form = New-Object MarComputerUseIndicatorForm
$form.Add_Shown({
  $form.Refresh()
  [MarComputerUseIndicatorLifetime]::WatchOwnerPipe([Console]::OpenStandardInput(), $form)
  [Console]::Out.WriteLine('MAR_INDICATOR_READY')
  [Console]::Out.Flush()
})
[System.Windows.Forms.Application]::Run($form)
`;
}
