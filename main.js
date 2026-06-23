const { app, BrowserWindow, ipcMain, powerSaveBlocker } = require('electron');
const { spawn, exec } = require('child_process');
const fs     = require('fs');
const path   = require('path');
const os     = require('os');
const crypto = require('crypto');

const logFile = path.join(os.tmpdir(), 'btm_crash.log');
function log(msg) {
  try { fs.appendFileSync(logFile, `[${new Date().toISOString()}] ${msg}\n`); } catch(e) {}
}

log('--- APP STARTING (v3.2 Win32 + UTF8 BOM Fix) ---');

process.on('uncaughtException',  (err) => log('UNCAUGHT: ' + err.stack));
process.on('unhandledRejection', (r)   => log('REJECTION: ' + String(r)));

app.disableHardwareAcceleration();
app.commandLine.appendSwitch('disable-gpu');
app.commandLine.appendSwitch('disable-software-rasterizer');
app.commandLine.appendSwitch('no-sandbox');
app.commandLine.appendSwitch('disable-gpu-sandbox');

let mainWindow;

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1160,
    height: 740,
    autoHideMenuBar: true,
    backgroundColor: '#1a1a1e',
    webPreferences: {
      nodeIntegration:  true,
      contextIsolation: false
    }
  });

  mainWindow.loadFile('index.html').catch(e => log('LOAD ERR: ' + e));
}

app.whenReady().then(() => {
  createWindow();
  try { powerSaveBlocker.start('prevent-app-suspension'); } catch(e) {}
  compileNativeScanner();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

ipcMain.handle('get-hwid', async () => {
  return crypto.createHash('sha256').update(os.hostname()).digest('hex').substring(0, 20).toUpperCase();
});

// ─── UTILS ─────────────────────────────────────────────
const sysRoot = process.env.SystemRoot || 'C:\\Windows';
const psPath = path.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

// ─── NATIVE C# SCANNER (EnumWindows + UIA) ──────────────────────────────────
let scannerExePath = null;
let focuserExePath = null;
let nativeCompileFailed = false;

function compileNativeScanner() {
  const csCode = `
using System;
using System.Runtime.InteropServices;
using System.Text;
using System.Diagnostics;
using System.Windows.Automation;

class TabScanner {
    delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
    
    [DllImport("user32.dll")]
    static extern bool EnumWindows(EnumWindowsProc enumProc, IntPtr lParam);
    
    [DllImport("user32.dll")]
    static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
    
    [DllImport("user32.dll")]
    static extern bool IsWindowVisible(IntPtr hWnd);

    static int foundTabs = 0;

    static void FindTabs(AutomationElement element, int depth, string browser) {
        if (depth > 7 || element == null) return;
        
        AutomationElement child = null;
        try { child = TreeWalker.RawViewWalker.GetFirstChild(element); } catch { return; }
        
        while (child != null) {
            try {
                int controlType = child.Current.ControlType.Id;
                
                // 50018 = TabItem, 50030 = Document
                if (controlType == ControlType.TabItem.Id) {
                    string title = child.Current.Name;
                    if (!string.IsNullOrWhiteSpace(title) && title != "Yeni Sekme" && title != "New Tab") {
                        string[] removes = { " - Google Chrome", " - Microsoft Edge", " - Brave", " - Mozilla Firefox", " - Opera GX", " - Opera", " - Vivaldi" };
                        foreach (string r in removes) title = title.Replace(r, "");
                        Console.WriteLine("TAB:" + browser + "|||" + title.Trim());
                        foundTabs++;
                    }
                } else if (controlType != ControlType.Document.Id && controlType != ControlType.Pane.Id) {
                    // Skip Document to avoid scanning the entire HTML DOM (prevents freezing).
                    // In some browsers like Chrome, tabs are usually in Group, Custom, or Tab controls.
                    // Wait, Pane might contain tabs in some browsers, but let's allow Pane but stop if depth is too much.
                    FindTabs(child, depth + 1, browser);
                } else if (controlType == ControlType.Pane.Id) {
                    FindTabs(child, depth + 1, browser);
                }
            } catch {}
            
            try { child = TreeWalker.RawViewWalker.GetNextSibling(child); } catch { child = null; }
        }
    }

    static bool EnumTheWindows(IntPtr hWnd, IntPtr lParam) {
        if (!IsWindowVisible(hWnd)) return true;
        
        uint processId;
        GetWindowThreadProcessId(hWnd, out processId);
        
        try {
            Process p = Process.GetProcessById((int)processId);
            string pName = p.ProcessName.ToLower();
            
            string browser = "";
            if (pName.Contains("msedge") || pName.Contains("edge")) browser = "Edge";
            else if (pName.Contains("chrome")) browser = "Chrome";
            else if (pName.Contains("brave")) browser = "Brave";
            else if (pName.Contains("firefox")) browser = "Firefox";
            else if (pName.Contains("opera")) browser = "Opera";
            
            if (browser != "") {
                try {
                    AutomationElement windowElement = AutomationElement.FromHandle(hWnd);
                    int startCount = foundTabs;
                    FindTabs(windowElement, 0, browser);
                    
                    // Fallback to main window title if UI Automation finds nothing
                    if (foundTabs == startCount) {
                        string title = windowElement.Current.Name;
                        if (!string.IsNullOrWhiteSpace(title)) {
                            string[] removes = { " - Google Chrome", " - Microsoft Edge", " - Brave", " - Mozilla Firefox", " - Opera GX", " - Opera", " - Vivaldi" };
                            foreach (string r in removes) title = title.Replace(r, "");
                            Console.WriteLine("TAB:" + browser + "|||" + title.Trim());
                        }
                    }
                } catch {}
            }
        } catch {}
        
        return true;
    }

    static void Main() {
        Console.OutputEncoding = new UTF8Encoding(false);
        EnumWindows(EnumTheWindows, IntPtr.Zero);
    }
}
  `;

  const workDir = os.tmpdir();
  const csFile = path.join(workDir, 'btm_scanner_uia.cs');
  const exeFile = path.join(workDir, 'btm_scanner_uia.exe');

  try {
    fs.writeFileSync(csFile, csCode, 'utf8');
    log('Wrote UIA C# source file.');
  } catch (e) {
    log('Failed to write CS file: ' + e.message);
    nativeCompileFailed = true;
    return;
  }

  const frameworkDirs = [
    path.join(sysRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319'),
    path.join(sysRoot, 'Microsoft.NET', 'Framework', 'v4.0.30319')
  ];

  let cscExe = null;
  let wpfDir = null;
  for (const fd of frameworkDirs) {
    const cPath = path.join(fd, 'csc.exe');
    const wpfPath = path.join(fd, 'WPF');
    if (fs.existsSync(cPath) && fs.existsSync(wpfPath)) {
      cscExe = cPath;
      wpfDir = wpfPath;
      break;
    }
  }

  if (!cscExe || !wpfDir) {
    log('WARNING: Could not find csc.exe or WPF dir. Falling back to PowerShell.');
    nativeCompileFailed = true;
    return;
  }

  const uiaClient = path.join(wpfDir, 'UIAutomationClient.dll');
  const uiaTypes = path.join(wpfDir, 'UIAutomationTypes.dll');

  log('Compiling UIA C# scanner using ' + cscExe);
  exec(`"${cscExe}" /out:"${exeFile}" /r:"${uiaClient}" /r:"${uiaTypes}" "${csFile}"`, (err, stdout, stderr) => {
    if (err) {
      log('UIA C# Compilation failed: ' + err.message + ' | ' + stdout + ' | ' + stderr);
      nativeCompileFailed = true;
    } else {
      log('UIA C# Scanner successfully compiled to: ' + exeFile);
      scannerExePath = exeFile;
      compileFocuser(cscExe, uiaClient, uiaTypes);
    }
  });
}

function compileFocuser(cscExe, uiaClient, uiaTypes) {
    const csCode = `
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Windows.Automation;
using System.Threading;

class TabFocuser {
    delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
    
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumWindowsProc enumProc, IntPtr lParam);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
    const int SW_RESTORE = 9;

    static bool found = false;
    static string targetBrowser = "";
    static string targetTitle = "";

    static void FindAndSelectTab(AutomationElement element, int depth) {
        if (depth > 7 || element == null || found) return;
        AutomationElement child = null;
        try { child = TreeWalker.RawViewWalker.GetFirstChild(element); } catch { return; }
        
        while (child != null && !found) {
            try {
                int controlType = child.Current.ControlType.Id;
                if (controlType == ControlType.TabItem.Id) {
                    string title = child.Current.Name;
                    if (title != null && title.Contains(targetTitle)) {
                        try {
                            SelectionItemPattern sel = child.GetCurrentPattern(SelectionItemPattern.Pattern) as SelectionItemPattern;
                            if (sel != null) sel.Select();
                        } catch {
                            try {
                                InvokePattern inv = child.GetCurrentPattern(InvokePattern.Pattern) as InvokePattern;
                                if (inv != null) inv.Invoke();
                            } catch {}
                        }
                        found = true;
                        return;
                    }
                } else if (controlType != ControlType.Document.Id && controlType != ControlType.Pane.Id) {
                    FindAndSelectTab(child, depth + 1);
                } else if (controlType == ControlType.Pane.Id) {
                    FindAndSelectTab(child, depth + 1);
                }
            } catch {}
            try { child = TreeWalker.RawViewWalker.GetNextSibling(child); } catch { child = null; }
        }
    }

    static bool EnumTheWindows(IntPtr hWnd, IntPtr lParam) {
        if (found || !IsWindowVisible(hWnd)) return true;
        
        uint processId;
        GetWindowThreadProcessId(hWnd, out processId);
        
        try {
            Process p = Process.GetProcessById((int)processId);
            string pName = p.ProcessName.ToLower();
            
            string browser = "";
            if (pName.Contains("msedge") || pName.Contains("edge")) browser = "Edge";
            else if (pName.Contains("chrome")) browser = "Chrome";
            else if (pName.Contains("brave")) browser = "Brave";
            else if (pName.Contains("firefox")) browser = "Firefox";
            else if (pName.Contains("opera")) browser = "Opera";
            
            if (browser.ToLower() == targetBrowser) {
                AutomationElement windowElement = AutomationElement.FromHandle(hWnd);
                FindAndSelectTab(windowElement, 0);
                if (found) {
                    ShowWindow(hWnd, SW_RESTORE);
                    SetForegroundWindow(hWnd);
                    return false;
                }
            }
        } catch {}
        
        return true;
    }

    static void Main(string[] args) {
        if (args.Length < 2) return;
        targetBrowser = args[0].ToLower();
        targetTitle = args[1];
        EnumWindows(EnumTheWindows, IntPtr.Zero);
    }
}
    `;

    const workDir = os.tmpdir();
    const csFile = path.join(workDir, 'btm_focuser_uia.cs');
    const exeFile = path.join(workDir, 'btm_focuser_uia.exe');

    try {
        fs.writeFileSync(csFile, csCode, 'utf8');
        exec(`"${cscExe}" /out:"${exeFile}" /r:"${uiaClient}" /r:"${uiaTypes}" "${csFile}"`, (err) => {
            if (!err) focuserExePath = exeFile;
        });
    } catch(e) {}
}

// ─── TAB FETCHING LOGIC ─────────────────────────────────────────────
let isFetching = false;
let lastTabs = [];

function parseOutput(output, source) {
  // Strip BOM just in case it's still there
  output = output.replace(/^\uFEFF/, '');
  const tabs = [];
  const lines = output.split(/[\r\n]+/);
  lines.forEach(line => {
    // Use indexOf instead of startsWith to be immune to invisible leading chars
    const idx = line.indexOf('TAB:');
    if (idx !== -1) {
      const content = line.substring(idx + 4);
      const [browser, ...rest] = content.split('|||');
      const title = rest.join('|||').trim();
      if (browser && title) {
        tabs.push({ browser: browser.trim(), title, source });
      }
    }
  });
  
  const seen = new Set();
  return tabs.filter(t => {
    const k = t.browser + '||' + t.title.toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

function getTabsNative() {
  return new Promise((resolve) => {
    exec(`"${scannerExePath}"`, { encoding: 'utf8' }, (err, stdout) => {
      if (err) {
        log('Native Win32 Scanner execution failed: ' + err.message);
        nativeCompileFailed = true; 
        return resolve([]);
      }
      resolve(parseOutput(stdout, 'native_win32'));
    });
  });
}

function getTabsPowerShellOneShot() {
  return new Promise((resolve) => {
    const script = `
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Text;
using System.Diagnostics;
public class Win32 {
    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc enumProc, IntPtr lParam);
    [DllImport("user32.dll", CharSet = CharSet.Auto)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
}
"@

$m = @{chrome='Chrome';msedge='Edge';brave='Brave';firefox='Firefox';opera='Opera';operagx='Opera'}

[Win32]::EnumWindows({
    param($hWnd, $lParam)
    if (-not [Win32]::IsWindowVisible($hWnd)) { return $true }
    
    $sb = New-Object System.Text.StringBuilder 1024
    [Win32]::GetWindowText($hWnd, $sb, $sb.Capacity) | Out-Null
    $title = $sb.ToString()
    
    $pid = 0
    [Win32]::GetWindowThreadProcessId($hWnd, [ref]$pid) | Out-Null
    
    try {
        $p = Get-Process -Id $pid -ErrorAction SilentlyContinue
        if ($p -and $m.ContainsKey($p.Name.ToLower()) -and -not [string]::IsNullOrWhiteSpace($title)) {
            $browser = $m[$p.Name.ToLower()]
            $t = $title
            foreach($s in @(' - Google Chrome',' - Microsoft Edge',' - Brave',' - Mozilla Firefox',' - Opera GX',' - Opera',' - Vivaldi')){$t=$t-replace[regex]::Escape($s),''}
            Write-Output ("TAB:" + $browser + "|||" + $t.Trim())
        }
    } catch {}
    
    return $true
}, [IntPtr]::Zero) | Out-Null
    `;

    const psFile = path.join(os.tmpdir(), 'btm_oneshot_win32.ps1');
    try {
      fs.writeFileSync(psFile, script, 'utf8');
    } catch(e) {
      log('Failed to write oneshot_win32.ps1: ' + e.message);
      return resolve([]);
    }
    
    const child = exec(`"${psPath}" -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "${psFile}"`, { timeout: 10000, encoding: 'utf8' }, (err, stdout) => {
      if (err) {
        log('OneShot Win32 PS err: ' + err.message);
        return resolve([]);
      }
      resolve(parseOutput(stdout, 'oneshot_win32_ps'));
    });
  });
}

ipcMain.handle('get-tabs', async () => {
  if (isFetching) {
    return lastTabs;
  }

  isFetching = true;

  try {
    let result = [];
    if (scannerExePath) {
      result = await getTabsNative();
    } else {
      result = await getTabsPowerShellOneShot();
    }
    
    if (result.length > 0) {
      lastTabs = result;
    }
    return result;
  } catch (e) {
    log('get-tabs fatal: ' + e.message);
    return lastTabs;
  } finally {
    isFetching = false;
  }
});

ipcMain.on('focus-tab', (event, { browser, title }) => {
    if (focuserExePath) {
        // Need to escape quotes in arguments if any, but spawn array args handles it natively
        spawn(focuserExePath, [browser, title], { detached: true, windowsHide: true }).unref();
    }
});
