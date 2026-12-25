// Everything that differs between Windows, macOS and Linux lives here; the rest of Devdeck calls these functions.
// Functions that decide something (shell choice, quoting, parsers, generated file contents) are pure and take the
// platform as an argument so they can be tested from any OS. The ones that touch the OS are thin wrappers around them.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync, spawn } from 'node:child_process';

export type Platform = NodeJS.Platform;
const P = process.platform;
const WIN = P === 'win32';
export const EXE = WIN ? '.exe' : ''; // suffix of native programs: mysqldump.exe vs mysqldump
export const fail = (message: string, status = 400) => Object.assign(new Error(message), { status });
const pathOf = (platform: Platform) => platform === 'win32' ? path.win32 : path.posix;

// Absolute paths: a same-named exe inside a project folder must never be picked up (Windows searches the cwd first).
const WINDIR = process.env.SystemRoot || 'C:/Windows';
const SYS = path.join(WINDIR, 'System32');
const POWERSHELL = path.join(SYS, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const TASKKILL = path.join(SYS, 'taskkill.exe');
const CMD = path.join(SYS, 'cmd.exe');
const EXPLORER = path.join(WINDIR, 'explorer.exe');

/** Run a program, resolve with stdout ('' on failure). Never throws. */
export const run = (file: string, args: string[]) => new Promise<string>((resolve) =>
  execFile(file, args, { windowsHide: true, maxBuffer: 8 << 20 }, (_e, out) => resolve(out || '')));

/** Owner-only permissions for files with secrets (POSIX; Windows keeps the profile's ACL). */
export const restrict = (file: string) => { if (!WIN) try { fs.chmodSync(file, 0o600); } catch {} };
/** Owner-only permissions for directories holding secrets (POSIX). */
export const restrictDir = (dir: string) => { if (!WIN) try { fs.chmodSync(dir, 0o700); } catch {} };

// ---------- finding programs ----------
/** Where `name` could be: every PATH directory x (.exe/.com from PATHEXT on Windows, nothing elsewhere). */
export function exeCandidates(name: string, dirs: string[], platform: Platform = P, pathext = process.env.PATHEXT || '.EXE'): string[] {
  // .cmd/.bat shims cannot be started without a shell, so only real executables count on Windows.
  const exts = platform === 'win32' ? pathext.split(';').filter((e) => /^\.(exe|com)$/i.test(e)).map((e) => e.toLowerCase()) : [''];
  return dirs.flatMap((d) => exts.map((e) => path.join(d.replace(/"/g, ''), `${name}${e}`)));
}
// GUI-launched apps (LaunchAgent, desktop entry) get a short PATH: also look where Homebrew and sbin packages install.
const EXTRA_DIRS = WIN ? [] : ['/usr/local/bin', '/opt/homebrew/bin', '/usr/sbin', '/usr/local/sbin', '/opt/homebrew/sbin'];
export const findExe = (name: string, extra: string[] = []): string | null =>
  exeCandidates(name, [...(process.env.PATH || '').split(path.delimiter), ...extra, ...EXTRA_DIRS])
    .find((f) => path.isAbsolute(f) && fs.existsSync(f)) || null;

/** Docker CLI at its default location, for a Devdeck whose PATH predates the install. */
export const dockerFallback = (): string | null => (WIN
  ? [path.join(process.env.ProgramFiles || 'C:/Program Files', 'Docker', 'Docker', 'resources', 'bin', 'docker.exe')]
  : ['/usr/local/bin/docker', '/opt/homebrew/bin/docker', '/Applications/Docker.app/Contents/Resources/bin/docker']).find((f) => fs.existsSync(f)) || null;

// ---------- shells and quoting ----------
/** Quote one argument for the shell that shellSpec picks (PowerShell, or a POSIX-style shell: sh, bash, zsh, fish). */
export const quoteArg = (s: string, platform: Platform = P) =>
  platform === 'win32' ? `'${s.replaceAll("'", "''")}'` : `'${s.replaceAll("'", `'\\''`)}'`;

/** $SHELL when it is a usable absolute path, else bash, else sh. */
export function pickShell(env: NodeJS.ProcessEnv = process.env, exists: (f: string) => boolean = fs.existsSync): string {
  const s = env.SHELL;
  if (s && path.posix.isAbsolute(s) && !/(^|\/)(nologin|false)$/.test(s) && exists(s)) return s;
  return ['/bin/bash', '/usr/bin/bash'].find(exists) || '/bin/sh';
}

/**
 * Program + argv for a command line. 'pty': the terminal tabs (the user's shell, a login shell on macOS because apps
 * started from launchd get no profile PATH); 'exec': stop commands and installs, no profile (/bin/sh on POSIX).
 */
export function shellSpec(cmd: string | undefined, mode: 'pty' | 'exec', platform: Platform = P, env: NodeJS.ProcessEnv = process.env, exists: (f: string) => boolean = fs.existsSync) {
  if (platform === 'win32') return { file: POWERSHELL, args: mode === 'pty' ? (cmd ? ['-NoLogo', '-Command', cmd] : ['-NoLogo']) : ['-NoProfile', '-Command', cmd || ''] };
  if (mode === 'exec') return { file: '/bin/sh', args: ['-c', cmd || ''] };
  return { file: pickShell(env, exists), args: [...(platform === 'darwin' ? ['-l'] : []), ...(cmd ? ['-c', cmd] : [])] };
}

export interface ShellOpts { cwd?: string; timeout?: number; env?: NodeJS.ProcessEnv }
export const runShell = (cmd: string, opts: ShellOpts, cb: (err: Error | null, stdout: string, stderr: string) => void) => {
  const { file, args } = shellSpec(cmd, 'exec');
  return execFile(file, args, { windowsHide: true, ...opts }, cb);
};
export const runShellSync = (cmd: string, opts: ShellOpts) => {
  const { file, args } = shellSpec(cmd, 'exec');
  execFileSync(file, args, { stdio: 'ignore', windowsHide: true, ...opts });
};

// ---------- process table ----------
/** "[[dd-]hh:]mm:ss[.cc]" (ps time / etime) to seconds. */
export function parseDuration(s: string): number {
  const [days, rest] = s.includes('-') ? s.split('-') : ['0', s];
  return rest.split(':').reduce((t, x) => t * 60 + Number(x), 0) + Number(days) * 86400;
}
export interface ProcRow { ppid: number; mem: number; cpu: number } // mem: bytes, cpu: total CPU time in 100 ns units
/** `ps -A -o pid=,ppid=,rss=,time=` (rss in KiB). */
export function parsePsTable(text: string): Map<number, ProcRow> {
  const out = new Map<number, ProcRow>();
  for (const line of text.split('\n')) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(\S+)$/);
    if (m) out.set(Number(m[1]), { ppid: Number(m[2]), mem: Number(m[3]) * 1024, cpu: parseDuration(m[4]) * 1e7 });
  }
  return out;
}
/** "pid,ppid,workingSet,kernel+user time" lines from the Windows script below. */
export function parseWinTable(text: string): Map<number, ProcRow> {
  const out = new Map<number, ProcRow>();
  for (const line of text.split(/\r?\n/)) {
    const [pid, ppid, mem, cpu] = line.split(',').map(Number);
    if (pid) out.set(pid, { ppid, mem, cpu });
  }
  return out;
}
export async function processTable(): Promise<Map<number, ProcRow>> {
  if (WIN) return parseWinTable(await run(POWERSHELL, ['-NoProfile', '-Command',
    'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId),$($_.ParentProcessId),$($_.WorkingSetSize),$($_.KernelModeTime + $_.UserModeTime)" }']));
  // ponytail: Linux ps reports whole seconds of CPU time, so per-process % moves in 1 s steps; read /proc/<pid>/stat for finer.
  return parsePsTable(await run('ps', ['-A', '-o', 'pid=,ppid=,rss=,time=']));
}

/** `ps -o pid=,etime=,comm= -p ...`: name (basename of comm, which macOS gives as a full path) and start time. */
export function parsePsInfo(text: string, now = Date.now()): Map<number, { name: string; startedAt: number }> {
  const out = new Map<number, { name: string; startedAt: number }>();
  for (const line of text.split('\n')) {
    const m = line.trim().match(/^(\d+)\s+(\S+)\s+(.+)$/);
    if (m) out.set(Number(m[1]), { name: path.posix.basename(m[3].trim()), startedAt: now - parseDuration(m[2]) * 1000 });
  }
  return out;
}
/** Name and start time of processes; unknown pids are absent from the result. */
export async function processInfo(pids: number[]): Promise<Map<number, { name: string; startedAt: number | null }>> {
  const out = new Map<number, { name: string; startedAt: number | null }>();
  if (WIN) {
    const text = await run(POWERSHELL, ['-NoProfile', '-Command',
      `Get-Process -Id ${pids.join(',')} -ErrorAction SilentlyContinue | % { "$($_.Id)|$($_.ProcessName)|$(([DateTimeOffset]$_.StartTime).ToUnixTimeMilliseconds())" }`]);
    for (const l of text.trim().split(/\r?\n/)) {
      const [pid, name, at] = l.split('|');
      if (pid) out.set(Number(pid), { name, startedAt: Number(at) || null });
    }
    return out;
  }
  return parsePsInfo(await run('ps', ['-o', 'pid=,etime=,comm=', '-p', pids.join(',')]));
}

// ---------- killing a process and everything it started ----------
const GRACE_MS = 3000;
function descendants(pid: number): number[] {
  let kids = new Map<number, number[]>();
  try {
    for (const [p, { ppid }] of parsePsTable(execFileSync('ps', ['-A', '-o', 'pid=,ppid=,rss=,time='], { encoding: 'utf8' }))) kids.set(ppid, [...(kids.get(ppid) || []), p]);
  } catch { kids = new Map(); }
  const out: number[] = [];
  for (const stack = [pid]; stack.length;) for (const k of kids.get(stack.pop() as number) || []) if (!out.includes(k)) { out.push(k); stack.push(k); }
  return out;
}
const signalAll = (pid: number, all: number[], sig: NodeJS.Signals) => {
  try { process.kill(-pid, sig); } catch {} // the pty child leads its own process group
  for (const k of [...all].reverse()) try { process.kill(k, sig); } catch {} // children that left the group (shell job control)
  try { process.kill(pid, sig); } catch {}
};
/** Process trees outside the terminals (a deploy's install or build): shutdown kills them too. */
export const jobPids = new Set<number>();
/** Windows: taskkill /T /F. POSIX: SIGTERM to the group and every descendant, SIGKILL after a grace period. */
export function killTree(pid: number, done?: () => void) {
  if (!Number.isInteger(pid) || pid <= 1) return;
  if (WIN) { execFile(TASKKILL, ['/T', '/F', '/PID', String(pid)], () => done?.()); return; }
  const all = descendants(pid);
  signalAll(pid, all, 'SIGTERM');
  setTimeout(() => { signalAll(pid, all, 'SIGKILL'); done?.(); }, GRACE_MS).unref();
}
/** Immediate and synchronous, for shutdown. */
export function killTreeSync(pid: number) {
  if (!Number.isInteger(pid) || pid <= 1) return;
  if (WIN) { try { execFileSync(TASKKILL, ['/T', '/F', '/PID', String(pid)], { stdio: 'ignore' }); } catch {} return; }
  signalAll(pid, descendants(pid), 'SIGKILL');
}
/**
 * Shutdown of several trees at once, synchronously. POSIX: SIGTERM all, one shared wait (at most GRACE_MS) until they
 * are gone, SIGKILL what is left. Windows: taskkill /F each.
 */
export function killTreesSync(pids: number[]) {
  const roots = pids.filter((pid) => Number.isInteger(pid) && pid > 1);
  if (WIN) { roots.forEach(killTreeSync); return; }
  if (!roots.length) return;
  const trees = roots.map((pid) => ({ pid, all: descendants(pid) }));
  const known = new Set(trees.flatMap((t) => [t.pid, ...t.all]));
  for (const t of trees) signalAll(t.pid, t.all, 'SIGTERM');
  // Zombies count as gone: they are dead and only wait to be reaped, which cannot happen while we block here.
  const alive = (): number[] => {
    try {
      return execFileSync('ps', ['-A', '-o', 'pid=,pgid=,stat='], { encoding: 'utf8', timeout: 2000 }).split('\n')
        .map((l) => l.trim().split(/\s+/))
        .filter(([pid, pgid, stat]) => stat && !stat.startsWith('Z') && (known.has(Number(pid)) || roots.includes(Number(pgid))))
        .map(([pid]) => Number(pid));
    } catch { return [...known]; }
  };
  const pause = new Int32Array(new SharedArrayBuffer(4));
  const end = Date.now() + GRACE_MS;
  let left = alive();
  while (left.length && Date.now() < end) { Atomics.wait(pause, 0, 0, 100); left = alive(); }
  for (const pid of left) try { process.kill(pid, 'SIGKILL'); } catch {}
}

// ---------- listening ports ----------
/** Listening, but owned by another user: ss shows no pid without root. Truthy on purpose: the port still counts as taken. */
export const UNKNOWN_PID = -1;
const into = (map: Record<string, number>, port: string, pid: number) => { if (map[port] === undefined || map[port] === UNKNOWN_PID) map[port] = pid; };
/** `netstat -ano`: the foreign address of a listener is 0.0.0.0:0 or [::]:0; the state word is localized. */
export function parseNetstat(text: string): Record<string, number> {
  const map: Record<string, number> = {};
  for (const line of text.split('\n')) {
    const m = line.match(/^\s*TCP\s+\S+:(\d+)\s+(?:0\.0\.0\.0|\[::\]):0\s+\S+\s+(\d+)/);
    if (m) into(map, m[1], Number(m[2]));
  }
  return map;
}
/** `lsof -nP -iTCP -sTCP:LISTEN -F pn`: "p<pid>" then one "n<addr>:<port>" per socket. */
export function parseLsof(text: string): Record<string, number> {
  const map: Record<string, number> = {};
  let pid = 0;
  for (const line of text.split('\n')) {
    if (line[0] === 'p') pid = Number(line.slice(1));
    else if (line[0] === 'n' && pid) { const m = line.match(/:(\d+)$/); if (m) into(map, m[1], pid); }
  }
  return map;
}
/** `ss -ltnp`: "LISTEN 0 511 0.0.0.0:3000 0.0.0.0:* users:(("node",pid=1234,fd=19))". Sockets of other users carry no pid: UNKNOWN_PID. */
export function parseSs(text: string): Record<string, number> {
  const map: Record<string, number> = {};
  for (const line of text.split('\n')) {
    const m = line.match(/^LISTEN\s+\d+\s+\d+\s+\S+:(\d+)\s+\S+(?:.*?pid=(\d+))?/);
    if (m) into(map, m[1], Number(m[2] ?? UNKNOWN_PID));
  }
  return map;
}
export async function listeningPids(): Promise<Record<string, number>> {
  // No -p TCP: on Windows that hides TCPv6 listeners ([::1]:port). parseNetstat ignores UDP rows.
  if (WIN) return parseNetstat(await run(path.join(SYS, 'NETSTAT.EXE'), ['-ano']));
  // ponytail: lsof shows only your own processes unless run as root, which is the set Devdeck cares about.
  if (P === 'linux') { const m = parseSs(await run('ss', ['-ltnp'])); if (Object.keys(m).length) return m; }
  return parseLsof(await run('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-F', 'pn']));
}

// ---------- desktop: open things, pick a folder ----------
/** Open a folder or URL in the desktop's default handler. */
export function openPath(target: string) {
  const [file, args] = WIN ? [EXPLORER, [target]] : [P === 'darwin' ? 'open' : 'xdg-open', [target]];
  spawn(file, args, { detached: true, stdio: 'ignore' }).on('error', () => {}).unref();
}
/** "Open in VS Code": `code` itself, no shell (on Windows `code` is a .cmd, so cmd.exe parses the path and its metacharacters are refused). */
export function openInVsCode(target: string) {
  if (WIN) {
    if (/[&^%|<>"]/.test(target)) throw fail('This path has characters that cannot be opened in VS Code.');
    execFile(CMD, ['/c', 'code', target], { windowsHide: true }, () => {});
  } else if (P === 'darwin' && !findExe('code')) execFile('open', ['-a', 'Visual Studio Code', target], () => {});
  else execFile('code', [target], () => {});
}

// Modern Explorer-style picker: an OpenFileDialog that accepts a folder instead of a file.
const PICK_PS = `Add-Type -AssemblyName System.Windows.Forms
$owner = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true; ShowInTaskbar = $false }
$d = New-Object System.Windows.Forms.OpenFileDialog -Property @{ ValidateNames = $false; CheckFileExists = $false; CheckPathExists = $true; FileName = 'Select this folder'; Title = 'Choose a project folder' }
if ($d.ShowDialog($owner) -eq 'OK') { [Console]::OutputEncoding = [Text.Encoding]::UTF8; Split-Path $d.FileName }`;
/** Native folder dialog; null when cancelled. */
export function pickFolder(): Promise<string | null> {
  let file: string, args: string[];
  if (WIN) [file, args] = [POWERSHELL, ['-NoProfile', '-STA', '-Command', PICK_PS]];
  else if (P === 'darwin') [file, args] = ['osascript', ['-e', 'POSIX path of (choose folder with prompt "Choose a project folder")']];
  else if (findExe('zenity')) [file, args] = ['zenity', ['--file-selection', '--directory', '--title=Choose a project folder']];
  else if (findExe('kdialog')) [file, args] = ['kdialog', ['--getexistingdirectory', os.homedir()]];
  else return Promise.reject(fail('No folder picker found. Install zenity or kdialog, or type the path.', 501));
  return new Promise((resolve) => execFile(file, args, { windowsHide: true }, (err, out) => {
    const dir = err ? '' : out.trim().replace(/(.)\/+$/, '$1'); // osascript ends the path with a slash
    resolve(dir || null);
  }));
}

export interface Tab { title: string; cwd: string; cmd: string } // cmd is already quoted for shellSpec's shell
/** Windows Terminal arguments: one window named after the project, one tab per script. */
export function wtArgs(name: string, tabs: Tab[]): string[] {
  const args = ['-w', name.replace(/[^\w.-]/g, '_')];
  const esc = (x: string) => x.replaceAll(';', '\\;'); // wt splits its argv on ';' and names/folders may contain one
  tabs.forEach((t, i) => {
    if (i) args.push(';');
    args.push('new-tab', '--title', esc(t.title), '-d', esc(t.cwd), 'powershell', '-NoExit', '-Command', esc(t.cmd));
  });
  return args;
}
/** Terminal.app AppleScript: one window per script (opening tabs in an existing window is not reliable). */
export function macTerminalScript(tabs: Tab[]): string[] {
  const as = (s: string) => s.replaceAll('\\', '\\\\').replaceAll('"', '\\"');
  return ['tell application "Terminal"', 'activate', ...tabs.map((t) => `do script "${as(`cd ${quoteArg(t.cwd, 'darwin')} && ${t.cmd}`)}"`), 'end tell'];
}
/** Linux terminal emulator argv: run the script, then keep an interactive shell open. */
export function linuxTerminalArgs(bin: string, tab: Tab): string[] {
  const run = ['bash', '-c', `${tab.cmd}; exec "\${SHELL:-bash}"`];
  return path.basename(bin) === 'gnome-terminal' ? ['--title', tab.title, '--working-directory', tab.cwd, '--', ...run] : ['-e', ...run];
}
/** Open the scripts in the platform's own terminal app (wt.exe / Terminal.app / x-terminal-emulator). */
export function openTerminal(name: string, tabs: Tab[]) {
  if (WIN) { execFile('wt.exe', wtArgs(name, tabs), { windowsHide: false }, () => {}); return; }
  if (P === 'darwin') { execFile('osascript', macTerminalScript(tabs).flatMap((l) => ['-e', l]), () => {}); return; }
  const bin = ['x-terminal-emulator', 'gnome-terminal', 'konsole', 'xterm'].map((n) => findExe(n)).find(Boolean);
  if (!bin) throw fail('No terminal emulator found (x-terminal-emulator, gnome-terminal, konsole or xterm).', 501);
  for (const t of tabs) spawn(bin, linuxTerminalArgs(bin, t), { cwd: t.cwd, detached: true, stdio: 'ignore' }).on('error', () => {}).unref();
}

// ---------- start Devdeck with the user's session, desktop shortcut ----------
export interface LaunchCtx { node: string; root: string; data: string; port: number; scheme?: "http" | "https" }
const NODE_ARGS = ['--disable-warning=ExperimentalWarning', 'server.ts'];

// Settings given as environment variables: a login item starts with a bare environment, so launchers carry them along.
const launchEnv = (ctx: LaunchCtx, env: NodeJS.ProcessEnv): [string, string][] => ([
  ['PORT', env.PORT], ['HOST', env.HOST], ['DEVDECK_DATA_DIR', env.DEVDECK_DATA_DIR && ctx.data], // ctx.data is the resolved path
] as [string, string | undefined][]).filter((e): e is [string, string] => !!e[1]);

/** Starts Devdeck detached (a second copy exits on its own); optionally opens the browser. VBScript on Windows, sh elsewhere. */
export function launcherScript(ctx: LaunchCtx, openBrowser: boolean, platform: Platform = P, env: NodeJS.ProcessEnv = process.env): string {
  if (platform === 'win32') {
    const q = (s: string) => s.replace(/[\r\n]/g, '').replaceAll('"', '""');
    return [
      'Set sh = CreateObject("WScript.Shell")',
      ...launchEnv(ctx, env).map(([k, v]) => `sh.Environment("PROCESS")("${k}") = "${q(v)}"`),
      `sh.CurrentDirectory = "${q(ctx.root)}"`,
      `sh.Run """${q(ctx.node)}"" ${NODE_ARGS.join(' ')}", 0, False`,
      ...(openBrowser ? ['WScript.Sleep 1500', `sh.Run "${ctx.scheme ?? 'http'}://localhost:${ctx.port}"`] : []),
    ].join('\r\n');
  }
  const open = platform === 'darwin' ? 'open' : 'xdg-open';
  return ['#!/bin/sh', `cd ${quoteArg(ctx.root, platform)} || exit 1`,
    ...launchEnv(ctx, env).map(([k, v]) => `export ${k}=${quoteArg(v, platform)}`),
    `nohup ${quoteArg(ctx.node, platform)} ${NODE_ARGS.join(' ')} >/dev/null 2>&1 &`,
    ...(openBrowser ? ['sleep 2', `${open} ${ctx.scheme ?? 'http'}://localhost:${ctx.port} >/dev/null 2>&1`] : []), ''].join('\n');
}

const xml = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] as string);
/** The file that starts Devdeck at login: Startup .vbs / LaunchAgent plist / XDG autostart entry (plus the script it runs). */
export function autostartEntry(ctx: LaunchCtx, platform: Platform = P, home = os.homedir(), env: NodeJS.ProcessEnv = process.env) {
  const pp = pathOf(platform);
  if (platform === 'win32') {
    return { file: pp.join(env.APPDATA || '', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'Devdeck.vbs'), content: launcherScript(ctx, false, platform, env) };
  }
  if (platform === 'darwin') {
    const log = pp.join(ctx.data, 'devdeck.log');
    const searchPath = [pp.dirname(ctx.node), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':');
    const str = (s: string) => `<string>${xml(s)}</string>`;
    return { file: pp.join(home, 'Library', 'LaunchAgents', 'com.devdeck.app.plist'), content: `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>${str('com.devdeck.app')}
  <key>ProgramArguments</key><array>${[ctx.node, ...NODE_ARGS].map(str).join('')}</array>
  <key>WorkingDirectory</key>${str(ctx.root)}
  <key>EnvironmentVariables</key><dict><key>PATH</key>${str(searchPath)}${launchEnv(ctx, env).map(([k, v]) => `<key>${k}</key>${str(v)}`).join('')}</dict>
  <key>StandardOutPath</key>${str(log)}
  <key>StandardErrorPath</key>${str(log)}
  <key>RunAtLoad</key><true/>
</dict>
</plist>
` };
  }
  const script = { file: pp.join(ctx.data, 'launch.sh'), content: launcherScript(ctx, false, platform, env) };
  // Exec= is parsed by the desktop: a quoted path works unless it holds one of these.
  if (/["$`\\]/.test(script.file)) throw fail('This install path has characters that an autostart entry cannot hold.');
  return { file: pp.join(env.XDG_CONFIG_HOME || pp.join(home, '.config'), 'autostart', 'devdeck.desktop'), script, content:
    `[Desktop Entry]\nType=Application\nName=Devdeck\nComment=Local control panel for dev projects\nExec="${script.file}"\nPath=${ctx.root}\nTerminal=false\n` };
}
const write = (file: string, content: string, mode?: number) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // Windows Script Host reads ANSI or UTF-16LE with BOM, never UTF-8: encode .vbs as UTF-16LE so non-ASCII paths work.
  const data = file.toLowerCase().endsWith('.vbs')
    ? Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(content, 'utf16le')])
    : content;
  fs.writeFileSync(file, data, { mode });
  if (mode) fs.chmodSync(file, mode);
};
const readWritten = (file: string) => {
  const buf = fs.readFileSync(file);
  if (file.toLowerCase().endsWith('.vbs') && buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return buf.subarray(2).toString('utf16le');
  return buf.toString('utf8');
};
export const autostartEnabled = (ctx: LaunchCtx) => fs.existsSync(autostartEntry(ctx).file);
export function setAutostart(on: boolean, ctx: LaunchCtx) {
  const e = autostartEntry(ctx);
  if (!on) { fs.rmSync(e.file, { force: true }); return; }
  if ('script' in e && e.script) write(e.script.file, e.script.content, 0o755);
  write(e.file, e.content);
}
/** An existing entry written by an older Devdeck (or for another node/folder) is rewritten to the current one. */
export function syncAutostart(ctx: LaunchCtx) {
  const e = autostartEntry(ctx);
  try {
    // Linux keeps the command (and its environment) in a separate script: compare that one too.
    const script = 'script' in e ? e.script : undefined;
    if (readWritten(e.file) !== e.content || (script && readWritten(script.file) !== script.content)) setAutostart(true, ctx);
  } catch {}
}

/** The desktop folder; Linux desktops may localize its name, which only xdg-user-dir knows. */
function desktopDir(): string {
  if (P === 'linux') try {
    const dir = execFileSync('xdg-user-dir', ['DESKTOP'], { encoding: 'utf8', timeout: 3000 }).trim();
    if (dir && path.resolve(dir) !== path.resolve(os.homedir())) return dir;
  } catch {}
  return path.join(process.env.XDG_DESKTOP_DIR || path.join(os.homedir(), 'Desktop'));
}

/** Desktop icon that starts Devdeck and opens it: .lnk (Windows), .command (macOS), .desktop (Linux). Returns its path. */
export function desktopShortcut(ctx: LaunchCtx): Promise<string> {
  if (WIN) {
    const launcher = path.join(ctx.data, 'launch.vbs');
    write(launcher, launcherScript(ctx, true));
    const ps = (s: string) => s.replaceAll("'", "''");
    return new Promise((resolve, reject) => execFile(POWERSHELL, ['-NoProfile', '-Command', `
    $desk = [Environment]::GetFolderPath('Desktop')
    $l = (New-Object -ComObject WScript.Shell).CreateShortcut((Join-Path $desk 'Devdeck.lnk'))
    $l.TargetPath = Join-Path $env:SystemRoot 'System32/wscript.exe'
    $l.Arguments = '"${ps(launcher)}"'
    $l.WorkingDirectory = '${ps(ctx.root)}'
    $l.IconLocation = (Join-Path $env:SystemRoot 'System32/imageres.dll') + ',109'
    $l.Description = 'Start Devdeck and open it'
    $l.Save()
    Join-Path $desk 'Devdeck.lnk'`], { windowsHide: true }, (e, so, se) => e ? reject(new Error(se || e.message)) : resolve(so.trim())));
  }
  const desk = desktopDir();
  const script = launcherScript(ctx, true);
  try {
    if (P === 'darwin') {
      const file = path.join(desk, 'Devdeck.command');
      write(file, script, 0o755);
      return Promise.resolve(file);
    }
    const launcher = path.join(ctx.data, 'launch-open.sh');
    if (/["$`\\]/.test(launcher)) throw fail('This install path has characters that a desktop entry cannot hold.');
    write(launcher, script, 0o755);
    const file = path.join(desk, 'Devdeck.desktop');
    write(file, `[Desktop Entry]\nType=Application\nName=Devdeck\nComment=Start Devdeck and open it\nExec="${launcher}"\nPath=${ctx.root}\nTerminal=false\n`, 0o755);
    return Promise.resolve(file);
  } catch (e) { return Promise.reject(e); }
}

// ---------- MySQL / Apache: XAMPP (Windows, macOS, Linux) or a MySQL/MariaDB on PATH ----------
export interface StackService { id: string; name: string; cwd: string; port: number; url: string; cmd: string; stopCmd: string; logs: string[] }
export interface Stack { root: string | null; htdocs: string | null; mysqlBin: string | null; services: StackService[] }

/** `--standalone` exists only on Windows; earlier versions saved it on macOS/Linux too, where mysqld refuses to start. */
export function dropStandalone(services: { id: string; cmd: string }[], platform: Platform = P) {
  if (platform === 'win32') return;
  for (const s of services) if (s.id === 'xampp-mysql') s.cmd = s.cmd.replace(/\s+--standalone(?=\s|$)/g, '');
}

/**
 * What database/web stack is installed. `exists` and `which` are parameters so the layouts can be checked without them installed.
 * Service ids stay "xampp-mysql" / "xampp-apache" because saved configs and the UI refer to them.
 */
export function detectStack(dir?: string, platform: Platform = P, exists: (f: string) => boolean = fs.existsSync,
  which: (name: string) => string | null = findExe, host = os.hostname()): Stack {
  const pp = pathOf(platform);
  const win = platform === 'win32';
  const homes = win ? ['C:\\xampp', 'D:\\xampp', 'C:\\Program Files\\xampp'] : platform === 'darwin' ? ['/Applications/XAMPP'] : ['/opt/lampp'];
  const roots = [dir, ...homes].filter((d): d is string => !!d).flatMap((d) => win ? [d] : [d, pp.join(d, 'xamppfiles')]); // macOS: /Applications/XAMPP/xamppfiles
  const root = roots.find((d) => win ? exists(pp.join(d, 'xampp-control.exe')) || exists(pp.join(d, 'mysql', 'bin', 'mysqld.exe')) : exists(pp.join(d, 'bin', 'mysqld')) || exists(pp.join(d, 'bin', 'httpd'))) || null;
  const services: StackService[] = [];
  if (root) {
    const j = (...p: string[]) => pp.join(root, ...p);
    const bin = win ? j('mysql', 'bin') : j('bin');
    const pma = exists(win ? j('phpMyAdmin') : j('phpmyadmin'));
    if (exists(pp.join(bin, `mysqld${win ? '.exe' : ''}`))) {
      const conf = win ? j('mysql', 'bin', 'my.ini') : j('etc', 'my.cnf');
      services.push(win ? {
        id: 'xampp-mysql', name: 'MySQL', cwd: j('mysql'), port: 3306, url: pma ? '/phpmyadmin/' : '',
        cmd: `& ${quoteArg(j('mysql', 'bin', 'mysqld.exe'), platform)} --defaults-file=${quoteArg(conf, platform)} --standalone`,
        stopCmd: `& ${quoteArg(j('mysql', 'bin', 'mysqladmin.exe'), platform)} -u root shutdown`,
        logs: [j('mysql', 'data', 'mysql_error.log')],
      } : {
        id: 'xampp-mysql', name: 'MySQL', cwd: root, port: 3306, url: pma ? '/phpmyadmin/' : '',
        cmd: `${quoteArg(j('bin', 'mysqld'), platform)}${exists(conf) ? ` --defaults-file=${quoteArg(conf, platform)}` : ''}`,
        stopCmd: `${quoteArg(j('bin', 'mysqladmin'), platform)} -u root shutdown`,
        logs: [j('var', 'mysql', `${host}.err`)],
      });
    }
    if (exists(win ? j('apache', 'bin', 'httpd.exe') : j('bin', 'httpd'))) services.push(win ? {
      id: 'xampp-apache', name: 'phpMyAdmin', cwd: j('apache'), port: 80, url: '/phpmyadmin/',
      cmd: `& ${quoteArg(j('apache', 'bin', 'httpd.exe'), platform)}`, stopCmd: '',
      logs: [j('apache', 'logs', 'error.log'), j('apache', 'logs', 'access.log')],
    } : {
      id: 'xampp-apache', name: 'phpMyAdmin', cwd: root, port: 80, url: '/phpmyadmin/',
      cmd: `${quoteArg(j('bin', 'httpd'), platform)} -DFOREGROUND`, stopCmd: '',
      logs: [j('logs', 'error_log'), j('logs', 'access_log')],
    });
    return { root, htdocs: j('htdocs'), mysqlBin: bin, services };
  }
  if (win) return { root: null, htdocs: null, mysqlBin: null, services };
  // No XAMPP: a MySQL/MariaDB from the package manager. Apache and phpMyAdmin are not detected here.
  const mysqld = which('mysqld') || which('mariadbd');
  const dump = which('mysqldump') || which('mariadb-dump');
  const admin = which('mysqladmin') || which('mariadb-admin');
  if (mysqld) services.push({
    id: 'xampp-mysql', name: 'MySQL', cwd: '', port: 3306, url: '', cmd: quoteArg(mysqld, platform),
    stopCmd: admin ? `${quoteArg(admin, platform)} -u root shutdown` : '', logs: [],
  });
  // ponytail: db.ts looks for `mysql`/`mysqldump` by name in this folder, so MariaDB-only installs (mariadb-dump) are not covered.
  return { root: null, htdocs: null, mysqlBin: dump && pp.basename(dump) === 'mysqldump' ? pp.dirname(dump) : null, services };
}
