// Starts an agent so that every process it starts can be stopped with it. Killing the agent alone
// is not enough: an agent with a shell can leave a script running in the background
// (`nohup node scan.mjs &`), and after a timeout that script goes on reading the chain and holding
// its folder open for hours.
//
// Elsewhere the agent runs in its own process group, and the group is killed. Windows has no such
// group that a parent's exit or a `nohup` cannot escape, and Git Bash starts programs through
// short-lived processes, so a background job's parent is often gone before anything can see it.
// So on Windows a small launcher puts itself in a job object that kills its members when it
// closes, then starts the agent, which inherits the job, as does everything the agent starts. The
// launcher passes on its stdin, stdout and exit code, and exits when the agent does; the job closes
// with it and takes the leftovers along. Killing the launcher closes the job too.
import { spawn } from "node:child_process"

const WINDOWS = process.platform === "win32"

const LAUNCHER = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class Job {
  [StructLayout(LayoutKind.Sequential)] struct Basic { public long a, b; public uint Flags; public UIntPtr c, d; public uint e; public UIntPtr f; public uint g, h; }
  [StructLayout(LayoutKind.Sequential)] struct Io { public ulong a, b, c, d, e, f; }
  [StructLayout(LayoutKind.Sequential)] struct Extended { public Basic Basic; public Io Io; public UIntPtr a, b, c, d; }
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateJobObject(IntPtr attributes, string name);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int kind, ref Extended info, int size);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  public static IntPtr Handle;
  public static void Enter() {
    Handle = CreateJobObject(IntPtr.Zero, null);
    var info = new Extended();
    info.Basic.Flags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    if (!SetInformationJobObject(Handle, 9, ref info, Marshal.SizeOf(typeof(Extended)))) throw new Exception("SetInformationJobObject: " + Marshal.GetLastWin32Error());
    if (!AssignProcessToJobObject(Handle, GetCurrentProcess())) throw new Exception("AssignProcessToJobObject: " + Marshal.GetLastWin32Error());
  }
}
'@
[Job]::Enter()
$start = New-Object System.Diagnostics.ProcessStartInfo
$start.FileName = $env:TRACKED_FILE
$start.Arguments = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:TRACKED_ARGS))
$start.UseShellExecute = $false
$agent = [System.Diagnostics.Process]::Start($start)
$agent.WaitForExit()
exit $agent.ExitCode
`

/** Quotes one argument the way Windows programs split their command line. */
function quote(arg) {
  if (arg !== "" && !/[\s"]/.test(arg)) return arg
  return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`
}

/**
 * Starts `command` so that `stop()` ends it and everything it started. The launcher on Windows
 * ends the leftovers by itself when the agent exits; `stop()` is for a timeout.
 */
export function spawnTracked(command, args, options) {
  if (!WINDOWS) {
    const child = spawn(command, args, { ...options, detached: true })
    const stop = () => {
      try {
        process.kill(-child.pid, "SIGKILL")
      } catch {}
    }
    child.on("close", stop)
    return { child, stop }
  }
  const env = {
    ...options.env,
    TRACKED_FILE: command,
    TRACKED_ARGS: Buffer.from(args.map(quote).join(" ")).toString("base64"),
  }
  const launcher = Buffer.from(LAUNCHER, "utf16le").toString("base64")
  const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", launcher], {
    ...options,
    env,
  })
  // Killing the launcher closes its job, which ends every process in it.
  return { child, stop: () => child.kill() }
}
