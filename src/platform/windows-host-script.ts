/** Child-process env var holding the path of the host script. */
export const WINDOWS_HOST_ENV = 'PSMCP_HOST';

/** Reads the script as text: `-File` is refused under the default execution policy. */
export const WINDOWS_HOST_ARGS = [
  '-NoProfile',
  '-NonInteractive',
  '-Command',
  `. ([scriptblock]::Create([IO.File]::ReadAllText($env:${WINDOWS_HOST_ENV})))`,
];

/**
 * Lists and closes windows of the Photoshop process. Texts are read with
 * SendMessageTimeout, since GetWindowText does not read controls of another process.
 */
const WINDOW_CLASS = `
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public static class PsmcpWindows {
  delegate bool Visit(IntPtr window, IntPtr state);
  [DllImport("user32.dll")] static extern bool EnumWindows(Visit visit, IntPtr state);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr parent, Visit visit, IntPtr state);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr window);
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr window, uint relation);
  [DllImport("user32.dll")] static extern bool IsChild(IntPtr parent, IntPtr window);
  [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr window, int index);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr window, StringBuilder name, int size);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr SendMessageTimeout(IntPtr window, uint message, IntPtr size, StringBuilder text, uint flags, uint timeout, out IntPtr result);
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr window, uint message, IntPtr w, IntPtr l);

  static uint ProcessOf(IntPtr window) {
    uint pid = 0;
    if (window != IntPtr.Zero) GetWindowThreadProcessId(window, out pid);
    return pid;
  }

  static string NameOf(uint pid) {
    try { return System.Diagnostics.Process.GetProcessById((int)pid).ProcessName; } catch { return ""; }
  }

  static string Describe(string kind, IntPtr window) {
    StringBuilder name = new StringBuilder(256);
    GetClassName(window, name, name.Capacity);
    StringBuilder text = new StringBuilder(1024);
    IntPtr result;
    SendMessageTimeout(window, 0x000D, (IntPtr)text.Capacity, text, 2, 200, out result);
    string clean = text.ToString().Replace('\\t', ' ').Replace('\\r', ' ').Replace('\\n', ' ');
    return kind + "\\t" + window.ToInt64() + "\\t" + name + "\\t" + (GetWindowLong(window, -16) & 0x1F)
      + "\\t" + (IsWindowEnabled(window) ? 1 : 0) + "\\t" + clean;
  }

  public static string List(uint pid) {
    List<string> lines = new List<string>();
    EnumWindows(delegate(IntPtr window, IntPtr state) {
      if (!IsWindowVisible(window)) return true;
      // Adobe's sign-in and billing windows come from another program and are owned by Photoshop.
      uint process = ProcessOf(window);
      if (process != pid && ProcessOf(GetWindow(window, 4)) != pid) return true;
      string line = Describe("W", window);
      lines.Add(line);
      if (process != pid) lines.Add("P\\t" + NameOf(process));
      // The main window has hundreds of controls and none of them matter here.
      if (line.Split('\\t')[2] == "Photoshop") return true;
      int left = 60;
      EnumChildWindows(window, delegate(IntPtr child, IntPtr childState) {
        if (IsWindowVisible(child)) lines.Add(Describe("C", child));
        return --left > 0;
      }, IntPtr.Zero);
      return true;
    }, IntPtr.Zero);
    return string.Join("\\n", lines.ToArray());
  }

  public static bool Close(IntPtr window) {
    return IsWindowVisible(window) && PostMessage(window, 0x0010, IntPtr.Zero, IntPtr.Zero);
  }

  public static bool Click(IntPtr dialog, IntPtr button) {
    return IsWindowVisible(dialog) && IsChild(dialog, button) && PostMessage(button, 0x00F5, IntPtr.Zero, IntPtr.Zero);
  }
}
`;

/**
 * PowerShell loop that runs scripts in Photoshop without starting a process for each.
 *
 * Request line: `<id> <command> <base64 argument>...`
 * Reply line: `<id> <status> <base64 text>`
 *
 * Base64 keeps both pipes ASCII, whatever the console code page is. The Photoshop
 * object is released after every script: a kept reference would stop Photoshop from
 * closing.
 */
export function buildWindowsHostScript(): string {
  return `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$utf8 = New-Object Text.UTF8Encoding($false)
$stdin = New-Object IO.StreamReader([Console]::OpenStandardInput(), $utf8)
$stdout = New-Object IO.StreamWriter([Console]::OpenStandardOutput(), (New-Object Text.ASCIIEncoding))
$stdout.AutoFlush = $true

function Reply($id, $status, $text) {
  $stdout.WriteLine("$id $status " + [Convert]::ToBase64String($utf8.GetBytes([string]$text)))
}

function Innermost($exception) {
  while ($exception.InnerException) { $exception = $exception.InnerException }
  return $exception
}

function Hex($exception) { return '0x{0:X8}' -f $exception.HResult }

function ErrorText($exception) {
  # Without a description .NET words the code itself, in the language of Windows.
  if (-not $exception.Message -or $exception.Message -match 'HRESULT') { return 'COM error ' + (Hex $exception) }
  return $exception.Message
}

function Connect($progIds) {
  $first = ''
  foreach ($progId in $progIds) {
    try { return New-Object -ComObject $progId } catch {
      if (-not $first) { $first = ErrorText (Innermost $_.Exception) }
    }
  }
  throw ('Failed to connect to Photoshop (COM: ' + ($progIds -join ', ') + ') - ' + $first)
}

function RunScript($id, $progIds, $code) {
  $app = $null
  try {
    $app = Connect $progIds
    Reply $id 'started' ''
    $result = $app.DoJavaScript($code)
    Reply $id 'ok' $result
  } catch {
    $exception = Innermost $_.Exception
    $hex = Hex $exception
    if ($hex -eq '0x8001010A' -or $hex -eq '0x80010001') { Reply $id 'busy' $hex }
    else { Reply $id 'error' (ErrorText $exception) }
  } finally {
    if ($app) { [void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($app) }
  }
}

function LoadWindows {
  if (-not ('PsmcpWindows' -as [type])) {
    Add-Type -TypeDefinition @'
${WINDOW_CLASS}
'@
  }
}

Reply 0 'ready' ''
while ($null -ne ($line = $stdin.ReadLine())) {
  $parts = $line.Split(' ')
  $id = $parts[0]
  try {
    $words = @($parts | Select-Object -Skip 2 | ForEach-Object { $utf8.GetString([Convert]::FromBase64String($_)) })
    if ($parts[1] -eq 'run') { RunScript $id $words[0].Split(',') $words[1] }
    elseif ($parts[1] -eq 'windows') {
      LoadWindows
      Reply $id 'ok' ((@(Get-Process -Name Photoshop -ErrorAction SilentlyContinue) | ForEach-Object { [PsmcpWindows]::List([uint32]$_.Id) }) -join "\`n")
    }
    elseif ($parts[1] -eq 'close') {
      LoadWindows
      Reply $id 'ok' ([PsmcpWindows]::Close([IntPtr][int64]$words[0]))
    }
    elseif ($parts[1] -eq 'click') {
      LoadWindows
      Reply $id 'ok' ([PsmcpWindows]::Click([IntPtr][int64]$words[0], [IntPtr][int64]$words[1]))
    }
    else { Reply $id 'error' 'Unknown command' }
  } catch { Reply $id 'error' (ErrorText (Innermost $_.Exception)) }
}
`.trim();
}
