using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Security.Principal;
using System.Text.RegularExpressions;
using System.Threading;

// A scheduled GUI process owns one Supervisor. No shell or Desktop session is required.
internal static class NodeLauncher
{
    private static int Main(string[] args)
    {
        try
        {
            Guid instance;
            if (args.Length != 4 || !Guid.TryParseExact(args[2], "D", out instance) ||
                !Regex.IsMatch(args[3], @"\Anode-v[0-9]+\.[0-9]+\.[0-9]+-win-x64\z")) return 1;
            using (var identity = WindowsIdentity.GetCurrent())
            {
                // A different account at the UAC dialog must not cause automatic retries.
                if (identity.User.Value != args[1]) return 0;
                if (args[0] == "RunAs") return RequestElevation(args);
                if (args[0] == "Elevated")
                {
                    if (!new WindowsPrincipal(identity).IsInRole(WindowsBuiltInRole.Administrator)) return 0;
                }
                else if (args[0] != "Standard") return 1;
                return Supervise(args[1], instance.ToString("D"), args[3]);
            }
        }
        catch (Exception) { return 1; }
    }

    private static int RequestElevation(string[] args)
    {
        var start = new ProcessStartInfo {
            FileName = typeof(NodeLauncher).Assembly.Location,
            Arguments = "Elevated " + args[1] + " " + args[2] + " " + args[3],
            WorkingDirectory = Environment.SystemDirectory,
            UseShellExecute = true, Verb = "runas"
        };
        try
        {
            using (var child = Process.Start(start))
            {
                child.WaitForExit();
                return child.ExitCode;
            }
        }
        catch (Win32Exception) { return 0; } // No automatic UAC retries on rejection.
    }

    private static int Supervise(string sid, string id, string runtime)
    {
        var root = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData),
                                "MyAgentRoam-" + sid, "Nodes");
        var dir = Path.Combine(root, "instances", id);
        var entry = Path.Combine(dir, @"installation\node_modules\@myagentroam\node\dist\main.js");
        var config = Path.Combine(dir, "mar-node.json");
        var start = new ProcessStartInfo {
            FileName = Path.Combine(root, runtime, "node.exe"),
            Arguments = "\"" + entry + "\" supervise --private-runtime --config \"" + config + "\"",
            WorkingDirectory = dir, UseShellExecute = false, CreateNoWindow = true
        };
        start.EnvironmentVariables["PLAYWRIGHT_BROWSERS_PATH"] = Path.Combine(root, "browsers");
        using (var child = Process.Start(start))
        {
            if (child.WaitForExit(500)) return child.ExitCode;
            try
            {
                using (var ready = EventWaitHandle.OpenExisting(@"Local\MAR-Launch-" + sid + "-" + id))
                    ready.Set();
            }
            catch (WaitHandleCannotBeOpenedException) { } // Sign-in launch without Desktop.
            child.WaitForExit();
            return child.ExitCode;
        }
    }
}
