/**
 * Tray pairing UI (spec §1.4).
 *
 * The daemon had only a CLI: the operator had to open a terminal, know the
 * server URL, export an env var, and type the code. The spec asks for a tray
 * micro-interface, which on Windows is a NotifyIcon balloon plus a small form.
 *
 * Design constraints that decide the shape here:
 *
 *   * No new dependency. A tray library would add a native module and a build
 *     step to a package whose whole distribution story is "one file"; instead
 *     this generates a PowerShell script and runs it. PowerShell is present on
 *     every supported Windows.
 *   * No token in an argument list. The status text the tray shows is a device
 *     id and a connection state — never the credential.
 *   * The pairing itself still happens over the daemon's own HTTP call. The tray
 *     collects the code and the server URL and hands them back through a small
 *     file, so the script never holds a secret and the daemon keeps one code path
 *     for pairing.
 *
 * On a host with no tray (a headless server), `canShowTray` is false and the
 * caller falls back to printing the instructions, which is what it did before.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export interface TrayPairingRequest {
  /** Server base URL the operator typed. */
  readonly serverUrl: string;
  /** The 8-character pairing code. */
  readonly pairingCode: string;
}

/**
 * The tray script.
 *
 * Two text boxes (server URL, pairing code) and a button. On submit it writes a
 * JSON file with those two values and exits; the daemon reads the file, performs
 * the pairing, and shows the outcome in a balloon. The script never sees a
 * secret, and its own text is a constant.
 */
const TRAY_SCRIPT = String.raw`
param(
  [Parameter(Mandatory=$true)][string]$OutFile,
  [string]$DefaultUrl = ''
)
Add-Type -AssemblyName System.Windows.Forms,System.Drawing

$form = New-Object System.Windows.Forms.Form
$form.Text = 'AI Town 端侧配对'
$form.Size = New-Object System.Drawing.Size(380, 210)
$form.StartPosition = 'CenterScreen'
$form.TopMost = $true

$urlLabel = New-Object System.Windows.Forms.Label
$urlLabel.Text = '城镇服务器地址'
$urlLabel.Location = New-Object System.Drawing.Point(16, 16)
$urlLabel.AutoSize = $true
$form.Controls.Add($urlLabel)

$urlBox = New-Object System.Windows.Forms.TextBox
$urlBox.Location = New-Object System.Drawing.Point(16, 36)
$urlBox.Size = New-Object System.Drawing.Size(330, 24)
$urlBox.Text = $DefaultUrl
$form.Controls.Add($urlBox)

$codeLabel = New-Object System.Windows.Forms.Label
$codeLabel.Text = '配对码'
$codeLabel.Location = New-Object System.Drawing.Point(16, 70)
$codeLabel.AutoSize = $true
$form.Controls.Add($codeLabel)

$codeBox = New-Object System.Windows.Forms.TextBox
$codeBox.Location = New-Object System.Drawing.Point(16, 90)
$codeBox.Size = New-Object System.Drawing.Size(180, 24)
$codeBox.MaxLength = 32
$form.Controls.Add($codeBox)

$submit = New-Object System.Windows.Forms.Button
$submit.Text = '配对'
$submit.Location = New-Object System.Drawing.Point(206, 89)
$submit.Size = New-Object System.Drawing.Size(140, 26)
$submit.Add_Click({
  if (-not $urlBox.Text -or -not $codeBox.Text) { return }
  $payload = [ordered]@{ serverUrl = $urlBox.Text; pairingCode = $codeBox.Text }
  $payload | ConvertTo-Json -Compress | Set-Content -Encoding UTF8 -LiteralPath $OutFile
  $form.Close()
})
$form.Controls.Add($submit)

$form.Add_Shown({ $codeBox.Focus() | Out-Null })
[void]$form.ShowDialog()
`;

/** True when this host can actually show a tray-style form. */
export function canShowTray(platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'win32';
}

/**
 * Converts text to the system ANSI code page's bytes.
 *
 * Windows PowerShell 5.1 parses `-File` input with the ANSI code page, so a
 * Chinese script must be written as gb2312 on a Chinese Windows — UTF-8 (with or
 * without a BOM) is mojibake there. The conversion is delegated to the OS rather
 * than assumed: `GetEncoding(0)` is "the system default", whatever it is (936 on
 * the host this was verified on).
 *
 * Two temp files rather than stdin: `-Command` treats trailing arguments as more
 * script, and stdin re-decodes text through the console code page. Files carry
 * bytes unchanged in both directions.
 */
async function toAnsiBytes(text: string): Promise<Uint8Array> {
  if (process.platform !== 'win32') return Buffer.from(text, 'utf8');

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-town-ansi-'));
  const srcPath = path.join(dir, 'script.utf8.txt');
  const outPath = path.join(dir, 'script.ansi.ps1');
  const converterPath = path.join(dir, 'to-ansi.ps1');
  try {
    await fs.writeFile(srcPath, text, 'utf8');
    await fs.writeFile(
      converterPath,
      [
        'param([string]$In,[string]$Out)',
        'Add-Type -AssemblyName mscorlib',
        '$e = [System.Text.Encoding]::GetEncoding(0)',
        '$t = [System.IO.File]::ReadAllText($In, [System.Text.Encoding]::UTF8)',
        '[System.IO.File]::WriteAllBytes($Out, $e.GetBytes($t))',
      ].join('\n'),
      'utf8',
    );
    await new Promise<void>((resolve) => {
      const child = spawn(
        'powershell',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', converterPath, srcPath, outPath],
        { stdio: 'ignore', windowsHide: true },
      );
      child.on('exit', () => resolve());
      child.on('error', () => resolve());
    });
    return await fs.readFile(outPath);
  } catch {
    // Falling back to UTF-8 would produce mojibake; failing here means the form
    // cannot be shown, and the caller reports that rather than a broken window.
    throw new Error('无法把托盘脚本转换成系统 ANSI 编码');
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Shows the pairing form and returns what the operator entered, or null when
 * The request is read from a temp file the script writes; the file is removed
 * before returning, whatever happens.
 *
 * Encoding: Windows PowerShell 5.1 parses a `-File` script using the system ANSI
 * code page and ignores a UTF-8 BOM there. On a Chinese Windows that is gb2312,
 * so a UTF-8 script made every Chinese label mojibake and PowerShell refused to
 * parse the file — the pairing window never opened at all. The script is
 * therefore written in the ANSI code page (lossless for these labels) and read
 * back with the same one. `powershell.exe` is 5.1 on every supported Windows, so
 * this is not a fallback path: it is the path.
 */
export async function showPairingForm(
  defaultUrl: string,
  platform: NodeJS.Platform = process.platform,
): Promise<TrayPairingRequest | null> {
  if (!canShowTray(platform)) return null;

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ai-town-tray-'));
  const scriptPath = path.join(dir, 'pair-form.ps1');
  const outPath = path.join(dir, 'pair-request.json');
  try {
    /*
     * `latin1` in Node writes one byte per code unit, which is not gb2312; so
     * the conversion is done by asking the OS for its ANSI code page through
     * PowerShell itself, once, and then writing those exact bytes. A failure to
     * convert is a failure to show the form — reported, not silently mangled.
     */
    const ansiBytes = await toAnsiBytes(TRAY_SCRIPT);
    await fs.writeFile(scriptPath, ansiBytes);
    await new Promise<void>((resolve) => {
      const child = spawn(
        'powershell',
        ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, outPath, defaultUrl],
        { stdio: 'ignore', windowsHide: false },
      );
      child.on('exit', () => resolve());
      child.on('error', () => resolve());
    });

    const raw = await fs.readFile(outPath, 'utf8').catch(() => null);
    if (!raw) return null;
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, '')) as {
      serverUrl?: unknown;
      pairingCode?: unknown;
    };
    if (typeof parsed.serverUrl !== 'string' || typeof parsed.pairingCode !== 'string') return null;
    return { serverUrl: parsed.serverUrl.trim(), pairingCode: parsed.pairingCode.trim() };
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Posts a result balloon through the same NotifyIcon channel.
 *
 * Fire-and-forget: a failed balloon must never fail a daemon operation, so the
 * promise resolves either way and the caller does not await it.
 */
export function showBalloon(title: string, message: string): void {
  if (!canShowTray()) return;
  // The message is passed as a separate argument, never spliced into the script.
  const script = [
    'Add-Type -AssemblyName System.Windows.Forms,System.Drawing',
    '$n = New-Object System.Windows.Forms.NotifyIcon',
    '$n.Icon = [System.Drawing.SystemIcons]::Information',
    '$n.Visible = $true',
    '$n.ShowBalloonTip(4000, $args[0], $args[1], [System.Windows.Forms.ToolTipIcon]::Info)',
    'Start-Sleep -Milliseconds 4500',
    '$n.Visible = $false',
    '$n.Dispose()',
  ].join('; ');
  const child = spawn(
    'powershell',
    ['-NoProfile', '-STA', '-Command', script, title.slice(0, 64), message.slice(0, 200)],
    { stdio: 'ignore', windowsHide: true },
  );
  child.on('error', () => undefined);
}
