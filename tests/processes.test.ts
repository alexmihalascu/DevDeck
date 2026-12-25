import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { syncBuiltinESMExports } from 'node:module';
import type { TestContext } from 'node:test';
import pty from '@lydell/node-pty';
import type { ClientMsg, Project, Service } from '../types.ts';

// core.ts reads the data folder on import, and an install exit saves the config: keep it away from the real one.
process.env.DEVDECK_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'devdeck-proc-'));
after(() => fs.rmSync(process.env.DEVDECK_DATA_DIR!, { recursive: true, force: true }));
const { clients, config } = await import('../core.ts');
const processes = await import('../processes.ts'); // docker and health are reassigned: read them through the module
const { DOCKER, handle, handlers, openWt, refreshDocker, restartService, startService, terms } = processes;

/** Fake ptys and programs: nothing real is spawned or signalled (pid 1 is refused by killTree). */
function fakes(t: TestContext, reply: (file: string, args: string[]) => [Error | null, string, string?] = () => [null, '']) {
  const original = { services: config.services, projects: config.projects };
  const spawns: string[][] = [];
  const execs: string[][] = [];
  const exits: ((event: { exitCode: number }) => void)[] = [];
  const datas: ((data: string) => void)[] = [];
  const envs: (NodeJS.ProcessEnv | undefined)[] = [];
  t.mock.method(childProcess, 'execFile', (file: string, args: string[], ...rest: unknown[]) => {
    execs.push([file, ...args]);
    envs.push((rest[0] as { env?: NodeJS.ProcessEnv } | undefined)?.env);
    const cb = rest.at(-1);
    if (typeof cb === 'function') { const [e, so, se] = reply(file, args); queueMicrotask(() => cb(e, so, se || '')); }
    return {};
  });
  syncBuiltinESMExports();
  t.mock.method(pty, 'spawn', (_file: string, args: string[]) => {
    spawns.push(args);
    return { pid: 1, onData: (cb: (data: string) => void) => datas.push(cb), onExit: (cb: (event: { exitCode: number }) => void) => exits.push(cb), write: () => {}, resize: () => {} };
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devdeck-app-'));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts: { dev: 'x' }, dependencies: { dep: '1' } }));
  t.after(() => {
    for (const rec of terms.values()) clearTimeout(rec.forceKill);
    terms.clear(); Object.assign(config, original); fs.rmSync(dir, { recursive: true, force: true });
    t.mock.restoreAll(); syncBuiltinESMExports();
  });
  return { spawns, execs, exits, datas, envs, dir };
}
const svcOf = (patch: Partial<Service>): Service => ({ id: 'fixture', name: 'Fixture', cmd: 'svc-cmd', stopCmd: '', cwd: '', port: null, logs: [], url: '', autostart: false, ...patch });
const projectOf = (dir: string, install: 'ok' | 'missing', services: string[] = []) =>
  ({ id: 'p', name: 'P', path: dir, services, db: null, apps: [{ id: 'a', name: 'a', path: dir, pm: 'npm', autostart: 'dev', install }] }) as unknown as Project;

test('stop all cancels a start that is still waiting for its services, but not a later one', async (t) => {
  const { spawns, dir } = fakes(t);
  config.services = [svcOf({})];
  config.projects = [projectOf(dir, 'ok', ['fixture'])];
  for (const msg of [{ t: 'startAll', projectId: 'p' }, { t: 'spawn', appId: 'a', script: 'dev' }] as ClientMsg[]) {
    const pending = handle(msg);
    await handle({ t: 'stopAll', projectId: 'p' });
    await pending;
    assert.equal(spawns.length, 0, msg.t);
  }
  await handle({ t: 'startAll', projectId: 'p' });
  assert.equal(spawns.length, 2, 'service and script');
});

test('restarting an install does not run its follow-up until the new install finishes', async (t) => {
  const { spawns, exits, dir } = fakes(t);
  config.services = [];
  config.projects = [projectOf(dir, 'missing')];
  await handle({ t: 'startAll', projectId: 'p' });
  const id = [...terms.keys()][0];
  fs.mkdirSync(path.join(dir, 'node_modules', 'dep'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'node_modules', 'dep', 'package.json'), '{}');
  await handle({ t: 'restart', id });
  exits[0]({ exitCode: 1 });
  assert.equal(spawns.length, 2, 'only the new install');
  assert.equal(config.projects[0].apps[0].install, 'missing');
  exits[1]({ exitCode: 0 });
  assert.equal(config.projects[0].apps[0].install, 'ok');
  assert.equal(spawns.length, 3, 'now the script');
});

test("a port held by another user's process: no process lookup, no kill, no restart", { skip: process.platform !== 'linux' }, async (t) => {
  const { spawns, execs } = fakes(t, (file) => [null, file === 'ss' ? 'LISTEN 0 4096 0.0.0.0:5999 0.0.0.0:*' : '']);
  config.services = [svcOf({ port: 5999, cmd: 'mysqld', stopCmd: 'stop-it' })];
  await assert.rejects(restartService('fixture'), /unidentified/);
  assert.deepEqual(processes.health[5999], { pid: -1, name: null, startedAt: null });
  const errors: string[] = [];
  await handle({ t: 'killPid', pid: -1 }, (e) => errors.push(e));
  assert.equal(errors.length, 1);
  assert.ok(execs.every(([file]) => file === 'ss'), JSON.stringify(execs));
  assert.equal(spawns.length, 0);
});

test("a failed docker action rejects with docker's message and still refreshes the list", { skip: !DOCKER }, async (t) => {
  const { execs } = fakes(t, (_f, args) => args[0] === 'ps'
    ? [null, JSON.stringify({ ID: 'abc123', Names: 'db', State: 'exited' })]
    : [new Error('exit 1'), '', 'port is already allocated\n']);
  const client = { send: () => {}, bufferedAmount: 0 } as never;
  clients.add(client);
  t.after(() => clients.delete(client));
  await refreshDocker();
  assert.equal(processes.docker.containers[0]?.ID, 'abc123');
  const errors: string[] = [];
  await handle({ t: 'docker', action: 'start', id: 'abc123' }, (e) => errors.push(e));
  assert.deepEqual(errors, ['port is already allocated']);
  assert.equal(execs.filter((x) => x[1] === 'ps').length, 2);
});

test('malformed and inherited WebSocket commands cannot reach handlers or crash the server', async () => {
  for (const msg of [
    { t: '__defineGetter__' }, { t: 'constructor' },
    { t: 'input', id: '1', data: { bad: true } },
    { t: 'resize', id: '1', cols: 2.5, rows: 30 },
    { t: 'resize', id: '1', cols: 1000000, rows: 30 },
    { t: 'killPid', pid: -1 }, { t: 'spawn', appId: 5 },
  ]) {
    const errors: string[] = [];
    await handle(msg as ClientMsg, (error) => errors.push(error));
    assert.equal(errors.length, 1, JSON.stringify(msg));
  }
});

test('both synchronous and asynchronous terminal failures return an error', async (t) => {
  const errors: string[] = [];
  t.mock.method(handlers, 'startService', () => { throw new Error('sync spawn failure'); });
  t.mock.method(handlers, 'restartService', async () => { throw new Error('async restart failure'); });
  await handle({ t: 'startService', serviceId: 'service' }, (e) => errors.push(e));
  await handle({ t: 'restartService', serviceId: 'service' }, (e) => errors.push(e));
  assert.deepEqual(errors, ['sync spawn failure', 'async restart failure']);
});

test('service restart uses edited configuration and close cancels a pending restart', async (t) => {
  const original = config.services;
  config.services = [];
  const calls: string[][] = [];
  const exits: ((event: { exitCode: number }) => void)[] = [];
  t.mock.method(childProcess, 'execFile', (_file: string, _args: string[], ...rest: unknown[]) => {
    const cb = rest.at(-1);
    if (typeof cb === 'function') cb(null, '', '');
    return {};
  });
  syncBuiltinESMExports();
  t.mock.method(pty, 'spawn', (_file: string, args: string[]) => {
    calls.push(args);
    return {
      pid: 999999, onData: () => {}, onExit: (cb: (event: { exitCode: number }) => void) => exits.push(cb),
      write: () => {}, resize: () => {},
    };
  });
  t.after(() => {
    for (const rec of terms.values()) clearTimeout(rec.forceKill);
    terms.clear(); config.services = original;
    t.mock.restoreAll(); syncBuiltinESMExports();
  });
  const svc: Service = { id: 'fixture', name: 'Fixture', cmd: 'old-command', stopCmd: '', cwd: '', port: null, logs: [], url: '', autostart: false };
  config.services.push(svc);
  startService(svc.id);
  svc.cmd = 'new-command';
  await handle({ t: 'restartService', serviceId: svc.id });
  assert.equal(calls.length, 1, 'wait for the old process to exit');
  exits[0]({ exitCode: 0 });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].at(-1), 'new-command');
  const id = [...terms.keys()][0];
  await handle({ t: 'restartService', serviceId: svc.id });
  await handle({ t: 'close', id });
  exits[1]({ exitCode: 0 });
  assert.equal(calls.length, 2, 'close must not spawn an orphan replacement');
  assert.equal(terms.size, 0);
});

test('Windows Terminal args escape ";" in names and paths so a project cannot add wt subcommands', { skip: process.platform !== 'win32' }, (t) => {
  const original = config.projects;
  let args: string[] = [];
  t.mock.method(childProcess, 'execFile', (_file: string, a: string[]) => { args = a; return {}; });
  syncBuiltinESMExports();
  t.after(() => { config.projects = original; t.mock.restoreAll(); syncBuiltinESMExports(); });
  config.projects = [{ id: 'p', name: 'P', apps: [{ id: 'a', name: 'x;new-tab evil', path: 'C:\\w;y', pm: 'npm', autostart: 'dev' }] } as never];
  assert.equal(openWt('p'), true);
  assert.ok(args.every((x, i) => x === ';' || i === 0 || !/(^|[^\\]);/.test(x)), args.join(' | '));
});

test('a start during a stop runs after it, a later stop cancels it; the MySQL password travels in the environment', async (t) => {
  const { spawns, execs, exits, envs } = fakes(t);
  const mysql = config.mysql;
  t.after(() => { config.mysql = mysql; });
  config.mysql = { user: 'root', password: 's3cret' };
  config.services = [svcOf({ id: 'xampp-mysql', stopCmd: 'stop-it' })];
  startService('xampp-mysql');
  await handle({ t: 'stopService', serviceId: 'xampp-mysql' });
  assert.equal(envs.at(-1)?.MYSQL_PWD, 's3cret');
  assert.ok(!execs.flat().join(' ').includes('s3cret'));
  startService('xampp-mysql');
  assert.equal(spawns.length, 1);
  exits[0]({ exitCode: 0 });
  assert.equal(spawns.length, 2);
  await handle({ t: 'stopService', serviceId: 'xampp-mysql' });
  startService('xampp-mysql');
  await handle({ t: 'stopService', serviceId: 'xampp-mysql' });
  exits[1]({ exitCode: 0 });
  assert.equal(spawns.length, 2);

  config.services = [svcOf({ stopCmd: 'stop-it' })];
  startService('fixture');
  await handle({ t: 'stopService', serviceId: 'fixture' });
  assert.equal(envs.at(-1), undefined, 'only MySQL gets the password');
});

test('Start all waits out a service that is still stopping and starts it again', { skip: process.platform !== 'linux' }, async (t) => {
  const { spawns, exits, dir } = fakes(t, (file) => [null, file === 'ss' ? 'LISTEN 0 1 127.0.0.1:5998 0.0.0.0:*' : '']);
  config.services = [svcOf({ port: 5998, stopCmd: 'stop-it' })];
  config.projects = [projectOf(dir, 'ok', ['fixture'])];
  startService('fixture');
  await handle({ t: 'stopService', serviceId: 'fixture' });
  setTimeout(() => exits[0]({ exitCode: 0 }), 100);
  await handle({ t: 'startAll', projectId: 'p' });
  assert.equal(spawns.length, 3, 'service, service again, script');
});

test('Start all during a running install still starts the script afterwards', async (t) => {
  const { spawns, exits, dir } = fakes(t);
  config.services = [];
  config.projects = [projectOf(dir, 'missing')];
  await handle({ t: 'install', appId: 'a' });
  await handle({ t: 'startAll', projectId: 'p' });
  assert.equal(spawns.length, 1);
  fs.mkdirSync(path.join(dir, 'node_modules', 'dep'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'node_modules', 'dep', 'package.json'), '{}');
  exits[0]({ exitCode: 0 });
  assert.equal(spawns.length, 2);
  assert.match(spawns[1].at(-1)!, /run .*dev/);
});

test('a port split across output chunks is recorded whole', (t) => {
  const { datas } = fakes(t);
  config.services = [svcOf({})];
  startService('fixture');
  const rec = [...terms.values()][0];
  datas[0]('Local: http://localhost:51');
  assert.equal(rec.port, 51, 'nothing follows yet');
  datas[0]('73\x1b[');
  datas[0]('22m/\n');
  assert.equal(rec.port, 5173);
  datas[0]('http://localhost:9999/\nError: listen EADDRINUSE :::30');
  datas[0]('00\n');
  assert.deepEqual([rec.port, rec.conflict], [5173, 3000]);
});

test('freeing a port tolerates the jitter of ps start times but refuses a different process', { skip: process.platform !== 'linux' }, async (t) => {
  let pid = 0, etime = '';
  fakes(t, (file) => [null, file === 'ss' ? `LISTEN 0 1 127.0.0.1:5997 0.0.0.0:* users:(("node",pid=${pid},fd=3))` : file === 'ps' ? `${pid} ${etime} node` : '']);
  config.services = [svcOf({ port: 5997 })];
  const start = () => {
    const child = childProcess.spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    t.after(() => child.kill('SIGKILL'));
    return { child, gone: new Promise((r) => child.on('exit', (_c, signal) => r(signal))) };
  };
  const free = async () => { const errors: string[] = []; await handle({ t: 'killPid', pid }, (e) => errors.push(e)); return errors; };

  const other = start();
  pid = other.child.pid!; etime = '10:00';
  await processes.checkHealth();
  etime = '00:05'; // a younger process now holds the PID
  assert.match((await free())[0], /could not be verified/);
  assert.equal(other.child.signalCode, null);

  const same = start();
  pid = same.child.pid!; etime = '00:10';
  await processes.checkHealth();
  etime = '00:11';
  assert.deepEqual(await free(), []);
  assert.equal(await same.gone, 'SIGTERM');
});

test('shutdown sends SIGTERM to every tree, waits once, then kills what is left', { skip: process.platform === 'win32' }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devdeck-kill-'));
  const services = config.services;
  const file = (name: string) => path.join(dir, name);
  fs.writeFileSync(file('app.cjs'), `const fs = require('fs'), [name, stubborn] = process.argv.slice(2);
    process.on('SIGHUP', () => {});
    process.on('SIGTERM', () => { fs.writeFileSync(__dirname + '/' + name + '.term', ''); if (!stubborn) process.exit(0); });
    fs.writeFileSync(__dirname + '/' + name + '.pid', String(process.pid));
    setInterval(() => {}, 1000);`);
  const names = ['polite', 'stubborn'];
  const pids = () => names.map((n) => Number(fs.readFileSync(file(`${n}.pid`), 'utf8')));
  t.after(() => {
    try { for (const pid of pids()) try { process.kill(pid, 'SIGKILL'); } catch {} } catch {}
    config.services = services; terms.clear(); fs.rmSync(dir, { recursive: true, force: true });
  });
  config.services = names.map((n) => svcOf({ id: n, cmd: `'${process.execPath}' '${file('app.cjs')}' ${n} ${n === 'stubborn' ? '1' : ''}` }));
  for (const n of names) startService(n);
  for (let i = 0; i < 200 && !names.every((n) => fs.existsSync(file(`${n}.pid`))); i++) await new Promise((r) => setTimeout(r, 50));
  const running = pids();
  const started = Date.now();
  processes.killAll();
  assert.ok(Date.now() - started < 8000);
  for (const n of names) assert.ok(fs.existsSync(file(`${n}.term`)), `${n} got SIGTERM`);
  await new Promise((r) => setTimeout(r, 300));
  for (const pid of running) assert.throws(() => process.kill(pid, 0), `${pid} is gone`);
});

// ---------- health check after a deploy, with real processes ----------
const TIMINGS = { settle: 1500, port: 2500, poll: 100, install: 20_000 };
/** `npm run dev` runs app.js, which does what the file `mode` says when it starts. */
const APP = `const fs = require('fs'), net = require('net');
const mode = fs.readFileSync('mode', 'utf8');
const url = (p) => console.log('\\x1b[32mLocal:\\x1b[0m http://localhost:' + p + '/');
const stay = () => setInterval(() => {}, 1000);
if (mode === 'old') { process.on('SIGTERM', () => { console.log('OLD OUTPUT'); setTimeout(() => process.exit(7), 700); }); url(11); stay(); }
if (mode === 'serve') { const s = net.createServer().listen(0, '127.0.0.1', () => url(s.address().port)); }
if (mode === 'silent') { url(11); stay(); }
if (mode.startsWith('foreign ')) { url(mode.slice(8)); stay(); }
if (mode === 'portless') stay();
if (mode === 'conflict') { console.log('Error: listen EADDRINUSE: address already in use :::4123'); stay(); }
if (mode === 'crash') { console.log('\\x1b[31mBOOM\\x1b[0m'); process.exit(3); }`;

async function app(t: TestContext) {
  const original = { services: config.services, projects: config.projects };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devdeck-health-'));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts: { dev: 'node app.js' } }));
  fs.writeFileSync(path.join(dir, 'app.js'), APP);
  config.services = [];
  config.projects = [{ id: 'h', name: 'H', path: dir, db: null, apps: [{ id: 'h', name: 'web', path: dir, pm: 'npm', autostart: 'dev', install: 'ok' }] }] as unknown as Project[];
  t.after(async () => {
    await handle({ t: 'stopAll', projectId: 'h' });
    for (let i = 0; i < 100 && [...terms.values()].some((r) => r.pty); i++) await new Promise((r) => setTimeout(r, 50));
    terms.clear(); Object.assign(config, original); fs.rmSync(dir, { recursive: true, force: true });
  });
  const mode = (m: string) => fs.writeFileSync(path.join(dir, 'mode'), m);
  const log: string[] = [];
  const restart = (signal?: AbortSignal, timings = TIMINGS) => processes.restartProject('h', (l) => log.push(l), signal, timings);
  const rec = () => [...terms.values()][0];
  const printed = async (re: RegExp) => { for (let i = 0; i < 200 && !re.test(rec()?.buf || ''); i++) await new Promise((r) => setTimeout(r, 50)); assert.match(rec().buf, re); };
  return { mode, log, restart, rec, printed };
}

test('health: a crash fails with the output of that run only; the old run\'s exit, port and output are not the new one\'s', async (t) => {
  const { mode, log, restart, rec, printed } = await app(t);
  mode('old');
  await handle({ t: 'spawn', appId: 'h', script: 'dev' });
  await printed(/localhost:11/);
  mode('serve');
  await restart();
  assert.match(log.join('\n'), /is up on port \d{2,}/);
  assert.match(rec().buf, /OLD OUTPUT/);
  mode('crash');
  await assert.rejects(restart(), (e: Error) => {
    assert.match(e.message, /^"web : dev" exited with code 3\.\nOutput of this run:\n[\s\S]*BOOM/);
    assert.doesNotMatch(e.message, /OLD OUTPUT|Local:|\x1b/);
    return true;
  });
});

test('health: a port must answer and belong to the script; no port means staying up', async (t) => {
  const { mode, log, restart } = await app(t);
  mode('portless');
  await restart(); // nothing was running: the auto-start script
  assert.match(log.join('\n'), /still running/);
  mode('silent');
  await assert.rejects(restart(), /announced port 11, but nothing answers/);
  const other = net.createServer();
  await new Promise<void>((r) => other.listen(0, '127.0.0.1', r));
  t.after(() => other.close());
  mode(`foreign ${(other.address() as net.AddressInfo).port}`);
  await restart(); // docker compose and self-daemonizing servers answer from outside the script's tree
  assert.match(log.join('\n'), /is answered by .*, not by the script itself/);
  mode('conflict'); // stays alive without listening, as a file watcher does
  await assert.rejects(restart(), /cannot listen: port 4123 is already in use/);
});

test('health: what the user stops or closes is not a failure; cancel ends the wait and leaves the script running', async (t) => {
  const { mode, log, restart, rec, printed } = await app(t);
  const slow = { ...TIMINGS, settle: 30_000 };
  mode('serve');
  await handle({ t: 'spawn', appId: 'h', script: 'dev' });
  await printed(/localhost/);
  mode('portless');
  const newRun = async (run: number) => { for (let i = 0; i < 200 && !(rec().run === run && rec().status === 'running'); i++) await new Promise((r) => setTimeout(r, 25)); };
  const stopped = restart(undefined, slow);
  await newRun(2);
  await handle({ t: 'kill', id: rec().id });
  await stopped;
  assert.match(log.join('\n'), /was stopped during the health check/);

  await handle({ t: 'restart', id: rec().id });
  await newRun(3);
  const cancel = new AbortController();
  const waiting = restart(cancel.signal, slow);
  await newRun(4);
  cancel.abort('ann');
  await assert.rejects(waiting);
  assert.equal(rec().status, 'running');
  assert.equal(rec().killed, false);

  const closing = restart(undefined, slow);
  await newRun(5);
  await handle({ t: 'close', id: rec().id });
  await closing;
  assert.match(log.join('\n'), /was closed during the health check/);
});

test('health: an install that precedes the script is waited for, and its failure fails the check', async (t) => {
  const { mode, log, restart } = await app(t);
  const dir = config.projects[0].path;
  mode('portless');
  const pkg = (extra: object) => fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts: { dev: 'node app.js', ...extra } }));
  config.projects[0].apps[0].install = 'missing';
  Object.assign(process.env, { npm_config_audit: 'false', npm_config_fund: 'false', npm_config_update_notifier: 'false' });
  pkg({ postinstall: 'node -e "process.exit(1)"' });
  await assert.rejects(restart(), /"web : install" exited with code/);
  pkg({});
  await restart();
  assert.match(log.join('\n'), /"web : dev" is still running/);
});

test("health: the check waits for the old run to go down, and its late exit and output are not the new one's", async (t) => {
  const { datas, exits, dir } = fakes(t);
  config.services = [];
  config.projects = [projectOf(dir, 'ok')];
  await handle({ t: 'spawn', appId: 'a', script: 'dev' });
  const log: string[] = [];
  const waiting = processes.restartProject('p', (l) => log.push(l), undefined, { settle: 100, port: 1000, poll: 20, install: 1000 });
  await new Promise((r) => setTimeout(r, 200)); // the old process takes its time
  exits[0]({ exitCode: 7 });
  datas[0]('OLD http://localhost:11/\n');
  await waiting;
  assert.match(log.join('\n'), /is still running/);
  assert.doesNotMatch(log.join('\n'), /was (restarted|stopped)/);
  const rec = [...terms.values()][0];
  assert.deepEqual([rec.port, rec.out], [null, '']);
});
