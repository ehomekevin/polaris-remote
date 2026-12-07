param(
  [switch]$Serve
)

# EasyRemote Windows Native Input, DPI, Multi-Display & DPAPI Helper
# Stdin/stdout line-delimited JSON protocol matching EasyRemote platformProvider.mjs
$ErrorActionPreference = 'SilentlyContinue'

Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public static class EasyRemoteWin32 {
  [StructLayout(LayoutKind.Sequential)]
  public struct INPUT {
    public uint type;
    public InputUnion u;
  }
  [StructLayout(LayoutKind.Explicit)]
  public struct InputUnion {
    [FieldOffset(0)] public MOUSEINPUT mi;
    [FieldOffset(0)] public KEYBDINPUT ki;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct MOUSEINPUT {
    public int dx;
    public int dy;
    public uint mouseData;
    public uint dwFlags;
    public uint time;
    public IntPtr dwExtraInfo;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct KEYBDINPUT {
    public ushort wVk;
    public ushort wScan;
    public uint dwFlags;
    public uint time;
    public IntPtr dwExtraInfo;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct RECT {
    public int Left;
    public int Top;
    public int Right;
    public int Bottom;
  }

  public delegate bool MonitorEnumProc(IntPtr hMonitor, IntPtr hdcMonitor, ref RECT lprcMonitor, IntPtr dwData);

  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int nIndex);
  [DllImport("user32.dll")] public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);
  [DllImport("user32.dll")] public static extern bool LockWorkStation();
  [DllImport("user32.dll")] public static extern bool EnumDisplayMonitors(IntPtr hdc, IntPtr lprcClip, MonitorEnumProc lpfnEnum, IntPtr dwData);

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct MONITORINFOEX {
    public int cbSize;
    public RECT rcMonitor;
    public RECT rcWork;
    public uint dwFlags;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string szDevice;
  }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct DEVMODE {
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string dmDeviceName;
    public ushort dmSpecVersion;
    public ushort dmDriverVersion;
    public ushort dmSize;
    public ushort dmDriverExtra;
    public uint dmFields;
    public int dmPositionX;
    public int dmPositionY;
    public uint dmDisplayOrientation;
    public uint dmDisplayFixedOutput;
    public short dmColor;
    public short dmDuplex;
    public short dmYResolution;
    public short dmTTOption;
    public short dmCollate;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string dmFormName;
    public ushort dmLogPixels;
    public uint dmBitsPerPel;
    public uint dmPelsWidth;
    public uint dmPelsHeight;
    public uint dmDisplayFlags;
    public uint dmDisplayFrequency;
    public uint dmICMMethod;
    public uint dmICMIntent;
    public uint dmMediaType;
    public uint dmDitherType;
    public uint dmReserved1;
    public uint dmReserved2;
    public uint dmPanningWidth;
    public uint dmPanningHeight;
  }
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern bool GetMonitorInfo(IntPtr hMonitor, ref MONITORINFOEX lpmi);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern bool EnumDisplaySettings(string deviceName, int modeNum, ref DEVMODE devMode);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int ChangeDisplaySettingsEx(string deviceName, ref DEVMODE devMode, IntPtr hwnd, uint flags, IntPtr lParam);

  // GDI device names (\\.\DISPLAY1 ...) in EnumDisplayMonitors order, the same order GetMonitorRects and the
  // helper's displayIndex use.
  public static List<string> GetMonitorDevices() {
    var names = new List<string>();
    EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, (IntPtr hMon, IntPtr hdc, ref RECT r, IntPtr data) => {
      var mi = new MONITORINFOEX();
      mi.cbSize = Marshal.SizeOf(typeof(MONITORINFOEX));
      names.Add(GetMonitorInfo(hMon, ref mi) ? mi.szDevice : "");
      return true;
    }, IntPtr.Zero);
    return names;
  }

  static string MonitorDevice(int displayIndex) {
    var names = GetMonitorDevices();
    if (names.Count == 0) return null;
    if (displayIndex < 0 || displayIndex >= names.Count) displayIndex = 0;
    return names[displayIndex];
  }

  static DEVMODE NewDevMode() {
    var dm = new DEVMODE();
    dm.dmSize = (ushort)Marshal.SizeOf(typeof(DEVMODE));
    return dm;
  }

  // Desktop modes of one monitor, one entry per resolution (highest refresh rate kept), largest first, with the
  // same 1024x600 floor as the macOS helper. Each entry: width, height, refreshRate, current (0/1).
  public static List<int[]> ListDisplayModes(int displayIndex) {
    var result = new List<int[]>();
    string dev = MonitorDevice(displayIndex);
    if (dev == null) return result;
    var cur = NewDevMode();
    bool hasCur = EnumDisplaySettings(dev, -1, ref cur); // ENUM_CURRENT_SETTINGS
    var best = new Dictionary<long, int[]>();
    for (int i = 0; ; i++) {
      var dm = NewDevMode();
      if (!EnumDisplaySettings(dev, i, ref dm)) break;
      if (dm.dmBitsPerPel < 32 || dm.dmPelsWidth < 1024 || dm.dmPelsHeight < 600) continue;
      long key = ((long)dm.dmPelsWidth << 20) | dm.dmPelsHeight;
      int hz = (int)dm.dmDisplayFrequency;
      int[] prev;
      if (!best.TryGetValue(key, out prev) || hz > prev[2]) best[key] = new int[] { (int)dm.dmPelsWidth, (int)dm.dmPelsHeight, hz, 0 };
    }
    foreach (var m in best.Values) {
      if (hasCur && m[0] == cur.dmPelsWidth && m[1] == cur.dmPelsHeight) m[3] = 1;
      result.Add(m);
    }
    result.Sort((a, b) => a[0] != b[0] ? b[0] - a[0] : b[1] - a[1]);
    return result;
  }

  public static int[] CurrentDisplayMode(int displayIndex) {
    string dev = MonitorDevice(displayIndex);
    var cur = NewDevMode();
    if (dev == null || !EnumDisplaySettings(dev, -1, ref cur)) return null;
    return new int[] { (int)cur.dmPelsWidth, (int)cur.dmPelsHeight, (int)cur.dmDisplayFrequency };
  }

  // Switches the monitor to width x height at the highest refresh rate it offers for that size. Dynamic only
  // (flags 0): nothing is written to the registry, so a reboot or a crash before the session restores the
  // original mode still leaves the user's saved resolution intact. Returns the DISP_CHANGE code (0 = success,
  // -2 = mode not offered).
  public static int SetDisplayMode(int displayIndex, int width, int height) {
    string dev = MonitorDevice(displayIndex);
    if (dev == null) return -1;
    DEVMODE pick = NewDevMode();
    bool found = false;
    for (int i = 0; ; i++) {
      var dm = NewDevMode();
      if (!EnumDisplaySettings(dev, i, ref dm)) break;
      if (dm.dmPelsWidth != width || dm.dmPelsHeight != height || dm.dmBitsPerPel < 32) continue;
      if (!found || dm.dmDisplayFrequency > pick.dmDisplayFrequency) { pick = dm; found = true; }
    }
    if (!found) return -2;
    pick.dmFields = 0x00080000 | 0x00100000 | 0x00400000; // DM_PELSWIDTH | DM_PELSHEIGHT | DM_DISPLAYFREQUENCY
    return ChangeDisplaySettingsEx(dev, ref pick, IntPtr.Zero, 0, IntPtr.Zero);
  }

  public delegate bool WindowEnumProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(WindowEnumProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr hWnd, uint uCmd);
  [DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hWnd, int nIndex);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);

  // Visible, unowned top-level windows with a title and no WS_EX_TOOLWINDOW: the ones a user would call
  // "an app window". Used to spot the window a remotely launched program opens.
  public static List<long> ListAppWindows() {
    var list = new List<long>();
    EnumWindows((IntPtr h, IntPtr p) => {
      if (!IsWindowVisible(h)) return true;
      if (GetWindow(h, 4) != IntPtr.Zero) return true; // GW_OWNER
      if (GetWindowTextLength(h) == 0) return true;
      if ((GetWindowLong(h, -20) & 0x80) != 0) return true; // GWL_EXSTYLE & WS_EX_TOOLWINDOW
      list.Add(h.ToInt64());
      return true;
    }, IntPtr.Zero);
    return list;
  }

  // Windows only lets the process that received the last input event take the foreground. A background
  // helper launching an app for a remote user is not that process, so the new window opens behind the
  // current one (SetForegroundWindow just flashes the taskbar). An empty injected mouse input makes this
  // process the last-input one; attaching to the foreground thread's input queue covers the cases where
  // that is not enough.
  public static bool Activate(IntPtr hWnd) {
    if (!IsWindow(hWnd)) return false;
    if (IsIconic(hWnd)) ShowWindow(hWnd, 9); // SW_RESTORE
    MouseEvent(0x0001, 0, 0, 0);
    if (SetForegroundWindow(hWnd) && GetForegroundWindow() == hWnd) return true;
    uint pid;
    IntPtr fg = GetForegroundWindow();
    uint fgThread = fg == IntPtr.Zero ? 0 : GetWindowThreadProcessId(fg, out pid);
    uint me = GetCurrentThreadId();
    bool attached = fgThread != 0 && fgThread != me && AttachThreadInput(me, fgThread, true);
    try {
      BringWindowToTop(hWnd);
      SetForegroundWindow(hWnd);
    } finally {
      if (attached) AttachThreadInput(me, fgThread, false);
    }
    return GetForegroundWindow() == hWnd;
  }

  public static void InitDpi() {
    try { SetProcessDPIAware(); } catch {}
  }

  public static List<RECT> GetMonitorRects() {
    var rects = new List<RECT>();
    EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, (IntPtr hMon, IntPtr hdc, ref RECT r, IntPtr data) => {
      rects.Add(r);
      return true;
    }, IntPtr.Zero);
    return rects;
  }

  public static void MouseEvent(uint flags, int dx, int dy, uint data) {
    var inp = new INPUT[1];
    inp[0].type = 0;
    inp[0].u.mi.dx = dx;
    inp[0].u.mi.dy = dy;
    inp[0].u.mi.mouseData = data;
    inp[0].u.mi.dwFlags = flags;
    SendInput(1, inp, Marshal.SizeOf(typeof(INPUT)));
  }

  public static void SendVk(ushort vk, bool keyUp) {
    if (vk == 0) return;
    var inp = new INPUT[1];
    inp[0].type = 1;
    inp[0].u.ki.wVk = vk;
    inp[0].u.ki.dwFlags = keyUp ? (uint)0x0002 : (uint)0x0000;
    SendInput(1, inp, Marshal.SizeOf(typeof(INPUT)));
  }

  // KEYEVENTF_UNICODE arrives as WM_KEYDOWN(VK_PACKET), and the character is taken from per-thread state that
  // only holds the latest packet. If the target has not pumped its queue before the next packet lands, the
  // queued packets turn into that later character or vanish ("abc test 123" -> "abc 22222223" in Windows 11
  // Notepad, which is busiest right after a word boundary because of spell check and autocorrect). Measured on
  // a real machine: with no gap almost every run lost characters after a space; waiting after whitespace and
  // punctuation made every run exact. text_input only carries IME commits, touch keyboard text and passwords,
  // so the delay stays short.
  public static void SendUnicode(string text) {
    char prev = '\0';
    foreach (char ch in text) {
      if (prev != '\0' && !char.IsLowSurrogate(ch)) {
        System.Threading.Thread.Sleep(char.IsWhiteSpace(prev) || char.IsPunctuation(prev) ? 120 : 10);
      }
      prev = ch;
      var inp = new INPUT[2];
      inp[0].type = 1;
      inp[0].u.ki.wScan = (ushort)ch;
      inp[0].u.ki.dwFlags = 0x0004;
      inp[1].type = 1;
      inp[1].u.ki.wScan = (ushort)ch;
      inp[1].u.ki.dwFlags = 0x0004 | 0x0002;
      SendInput(2, inp, Marshal.SizeOf(typeof(INPUT)));
    }
  }
}
"@

Add-Type -AssemblyName System.Security -ErrorAction SilentlyContinue
[EasyRemoteWin32]::InitDpi()

$script:AudioMuted = $false

function Get-Displays {
  $rects = [EasyRemoteWin32]::GetMonitorRects()
  $out = @()
  $idx = 0
  foreach ($r in $rects) {
    $w = [Math]::Max(1, $r.Right - $r.Left)
    $h = [Math]::Max(1, $r.Bottom - $r.Top)
    $out += @{
      id = $idx
      x = $r.Left
      y = $r.Top
      width = $w
      height = $h
      primary = ($r.Left -eq 0 -and $r.Top -eq 0)
    }
    $idx++
  }
  if ($out.Count -eq 0) {
    $sw = [Math]::Max(1, [EasyRemoteWin32]::GetSystemMetrics(0))
    $sh = [Math]::Max(1, [EasyRemoteWin32]::GetSystemMetrics(1))
    $out += @{ id = 0; x = 0; y = 0; width = $sw; height = $sh; primary = $true }
  }
  # The leading comma keeps a one-monitor result an array; PowerShell would otherwise unroll it into the bare
  # hashtable, and indexing that hashtable by 0 yields $null, which sends every pointer event to (0,0).
  return ,$out
}

# Monitor layout changes rarely, but every input event needs it: enumerate at most every two seconds.
$script:DisplayCache = $null
$script:DisplayCacheAt = [DateTime]::MinValue
function Get-CachedDisplays {
  $now = [DateTime]::UtcNow
  if ($null -eq $script:DisplayCache -or ($now - $script:DisplayCacheAt).TotalMilliseconds -gt 2000) {
    $script:DisplayCache = Get-Displays
    $script:DisplayCacheAt = $now
  }
  return ,$script:DisplayCache
}

# Wheel deltas arrive as pixels (positive = towards the top/left, as the controller negates DOM deltas). Windows
# expects WHEEL_DELTA units (120 per notch, about 100 pixels) packed into the unsigned mouseData field.
function ConvertTo-WheelData {
  param([double]$Pixels)
  $units = [int][Math]::Round($Pixels * 1.2)
  return [BitConverter]::ToUInt32([BitConverter]::GetBytes([int32]$units), 0)
}

function Get-TargetDisplayBounds {
  param([int]$DisplayIndex = 0)
  $displays = Get-CachedDisplays
  if ($DisplayIndex -ge 0 -and $DisplayIndex -lt $displays.Count) {
    return $displays[$DisplayIndex]
  }
  return $displays[0]
}

function Resolve-VkCode {
  param([string]$Code, [string]$Key)
  if ($Code -match '^Key([A-Z])$') { return [uint16][char]$Matches[1] }
  if ($Code -match '^Digit([0-9])$') { return [uint16][char]$Matches[1] }
  if ($Code -match '^Numpad([0-9])$') { return [uint16](0x60 + [int]$Matches[1]) }
  if ($Code -match '^F([1-9]|1[0-2])$') { return [uint16](0x70 + [int]$Matches[1] - 1) }
  $map = @{
    'Enter' = 0x0D; 'NumpadEnter' = 0x0D; 'Backspace' = 0x08; 'Tab' = 0x09; 'Escape' = 0x1B
    'Space' = 0x20; 'Delete' = 0x2E; 'Insert' = 0x2D; 'Home' = 0x24; 'End' = 0x23
    'PageUp' = 0x21; 'PageDown' = 0x22; 'ArrowLeft' = 0x25; 'ArrowUp' = 0x26; 'ArrowRight' = 0x27; 'ArrowDown' = 0x28
    'ShiftLeft' = 0xA0; 'ShiftRight' = 0xA1; 'ControlLeft' = 0xA2; 'ControlRight' = 0xA3
    'AltLeft' = 0xA4; 'AltRight' = 0xA5; 'MetaLeft' = 0x5B; 'MetaRight' = 0x5C
    'Minus' = 0xBD; 'Equal' = 0xBB; 'BracketLeft' = 0xDB; 'BracketRight' = 0xDD; 'Backslash' = 0xDC
    'Semicolon' = 0xBA; 'Quote' = 0xDE; 'Comma' = 0xBC; 'Period' = 0xBE; 'Slash' = 0xBF; 'Backquote' = 0xC0
    'NumpadAdd' = 0x6B; 'NumpadSubtract' = 0x6D; 'NumpadMultiply' = 0x6A; 'NumpadDivide' = 0x6F; 'NumpadDecimal' = 0x6E
  }
  if ($Code -and $map.ContainsKey($Code)) { return [uint16]$map[$Code] }
  if ($Key -and $Key.Length -eq 1) {
    $c = [char]$Key.ToUpper()
    if (($c -ge 'A' -and $c -le 'Z') -or ($c -ge '0' -and $c -le '9')) { return [uint16]$c }
  }
  return [uint16]0
}

# Modifier state follows the `modifiers` list each key event carries, as on macOS where it becomes the event flags.
# The controller maps modifiers per target OS (a Mac's Command arrives as ctrl by default) but sends the modifier
# key itself with its own code: injecting that code would turn Command into the Windows key, so Cmd+C became Win+C.
# Held modifiers stay down between key events so Ctrl+click and Shift+drag work, and are released on exit.
$script:ModifierVk = [ordered]@{ ctrl = 0xA2; alt = 0xA4; shift = 0xA0; meta = 0x5B }
$script:HeldModifiers = @{}
function ConvertTo-ModifierName {
  param([string]$Name)
  switch ($Name.ToLowerInvariant()) {
    { $_ -in 'ctrl', 'control' } { return 'ctrl' }
    { $_ -in 'alt', 'option' } { return 'alt' }
    'shift' { return 'shift' }
    { $_ -in 'meta', 'command', 'cmd', 'win', 'super' } { return 'meta' }
  }
  return ''
}
function Sync-Modifiers {
  param($Wanted)
  $want = @{}
  foreach ($m in @($Wanted)) {
    $n = ConvertTo-ModifierName -Name ([string]$m)
    if ($n) { $want[$n] = $true }
  }
  foreach ($n in $script:ModifierVk.Keys) {
    $vk = [uint16]$script:ModifierVk[$n]
    if ($want.ContainsKey($n) -and -not $script:HeldModifiers.ContainsKey($n)) {
      [EasyRemoteWin32]::SendVk($vk, $false)
      $script:HeldModifiers[$n] = $true
    } elseif (-not $want.ContainsKey($n) -and $script:HeldModifiers.ContainsKey($n)) {
      [EasyRemoteWin32]::SendVk($vk, $true)
      $script:HeldModifiers.Remove($n)
    }
  }
}

# Node writes and reads the pipes as UTF-8, but Windows PowerShell 5.1 decodes stdin and encodes stdout with
# the OEM code page (936 on Chinese Windows), which turned typed Chinese into mojibake. Read stdin through an
# explicit UTF-8 reader and switch the output encoding before the first reply.
$utf8 = New-Object System.Text.UTF8Encoding $false
try { [Console]::OutputEncoding = $utf8 } catch {}
$OutputEncoding = $utf8
$stdin = New-Object System.IO.StreamReader([Console]::OpenStandardInput(), $utf8)

while ($true) {
  $line = $stdin.ReadLine()
  if ($null -eq $line) {
    Sync-Modifiers -Wanted @()
    break
  }
  if ([string]::IsNullOrWhiteSpace($line)) { continue }
  try {
    $cmd = $line | ConvertFrom-Json
    $type = $cmd.type
    $dIdx = if ($null -ne $cmd.displayIndex) { [int]$cmd.displayIndex } else { 0 }
    $bounds = Get-TargetDisplayBounds -DisplayIndex $dIdx
    $sw = $bounds.width
    $sh = $bounds.height

    switch ($type) {
      'ping' {
        $allDisplays = Get-CachedDisplays
        @{
          ok = $true
          trusted = $true
          platform = 'win32'
          serveMode = [bool]$Serve
          screen = @{ width = $sw; height = $sh }
          displays = $allDisplays
        } | ConvertTo-Json -Compress -Depth 4
      }
      'mouse_move' {
        $px = [int][Math]::Round($bounds.x + [double]$cmd.nx * $sw)
        $py = [int][Math]::Round($bounds.y + [double]$cmd.ny * $sh)
        [EasyRemoteWin32]::SetCursorPos($px, $py) | Out-Null
        @{ ok = $true; trusted = $true } | ConvertTo-Json -Compress
      }
      'mouse_move_relative' {
        [EasyRemoteWin32]::MouseEvent(0x0001, [int]$cmd.dx, [int]$cmd.dy, 0)
        @{ ok = $true; trusted = $true } | ConvertTo-Json -Compress
      }
      'mouse_down' {
        $px = [int][Math]::Round($bounds.x + [double]$cmd.nx * $sw)
        $py = [int][Math]::Round($bounds.y + [double]$cmd.ny * $sh)
        [EasyRemoteWin32]::SetCursorPos($px, $py) | Out-Null
        if ($cmd.button -eq 'back') {
          [EasyRemoteWin32]::MouseEvent(0x0080, 0, 0, 0x0001)
        } elseif ($cmd.button -eq 'forward') {
          [EasyRemoteWin32]::MouseEvent(0x0080, 0, 0, 0x0002)
        } else {
          $flag = if ($cmd.button -eq 'right') { 0x0008 } elseif ($cmd.button -eq 'middle') { 0x0020 } else { 0x0002 }
          [EasyRemoteWin32]::MouseEvent($flag, 0, 0, 0)
        }
        @{ ok = $true; trusted = $true } | ConvertTo-Json -Compress
      }
      'mouse_up' {
        if ($cmd.button -eq 'back') {
          [EasyRemoteWin32]::MouseEvent(0x0100, 0, 0, 0x0001)
        } elseif ($cmd.button -eq 'forward') {
          [EasyRemoteWin32]::MouseEvent(0x0100, 0, 0, 0x0002)
        } else {
          $flag = if ($cmd.button -eq 'right') { 0x0010 } elseif ($cmd.button -eq 'middle') { 0x0040 } else { 0x0004 }
          [EasyRemoteWin32]::MouseEvent($flag, 0, 0, 0)
        }
        @{ ok = $true; trusted = $true } | ConvertTo-Json -Compress
      }
      'mouse_wheel' {
        $dy = if ($null -ne $cmd.dy) { [int]$cmd.dy } else { 0 }
        $dx = if ($null -ne $cmd.dx) { [int]$cmd.dx } else { 0 }
        if ($dy -ne 0) {
          [EasyRemoteWin32]::MouseEvent(0x0800, 0, 0, (ConvertTo-WheelData -Pixels $dy))
        }
        if ($dx -ne 0) {
          # HWHEEL is positive towards the right, the opposite of the incoming horizontal sign.
          [EasyRemoteWin32]::MouseEvent(0x01000, 0, 0, (ConvertTo-WheelData -Pixels (-$dx)))
        }
        @{ ok = $true; trusted = $true } | ConvertTo-Json -Compress
      }
      'text_input' {
        [EasyRemoteWin32]::SendUnicode([string]$cmd.text)
        @{ ok = $true; trusted = $true } | ConvertTo-Json -Compress
      }
      'key_event' {
        Sync-Modifiers -Wanted $cmd.modifiers
        $code = [string]$cmd.code
        if ($code -match '^(Shift|Control|Alt|Meta|OS)(Left|Right)$') {
          # The modifier's own press or release was applied by Sync-Modifiers from the mapped modifiers list.
          @{ ok = $true; trusted = $true; modifierSync = $true } | ConvertTo-Json -Compress
          break
        }
        $vk = Resolve-VkCode -Code $code -Key ([string]$cmd.key)
        $isUp = ($cmd.action -eq 'up')
        if ($vk -ne 0) { [EasyRemoteWin32]::SendVk($vk, $isUp) }
        @{ ok = ($vk -ne 0); trusted = $true; vk = $vk } | ConvertTo-Json -Compress
      }
      'shortcut' {
        $combo = [string]$cmd.combo
        if ($combo -eq 'LockScreen') {
          [EasyRemoteWin32]::LockWorkStation() | Out-Null
        } elseif ($combo -eq 'Win+D') {
          [EasyRemoteWin32]::SendVk(0x5B, $false); [EasyRemoteWin32]::SendVk(0x44, $false)
          [EasyRemoteWin32]::SendVk(0x44, $true); [EasyRemoteWin32]::SendVk(0x5B, $true)
        } elseif ($combo -eq 'Alt+Tab') {
          [EasyRemoteWin32]::SendVk(0x12, $false); [EasyRemoteWin32]::SendVk(0x09, $false)
          [EasyRemoteWin32]::SendVk(0x09, $true); [EasyRemoteWin32]::SendVk(0x12, $true)
        }
        @{ ok = $true; trusted = $true; combo = $combo } | ConvertTo-Json -Compress
      }
      'set_audio_mute' {
        $targetMute = [bool]$cmd.muted
        if ($targetMute -ne $script:AudioMuted) {
          [EasyRemoteWin32]::SendVk(0xAD, $false)
          [EasyRemoteWin32]::SendVk(0xAD, $true)
          $script:AudioMuted = $targetMute
        }
        @{ ok = $true; muted = $script:AudioMuted } | ConvertTo-Json -Compress
      }
      'get_audio_state' {
        @{ ok = $true; muted = $script:AudioMuted } | ConvertTo-Json -Compress
      }
      'dpapi_protect' {
        $rawBytes = [System.Text.Encoding]::UTF8.GetBytes([string]$cmd.text)
        $enc = [System.Security.Cryptography.ProtectedData]::Protect(
          $rawBytes,
          $null,
          [System.Security.Cryptography.DataProtectionScope]::CurrentUser
        )
        @{ ok = $true; cipherBase64 = [Convert]::ToBase64String($enc) } | ConvertTo-Json -Compress
      }
      'dpapi_unprotect' {
        $encBytes = [Convert]::FromBase64String([string]$cmd.cipherBase64)
        $plain = [System.Security.Cryptography.ProtectedData]::Unprotect(
          $encBytes,
          $null,
          [System.Security.Cryptography.DataProtectionScope]::CurrentUser
        )
        @{ ok = $true; text = [System.Text.Encoding]::UTF8.GetString($plain) } | ConvertTo-Json -Compress
      }
      'list_display_modes' {
        $idx = if ($null -ne $cmd.displayIndex) { [int]$cmd.displayIndex } else { 0 }
        $cur = [EasyRemoteWin32]::CurrentDisplayMode($idx)
        $modes = @([EasyRemoteWin32]::ListDisplayModes($idx) | ForEach-Object {
          @{ width = $_[0]; height = $_[1]; refreshRate = $_[2]; hidpi = $false; current = ($_[3] -eq 1) }
        })
        $current = if ($cur) { @{ width = $cur[0]; height = $cur[1]; refreshRate = $cur[2] } } else { $null }
        @{ ok = $true; trusted = $true; current = $current; modes = $modes } | ConvertTo-Json -Compress -Depth 4
      }
      'set_display_mode' {
        if ($null -eq $cmd.width -or $null -eq $cmd.height) {
          @{ ok = $false; error = 'missing_width_or_height' } | ConvertTo-Json -Compress
          break
        }
        $idx = if ($null -ne $cmd.displayIndex) { [int]$cmd.displayIndex } else { 0 }
        $code = [EasyRemoteWin32]::SetDisplayMode($idx, [int]$cmd.width, [int]$cmd.height)
        @{ ok = ($code -eq 0); width = [int]$cmd.width; height = [int]$cmd.height; code = $code; trusted = $true } | ConvertTo-Json -Compress
      }
      'list_app_windows' {
        $hwnds = @([EasyRemoteWin32]::ListAppWindows() | ForEach-Object { [string]$_ })
        @{ ok = $true; windows = $hwnds } | ConvertTo-Json -Compress
      }
      'activate_window' {
        $h = [IntPtr][long]$cmd.hwnd
        $done = [EasyRemoteWin32]::Activate($h)
        @{ ok = $done; foreground = [string][EasyRemoteWin32]::GetForegroundWindow().ToInt64() } | ConvertTo-Json -Compress
      }
      'lock_screen' {
        [EasyRemoteWin32]::LockWorkStation() | Out-Null
        @{ ok = $true } | ConvertTo-Json -Compress
      }
      default {
        @{ ok = $true; handled = $false; type = $type } | ConvertTo-Json -Compress
      }
    }
  } catch {
    @{ ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress
  }
}
