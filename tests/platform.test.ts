import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import {
  autostartEntry, detectStack, exeCandidates, launcherScript, linuxTerminalArgs, macTerminalScript, parseDuration, parseLsof, parseNetstat,
  dropStandalone, parsePsInfo, parsePsTable, parseSs, parseWinTable, pickShell, quoteArg, shellSpec, wtArgs, UNKNOWN_PID,
} from '../platform.ts';

const ctx = { node: '/usr/local/bin/node', root: '/home/me/devdeck', data: '/home/me/devdeck/data', port: 4321 };

test('quoting survives apostrophes on every shell', () => {
  assert.equal(quoteArg("it's", 'win32'), "'it''s'");
  assert.equal(quoteArg("it's", 'linux'), `'it'\\''s'`);
  assert.equal(quoteArg('dev server', 'darwin'), "'dev server'");
  assert.equal(quoteArg('$(rm -rf ~)', 'linux'), "'$(rm -rf ~)'"); // no expansion inside single quotes
});

test('shell choice: $SHELL when usable, bash, then sh; login shell only on macOS terminals', () => {
  const has = (...files: string[]) => (f: string) => files.includes(f);
  assert.equal(pickShell({ SHELL: '/bin/zsh' }, has('/bin/zsh', '/bin/bash')), '/bin/zsh');
  assert.equal(pickShell({ SHELL: '/usr/sbin/nologin' }, has('/usr/sbin/nologin', '/bin/bash')), '/bin/bash');
  assert.equal(pickShell({ SHELL: 'zsh' }, has('/bin/bash')), '/bin/bash');
  assert.equal(pickShell({}, has()), '/bin/sh');
  assert.deepEqual(shellSpec('npm run dev', 'pty', 'linux', { SHELL: '/bin/zsh' }, has('/bin/zsh')), { file: '/bin/zsh', args: ['-c', 'npm run dev'] });
  assert.deepEqual(shellSpec(undefined, 'pty', 'darwin', { SHELL: '/bin/zsh' }, has('/bin/zsh')), { file: '/bin/zsh', args: ['-l'] });
  assert.deepEqual(shellSpec('npm run dev', 'pty', 'darwin', { SHELL: '/bin/zsh' }, has('/bin/zsh')).args, ['-l', '-c', 'npm run dev']);
  assert.deepEqual(shellSpec('mysqladmin shutdown', 'exec', 'linux'), { file: '/bin/sh', args: ['-c', 'mysqladmin shutdown'] });
  assert.deepEqual(shellSpec('x', 'pty', 'win32').args, ['-NoLogo', '-Command', 'x']);
  assert.deepEqual(shellSpec(undefined, 'pty', 'win32').args, ['-NoLogo']);
  assert.deepEqual(shellSpec('x', 'exec', 'win32').args, ['-NoProfile', '-Command', 'x']);
});

test('listening-port parsers: netstat, lsof, ss', () => {
  assert.deepEqual(parseNetstat([
    '  TCP    0.0.0.0:3306           0.0.0.0:0              LISTENING       4120',
    '  TCP    [::]:80                [::]:0                 LISTENING       99',
    '  TCP    127.0.0.1:5000         127.0.0.1:5001         ESTABLISHED     7',
  ].join('\n')), { 3306: 4120, 80: 99 });
  assert.deepEqual(parseLsof('p123\nn*:3000\nn[::1]:3000\np456\nn127.0.0.1:5173\nn*:8080\n'), { 3000: 123, 5173: 456, 8080: 456 });
  assert.deepEqual(parseSs([
    'State   Recv-Q  Send-Q   Local Address:Port   Peer Address:Port  Process',
    'LISTEN  0       511            0.0.0.0:3000        0.0.0.0:*      users:(("node",pid=1234,fd=19))',
    'LISTEN  0       128               [::]:22             [::]:*',
    'LISTEN  0       4096     127.0.0.53%lo:53          0.0.0.0:*      users:(("systemd-resolve",pid=800,fd=14),("x",pid=801,fd=3))',
  ].join('\n')), { 3000: 1234, 22: UNKNOWN_PID, 53: 800 });
  // Another user's socket has no users:(...) part; a known pid for the same port wins in either order.
  const other = (addr: string) => `LISTEN 0      4096   ${addr}       0.0.0.0:*`;
  const mine = (addr: string) => `${other(addr)}    users:(("node",pid=7,fd=1))`;
  assert.deepEqual(parseSs([other('0.0.0.0:5433'), other('127.0.0.53%lo:53'), other('*:3389'),
    other('0.0.0.0:80'), mine('[::]:80'), mine('0.0.0.0:81'), other('[::]:81')].join('\n')),
  { 5433: UNKNOWN_PID, 53: UNKNOWN_PID, 3389: UNKNOWN_PID, 80: 7, 81: 7 });
});

test('process parsers: ps table, ps info, durations, Windows table', () => {
  assert.equal(parseDuration('05:07'), 307);
  assert.equal(parseDuration('1:02:03'), 3723);
  assert.equal(parseDuration('2-01:00:00'), 2 * 86400 + 3600);
  assert.equal(parseDuration('1:01.50'), 61.5);
  const table = parsePsTable('    1     0  1024  0:01.50\n  200     1  2048  1:00:00\nnot a row\n');
  assert.deepEqual(table.get(200), { ppid: 1, mem: 2048 * 1024, cpu: 3600 * 1e7 });
  assert.equal(table.get(1)?.cpu, 1.5 * 1e7);
  assert.equal(table.size, 2);
  const info = parsePsInfo(' 300    01:00 /usr/local/bin/node\n 301 2-00:00:00 mysqld\n', 10_000_000);
  assert.deepEqual(info.get(300), { name: 'node', startedAt: 10_000_000 - 60_000 });
  assert.equal(info.get(301)?.name, 'mysqld');
  assert.deepEqual(parseWinTable('4,0,1000,5\r\n\r\n8,4,2000,6\r\n').get(8), { ppid: 4, mem: 2000, cpu: 6 });
});

test('Windows executables come from PATHEXT, only real .exe/.com', () => {
  assert.deepEqual(exeCandidates('git', ['C:\\bin'], 'win32', '.COM;.EXE;.BAT;.CMD').map((f) => f.replace(/\\/g, '/')), ['C:/bin/git.com', 'C:/bin/git.exe']);
  assert.deepEqual(exeCandidates('git', ['/usr/bin'], 'linux').map((f) => f.replace(/\\/g, '/')), ['/usr/bin/git']);
});

test('autostart entries per platform', () => {
  const linux = autostartEntry(ctx, 'linux', '/home/me', {});
  assert.equal(linux.file, '/home/me/.config/autostart/devdeck.desktop');
  assert.match(linux.content, /^\[Desktop Entry\]\nType=Application\n/);
  assert.match(linux.content, /Exec="\/home\/me\/devdeck\/data\/launch\.sh"/);
  assert.equal(autostartEntry(ctx, 'linux', '/home/me', { XDG_CONFIG_HOME: '/x/cfg' }).file, '/x/cfg/autostart/devdeck.desktop');
  assert.throws(() => autostartEntry({ ...ctx, data: '/home/me/we"ird/data' }, 'linux', '/home/me', {}), /characters/);
  const mac = autostartEntry({ ...ctx, root: '/Users/me/dev & deck' }, 'darwin', '/Users/me', {});
  assert.equal(mac.file, '/Users/me/Library/LaunchAgents/com.devdeck.app.plist');
  assert.match(mac.content, /<key>RunAtLoad<\/key><true\/>/);
  assert.match(mac.content, /<string>server\.ts<\/string>/);
  assert.match(mac.content, /<string>\/Users\/me\/dev &amp; deck<\/string>/);
  const win = autostartEntry({ ...ctx, node: 'C:\\node\\node.exe', root: 'C:\\dd' }, 'win32', 'C:\\Users\\me', { APPDATA: 'C:\\Users\\me\\AppData\\Roaming' });
  assert.equal(win.file, 'C:\\Users\\me\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\Devdeck.vbs');
  assert.match(win.content, /sh\.Run """C:\\node\\node\.exe"" --disable-warning=ExperimentalWarning server\.ts", 0, False/);
});

test('launcher scripts quote paths and open the browser only when asked', () => {
  const sh = launcherScript({ ...ctx, root: "/home/o'neil/dd" }, true, 'linux');
  assert.match(sh, /^#!\/bin\/sh\ncd '\/home\/o'\\''neil\/dd' \|\| exit 1\n/);
  assert.match(sh, /nohup '\/usr\/local\/bin\/node' --disable-warning=ExperimentalWarning server\.ts/);
  assert.match(sh, /xdg-open http:\/\/localhost:4321/);
  assert.match(launcherScript(ctx, true, 'darwin'), /\nopen http:\/\/localhost:4321/);
  assert.doesNotMatch(launcherScript(ctx, false, 'linux'), /xdg-open/);
});

test('external terminal commands per platform', () => {
  const tabs = [{ title: 'P / web', cwd: "/w/o'k", cmd: "npm run 'dev'" }];
  assert.deepEqual(wtArgs('my proj', [{ ...tabs[0], title: 'a;b' }, tabs[0]]).slice(0, 4), ['-w', 'my_proj', 'new-tab', '--title']);
  const mac = macTerminalScript([{ title: 't', cwd: '/w/a "b"', cmd: 'npm run dev' }]);
  assert.equal(mac[0], 'tell application "Terminal"');
  assert.equal(mac[2], `do script "cd '/w/a \\"b\\"' && npm run dev"`);
  assert.deepEqual(linuxTerminalArgs('/usr/bin/xterm', tabs[0]).slice(0, 3), ['-e', 'bash', '-c']);
  assert.deepEqual(linuxTerminalArgs('/usr/bin/gnome-terminal', tabs[0]).slice(0, 5), ['--title', 'P / web', '--working-directory', "/w/o'k", '--']);
});

test('stack detection: XAMPP layouts and a MySQL from the package manager', () => {
  const has = (...files: string[]) => (f: string) => files.includes(f);
  const lampp = detectStack(undefined, 'linux', has('/opt/lampp/bin/mysqld', '/opt/lampp/bin/httpd', '/opt/lampp/etc/my.cnf', '/opt/lampp/phpmyadmin'), () => null, 'box');
  assert.equal(lampp.root, '/opt/lampp');
  assert.equal(lampp.mysqlBin, '/opt/lampp/bin');
  assert.equal(lampp.htdocs, '/opt/lampp/htdocs');
  assert.deepEqual(lampp.services.map((s) => s.id), ['xampp-mysql', 'xampp-apache']);
  assert.equal(lampp.services[0].cmd, "'/opt/lampp/bin/mysqld' --defaults-file='/opt/lampp/etc/my.cnf'");
  assert.equal(lampp.services[0].url, '/phpmyadmin/');
  assert.equal(lampp.services[0].logs[0], '/opt/lampp/var/mysql/box.err');
  const mac = detectStack(undefined, 'darwin', has('/Applications/XAMPP/xamppfiles/bin/mysqld'), () => null);
  assert.equal(mac.root, '/Applications/XAMPP/xamppfiles');
  assert.deepEqual(mac.services.map((s) => s.id), ['xampp-mysql']);
  const win = detectStack(undefined, 'win32', has('C:\\xampp\\xampp-control.exe', 'C:\\xampp\\mysql\\bin\\mysqld.exe', 'C:\\xampp\\apache\\bin\\httpd.exe'));
  assert.equal(win.mysqlBin, 'C:\\xampp\\mysql\\bin');
  assert.equal(win.services[0].cmd, "& 'C:\\xampp\\mysql\\bin\\mysqld.exe' --defaults-file='C:\\xampp\\mysql\\bin\\my.ini' --standalone");
  assert.equal(win.services[1].cmd, "& 'C:\\xampp\\apache\\bin\\httpd.exe'");
  const which = (n: string) => ({ mariadbd: '/usr/sbin/mariadbd', mysqladmin: '/usr/bin/mysqladmin', mysqldump: '/usr/bin/mysqldump' })[n] || null;
  const pkg = detectStack(undefined, 'linux', has(), which);
  assert.equal(pkg.root, null);
  assert.equal(pkg.mysqlBin, '/usr/bin');
  assert.equal(pkg.services[0].cmd, "'/usr/sbin/mariadbd'");
  assert.equal(pkg.services[0].stopCmd, "'/usr/bin/mysqladmin' -u root shutdown");
  assert.deepEqual(detectStack(undefined, 'linux', has(), () => null).services, []);
  assert.deepEqual(detectStack(undefined, 'win32', has()).services, []);
});

test('a saved XAMPP MySQL command loses --standalone everywhere but Windows', () => {
  const saved = () => [{ id: 'xampp-mysql', cmd: "'/opt/lampp/bin/mysqld' --standalone --port=3307" }, { id: 'mine', cmd: 'x --standalone' }];
  const linux = saved();
  dropStandalone(linux, 'linux');
  assert.deepEqual(linux.map((s) => s.cmd), ["'/opt/lampp/bin/mysqld' --port=3307", 'x --standalone']);
  const win = saved();
  dropStandalone(win, 'win32');
  assert.deepEqual(win, saved());
});

test('launchers carry PORT, HOST and DEVDECK_DATA_DIR, escaped for their format', () => {
  const env = { PORT: '5000', HOST: `o'neil "<&> $HOME`, DEVDECK_DATA_DIR: 'relative' };
  const sh = launcherScript(ctx, false, 'linux', env);
  if (process.platform !== 'win32') {
    const exports = sh.split('\n').filter((l) => l.startsWith('export ')).join('\n');
    assert.equal(execFileSync('/bin/sh', ['-c', `${exports}\nprintf '%s|%s|%s' "$PORT" "$HOST" "$DEVDECK_DATA_DIR"`], { encoding: 'utf8' }),
      `5000|${env.HOST}|${ctx.data}`);
  }
  assert.ok(autostartEntry(ctx, 'linux', '/home/me', env).script!.content.includes("export PORT='5000'"));
  assert.ok(autostartEntry(ctx, 'darwin', '/Users/me', env).content.includes(`<key>HOST</key><string>o'neil &quot;&lt;&amp;&gt; $HOME</string>`));
  assert.ok(autostartEntry(ctx, 'win32', 'C:\\Users\\me', env).content.includes(`sh.Environment("PROCESS")("HOST") = "o'neil ""<&> $HOME"`));
  assert.doesNotMatch(launcherScript(ctx, false, 'linux', {}), /export/);
});
