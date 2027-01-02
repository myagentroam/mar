// Own registered chords on the message thread until the Desktop input pipe closes.
using System;
using System.Threading;
using System.Runtime.InteropServices;
internal static class AppKeys {
    [StructLayout(LayoutKind.Sequential)]
    struct Message { public IntPtr hwnd; public uint id; public UIntPtr w; public IntPtr l; public uint time; public int x,y; public uint extra; }
    [DllImport("user32.dll")] static extern bool RegisterHotKey(IntPtr hwnd,int id,uint mods,uint key);
    [DllImport("user32.dll")] static extern bool UnregisterHotKey(IntPtr hwnd,int id);
    [DllImport("user32.dll")] static extern int GetMessage(out Message msg,IntPtr hwnd,uint min,uint max);
    [DllImport("user32.dll")] static extern bool PeekMessage(out Message msg,IntPtr hwnd,uint min,uint max,uint flags);
    [DllImport("user32.dll")] static extern bool PostThreadMessage(uint thread,uint msg,UIntPtr w,IntPtr l);
    [DllImport("user32.dll")] static extern bool AllowSetForegroundWindow(uint pid);
    [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
    private static int Main(string[] args) {
        uint desktop;
        if (args.Length != 1 || !uint.TryParse(args[0], out desktop) || desktop == 0) return 1;
        try { Run(desktop); return 0; }
        catch (System.IO.IOException) { return 1; }
    }
    private static void Run(uint desktop) {
        Message msg;
        PeekMessage(out msg,IntPtr.Zero,0,0,0);
        uint thread=GetCurrentThreadId();
        // The GUI executable communicates only through its inherited pipes.
        var input = new System.IO.StreamReader(Console.OpenStandardInput(), System.Text.Encoding.ASCII, false);
        var output = new System.IO.StreamWriter(Console.OpenStandardOutput(), System.Text.Encoding.ASCII);
        output.AutoFlush = true;
        var reader=new Thread(()=>{
            try {
                string line;
                while((line=input.ReadLine())!=null){
                    var parts=line.Split(' ');
                    uint id;
                    int code;
                    if(parts.Length!=2 || !uint.TryParse(parts[0],out id) || !int.TryParse(parts[1],out code))break;
                    if(!PostThreadMessage(thread,0x8001,new UIntPtr(id),new IntPtr(code)))break;
                }
            } catch (System.IO.IOException) { /* Desktop closed the pipe. */ }
            finally { PostThreadMessage(thread,0x12,UIntPtr.Zero,IntPtr.Zero); }
        });
        reader.IsBackground=true;
        reader.Start();
        output.WriteLine("ready");
        // Cancellation may already be queued when a busy registration is reported.
        var registered = new System.Collections.Generic.HashSet<int>();
        while(GetMessage(out msg,IntPtr.Zero,0,0)>0){
            if(msg.id==0x312){AllowSetForegroundWindow(desktop);output.WriteLine("key "+msg.w);}
            if(msg.id!=0x8001)continue;
            int id=(int)msg.w.ToUInt32();uint code=(uint)msg.l.ToInt32();
            if(code==0){
                if(registered.Remove(id) && !UnregisterHotKey(IntPtr.Zero,id))return;
                output.WriteLine("released "+id);
                continue;
            }
            bool ok=RegisterHotKey(IntPtr.Zero,id,0x4000|(code>>8),code&255);
            if(ok)registered.Add(id);
            output.WriteLine((ok?"ok ":"busy ")+id);
        }
    }
}
