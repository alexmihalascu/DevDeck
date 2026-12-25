// Everything that runs: terminals (scripts, shells, services), port health, CPU/RAM, Docker.
import os from 'node:os';
import { execFile } from 'node:child_process';
import pty, { type IPty } from '@lydell/node-pty';
import { readScripts, runCmd, installState, PMS, isForeign, exeName, sameProgram } from './scan.ts';
import {
  shellSpec, quoteArg, runShell, runShellSync, killTree as killProcessTree, killTreesSync, listeningPids, processInfo, processTable,
  findExe, dockerFallback, openTerminal, jobPids,
} from './platform.ts';
import { config, save, findApp, broadcast, clients, isDir, ROOT } from './core.ts';
import type { ClientMsg, DockerContainer, Project, DockerState, Health, History, Machine, PackageManager, PortOwner, Stats, TermMeta } from './types.ts';

const BUF_LIMIT = 200_000;
export const SERVICES = '__services'; // pseudo project that groups service terminals

/** A terminal Devdeck owns. Survives restarts of its process (same id, same tab). */
interface Term {
  id: string;
  projectId: string;
  title: string;
  buf: string;
  cwd: string;
  appId?: string;
  serviceId?: string;
  script?: string | null;
  pm?: PackageManager;
  cmd?: string;
  stopCmd?: string | null;
  fixedPort?: number | null;
  install?: boolean;
  /** Install terminals only: script to start once the install succeeds (boot start of a project without node_modules). */
  then?: string;
  pty?: IPty | null;
  status?: 'running' | 'exited';
  code?: number | null;
  port?: number | null;
  conflict?: number | null;
  killed?: boolean;
  restart?: boolean;
  closing?: boolean;
  startedAt?: number;
  endedAt?: number | null;
  cols?: number;
  rows?: number;
  forceKill?: NodeJS.Timeout;
  /** Counts the processes this terminal has had, so a wait can tell a new run from the one before it. */
  run?: number;
  /** Output of the current run only (the tail of it). */
  out?: string;
  /** Signal that ended the run, 0 when it exited by itself. */
  signal?: number;
  /** Why the last restart could not start a process. */
  error?: string;
}

export const terms = new Map<string, Term>();
let nextId = 1;

export const meta = (r: Term): TermMeta => ({
  id: r.id, appId: r.appId, projectId: r.projectId, serviceId: r.serviceId, title: r.title, script: r.script,
  status: r.status || 'exited', code: r.code ?? null, port: r.port ?? null, killed: !!r.killed,
  startedAt: r.startedAt, endedAt: r.endedAt, conflict: r.conflict,
});
const CONFLICT_RE = /EADDRINUSE[^\n]*?:(\d{2,5})(?!\d)|address already in use[^\n]*?:(\d{2,5})(?!\d)|port (\d{2,5}) is (?:already )?in use/i;
const PORT_RE = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):(\d{2,5})(?!\d)/;
const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(\x07|\x1b\\)/g, '');
// An escape sequence cut off by the chunk boundary must not read as "something follows the port".
const CUT_ESCAPE_RE = /\x1b(\[[0-9;?]*)?$/;
const scriptCmd = (pm: PackageManager, script: string) => runCmd(pm, script).map((x, i) => i === 2 ? quoteArg(x) : x).join(' ');

function startPty(rec: Term) {
  const cmd = rec.cmd || (rec.script && rec.pm ? scriptCmd(rec.pm, rec.script) : '');
  const { file, args } = shellSpec(cmd, 'pty');
  const p = pty.spawn(file, args, {
    name: 'xterm-256color', cols: rec.cols || 120, rows: rec.rows || 30, cwd: rec.cwd,
    env: { ...process.env, FORCE_COLOR: '1' },
  });
  Object.assign(rec, { pty: p, status: 'running', code: null, port: rec.fixedPort || null, killed: false, startedAt: Date.now(), endedAt: null, conflict: null });
  const run = rec.run = (rec.run || 0) + 1;
  Object.assign(rec, { out: '', signal: 0, error: undefined });
  // Only inspect output from this run: the old buffer may still contain the previous run's URL/port.
  let fresh = '';
  // The number was the last thing printed: it is recorded, but the next chunk may still add digits to it.
  let portOpen = false, conflictOpen = false;
  p.onData((data) => {
    rec.buf = (rec.buf + data).slice(-BUF_LIMIT);
    broadcast({ t: 'output', id: rec.id, data });
    if (rec.run !== run) return; // late output of a replaced run says nothing about the new one
    rec.out = ((rec.out || '') + data).slice(-4000);
    if (!rec.port || !rec.conflict || portOpen || conflictOpen) {
      fresh = (fresh + data).slice(-4000);
      const tail = stripAnsi(fresh).replace(CUT_ESCAPE_RE, '');
      const open = (m: RegExpMatchArray) => (m.index ?? 0) + m[0].length === tail.length;
      const m = (!rec.port || portOpen) && tail.match(PORT_RE);
      if (m) {
        portOpen = open(m);
        if (rec.port !== Number(m[1])) { rec.port = Number(m[1]); broadcast({ t: 'term', term: meta(rec) }); }
      }
      const c = (!rec.conflict || conflictOpen) && tail.match(CONFLICT_RE);
      if (c) {
        conflictOpen = open(c);
        const port = Number(c[1] || c[2] || c[3]);
        if (rec.conflict !== port) { rec.conflict = port; broadcast({ t: 'term', term: meta(rec) }); checkHealth(); }
      }
    }
  });
  p.onExit(({ exitCode, signal }) => {
    if (rec.pty !== p) return; // stale exit from a pty that was already replaced
    clearTimeout(rec.forceKill);
    Object.assign(rec, { pty: null, status: 'exited', code: exitCode, signal: signal || 0, endedAt: Date.now(), port: null });
    if (rec.closing) {
      rec.then = undefined;
      terms.delete(rec.id);
      broadcast({ t: 'closed', id: rec.id });
      return;
    }
    if (rec.restart) {
      rec.restart = false;
      const line = '\r\n\x1b[2m--- restart ---\x1b[0m\r\n';
      rec.buf += line;
      broadcast({ t: 'output', id: rec.id, data: line });
      try { if (rec.serviceId) startService(rec.serviceId); else startPty(rec); }
      catch (e) { rec.error = (e as Error).message; broadcast({ t: 'error', message: rec.error }); }
    }
    // A restarted install is running again: its follow-up waits for that run to finish.
    if (rec.install && !rec.pty) {
      try {
        const { app } = findApp(rec.appId);
        if (app) { app.install = installState(app.path); save(); broadcast({ t: 'config' }); }
        const next = rec.then;
        rec.then = undefined;
        if (next && app?.install === 'ok') spawnTerm(rec.appId as string, next);
      } catch (e) { broadcast({ t: 'error', message: (e as Error).message }); }
    }
    broadcast({ t: 'term', term: meta(rec) });
  });
  broadcast({ t: 'term', term: meta(rec) });
}

function installApp(appId: string, then?: string) {
  const { project, app } = findApp(appId);
  if (!project || !app || !['npm', 'pnpm', 'yarn', 'bun'].includes(app.pm)) return;
  let rec = [...terms.values()].find((r) => r.appId === appId && r.install);
  if (rec?.status === 'running') {
    if (then) rec.then = then; // follow up on the install already under way
    if (rec.killed) startAfterStop(rec);
    return;
  }
  if (!rec) {
    rec = { id: String(nextId++), appId, projectId: project.id, install: true, cwd: app.path, buf: '', title: `${app.name} : install` };
    terms.set(rec.id, rec);
  }
  rec.cmd = `${app.pm} install`;
  rec.then = then;
  startPty(rec);
}

// A start that arrives while the process is still going down runs once it is gone; a later stop or close cancels it.
const startAfterStop = (rec: Term) => { rec.restart = true; rec.closing = false; };

function spawnTerm(appId: string, script: string | null) {
  const { project, app } = findApp(appId);
  if (!project || !app) return;
  if (script) {
    // Re-read package.json: only real scripts with a known package manager ever reach the shell.
    if (!PMS.includes(app.pm) || !readScripts(app.path, app.pm)?.includes(script)) return;
    const existing = [...terms.values()].find((r) => r.appId === appId && r.script === script);
    if (existing) { if (existing.status !== 'running') startPty(existing); else if (existing.killed) startAfterStop(existing); return; }
  }
  const rec: Term = {
    id: String(nextId++), appId, projectId: project.id, script, pm: app.pm, cwd: app.path, buf: '',
    title: `${app.name}${script ? ` : ${script}` : ' : shell'}`,
  };
  terms.set(rec.id, rec);
  try { startPty(rec); } // e.g. missing cwd: no ghost tab
  catch (e) { terms.delete(rec.id); throw new Error(`"${rec.title}" could not start: ${(e as Error).message}`); }
}

// XAMPP's stop command is mysqladmin, which needs the password set in Devdeck: via the environment, never argv.
const stopEnv = (serviceId: string | undefined): { env?: NodeJS.ProcessEnv } =>
  serviceId === 'xampp-mysql' && config.mysql?.password ? { env: { ...process.env, MYSQL_PWD: config.mysql.password } } : {};

// Killing the shell leaves its children (node, vite, ...) holding ports, so kill the whole tree.
const forceKill = (rec: Term) => rec.pty && killProcessTree(rec.pty.pid);
function killTree(rec: Term) {
  if (!rec.pty) return;
  rec.killed = true;
  // Services like MySQL get a graceful stop command first; hard kill only if it hangs.
  if (!rec.stopCmd) { forceKill(rec); return; }
  runShell(rec.stopCmd, { cwd: rec.cwd, ...stopEnv(rec.serviceId) }, () => {});
  clearTimeout(rec.forceKill);
  rec.forceKill = setTimeout(() => forceKill(rec), 15000);
}

export function startService(serviceId: string) {
  const svc = config.services.find((s) => s.id === serviceId);
  if (!svc) return;
  let rec = [...terms.values()].find((r) => r.serviceId === serviceId);
  if (rec?.status === 'running') { if (rec.killed) startAfterStop(rec); return; }
  if (!rec) {
    rec = { id: String(nextId++), serviceId, projectId: SERVICES, buf: '', title: svc.name, cwd: ROOT };
    terms.set(rec.id, rec);
  }
  // Re-read the definition on every start so edits apply.
  Object.assign(rec, { title: svc.name, cmd: svc.cmd, stopCmd: svc.stopCmd || null, cwd: isDir(svc.cwd) ? svc.cwd : ROOT, fixedPort: svc.port || null });
  startPty(rec);
}

const serviceRestarts = new Map<string, Promise<void>>();
/** Restart only the configured service; an unrelated listener is never terminated. */
export function restartService(serviceId: string): Promise<void> {
  const existing = serviceRestarts.get(serviceId);
  if (existing) return existing;
  const job = (async () => {
    const svc = config.services.find((s) => s.id === serviceId);
    if (!svc) throw new Error('Unknown service');
    const rec = [...terms.values()].find((r) => r.serviceId === serviceId);
    if (rec?.pty) { rec.restart = true; rec.closing = false; killTree(rec); return; }
    await checkHealth();
    const owner = svc.port && health[svc.port];
    if (owner) {
      const expected = exeName(svc.cmd);
      if (owner.foreign || !owner.name || !expected || !sameProgram(expected, owner.name)) throw new Error(`Port ${svc.port} belongs to another or unidentified process. Restart refused.`);
      if (!svc.stopCmd || !svc.port) throw new Error('An external service needs a stop command and a port to restart.');
      await new Promise<void>((resolve, reject) => runShell(svc.stopCmd, { cwd: isDir(svc.cwd) ? svc.cwd : ROOT, timeout: 15000, ...stopEnv(svc.id) },
        (err, _out, stderr) => err ? reject(new Error(stderr.trim() || err.message)) : resolve()));
      let stopped = false;
      for (let i = 0; i < 60; i++) {
        const current = (await listeningPids())[svc.port];
        if (!current) { stopped = true; break; }
        if (current !== owner.pid) throw new Error(`Port ${svc.port} changed owners. Restart cancelled.`);
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      if (!stopped) throw new Error('Service did not stop within 30 seconds. Restart cancelled.');
    }
    startService(serviceId);
  })();
  serviceRestarts.set(serviceId, job);
  void job.finally(() => serviceRestarts.delete(serviceId)).catch(() => {});
  return job;
}

export function killAll() {
  const running = [...terms.values()].filter((r) => r.pty);
  // Services like MySQL get their graceful stop command first, so shutdown never corrupts data.
  for (const rec of running) if (rec.stopCmd) try { runShellSync(rec.stopCmd, { cwd: rec.cwd, timeout: 10000, ...stopEnv(rec.serviceId) }); } catch {}
  killTreesSync([...running.map((r) => r.pty!.pid), ...jobPids]); // jobPids: a deploy's install or build
}

/** Project "Start all": its services first (waiting for their ports), then its starred scripts. */
/** Services a project needs: the ones ticked in its Overview, plus MySQL when its .env / wp-config names a database. */
export function neededServices(p: Project): { id: string; auto: boolean }[] {
  const out = (p.services || []).map((id) => ({ id, auto: false }));
  if (p.db && !out.some((s) => s.id === 'xampp-mysql') && config.services.some((s) => s.id === 'xampp-mysql')) out.push({ id: 'xampp-mysql', auto: true });
  return out;
}

// Bumped by "Stop all": a start that was still waiting for services must not launch anything afterwards.
const stops = new Map<string, number>();

/** Bring up what the project needs before its scripts run. Anything already listening (even started outside Devdeck) is left alone. False: "Stop all" came meanwhile. */
async function ensureServices(p: Project, allowStart = true): Promise<boolean> {
  const before = stops.get(p.id);
  const stopped = () => stops.get(p.id) !== before;
  const deps = neededServices(p).map(({ id }) => config.services.find((s) => s.id === id)).filter((s) => !!s);
  if (deps.length && allowStart) {
    await checkHealth();
    if (stopped()) return false;
    // A port still held by our own process on its way down does not count.
    const up = (s: { id: string; port: number | null }) => {
      const o = s.port && health[s.port];
      return !!o && !o.foreign && ![...terms.values()].some((r) => r.serviceId === s.id && r.pty && r.killed);
    };
    const pending = deps.filter((s) => !up(s));
    for (const s of pending) startService(s.id);
    // Wait (max 30 s) until every dependency with a port answers, so the backend doesn't boot into "connection refused".
    for (let i = 0; i < 60 && !stopped() && pending.some((s) => s.port); i++) {
      await checkHealth();
      if (pending.every((s) => !s.port || up(s))) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    if (pending.length) await checkHealth(); // show the dependencies as up right away, not on the next 3 s tick
  }
  return !stopped();
}

/** Scripts running right now that nobody stopped: what "resume after restart" brings back. */
export function runningScripts(): { appId: string; script: string }[] {
  return [...terms.values()]
    .filter((r) => r.status === 'running' && !r.killed && !r.install && !r.serviceId && r.appId && r.script)
    .map((r) => ({ appId: r.appId as string, script: r.script as string }));
}

export async function resumeScripts(list: { appId: string; script: string }[]) {
  const projects = new Set(list.map((x) => findApp(x.appId).project).filter((p) => !!p));
  const before = new Map(stops);
  for (const p of projects) await ensureServices(p);
  for (const { appId, script } of list) try {
    const id = findApp(appId).project?.id ?? '';
    if (stops.get(id) === before.get(id)) spawnTerm(appId, script);
  } catch (e) { console.error(`resume ${script}:`, e); }
}

export async function startAll(projectId: string) {
  const p = config.projects.find((x) => x.id === projectId);
  if (!p) return;
  if (!await ensureServices(p)) return;
  for (const a of p.apps) {
    if (!a.autostart) continue;
    // Missing dependencies would just crash the script: install first, then start it.
    if (a.install && a.install !== 'ok' && a.pm !== 'composer') installApp(a.id, a.autostart);
    else spawnTerm(a.id, a.autostart);
  }
}

// ---------- health check after a deploy ----------
export interface HealthTimings { settle: number; port: number; poll: number; install: number }
export const HEALTH: HealthTimings = { settle: 10_000, port: 60_000, poll: 500, install: 600_000 };

/** One script a deploy (re)started. `run` is the process of `rec` that has to prove itself. */
interface Watch { rec: Term; run: number; appId: string; script: string; port?: number; portSince?: number; ok?: boolean }

/** Is `pid` the process `root` or one of its descendants? */
function within(pid: number, root: number, procs: Map<number, { ppid: number }>) {
  const seen = new Set<number>();
  for (let p = pid; p > 1 && !seen.has(p); p = procs.get(p)?.ppid ?? 0) {
    if (p === root) return true;
    seen.add(p);
  }
  return false;
}

/**
 * Wait until every watched script is up. Throws for the first one that crashes, cannot start or never answers.
 * What the user stops, restarts or closes meanwhile is dropped from the check: that is not a failed deploy.
 */
async function watchHealth(list: Watch[], before: Map<string, number>, log: (line: string) => void, signal: AbortSignal | undefined, t: HealthTimings) {
  const failed = (w: Watch, what: string) => {
    const out = stripAnsi(w.rec.out || '').replace(/\r+\n/g, '\n').replace(/\r/g, '\n').trim().slice(-2000);
    return new Error(`"${w.rec.title}" ${what}${out ? `\nOutput of this run:\n${out}` : ''}`);
  };
  const started = Date.now();
  while (list.some((w) => !w.ok)) {
    await new Promise((r) => setTimeout(r, t.poll));
    signal?.throwIfAborted();
    let procs = new Map<number, { ppid: number }>();
    if (list.some((w) => !w.ok && w.rec.port)) {
      await checkHealth();
      if (list.some((w) => !w.ok && w.rec.port && health[w.rec.port])) procs = await processTable();
      signal?.throwIfAborted();
    }
    // No await from here on: what is read about a terminal belongs to one moment.
    for (const w of [...list]) {
      const r = w.rec;
      const drop = (how: string) => {
        list.splice(list.indexOf(w), 1);
        if (!w.ok) log(`"${r.title}" was ${how} during the health check, so it was not checked.`);
      };
      if (terms.get(r.id) !== r || r.closing) { drop('closed'); continue; }
      if ((r.run || 0) > w.run) { drop('restarted'); continue; }
      if ((r.run || 0) < w.run) { // the old process is still going down
        if (r.error) throw new Error(`"${r.title}" could not start: ${r.error}`);
        if (!r.pty && !r.restart) drop('stopped');
        continue;
      }
      if (r.killed) { drop(r.restart ? 'restarted' : 'stopped'); continue; }
      if (r.status !== 'running') {
        if (r.code || r.signal) {
          const how = r.signal ? `was ended by signal ${r.signal}` : `exited with code ${r.code}`;
          throw failed(w, r.conflict ? `${how}: port ${r.conflict} is already in use.` : `${how}.`);
        }
        if (r.install) {
          // The install's exit has already started the script, unless the dependencies are still not there.
          const next = [...terms.values()].find((x) => x.appId === w.appId && x.script === w.script && (x.run || 0) > (before.get(x.id) || 0));
          if (!next) throw failed(w, `finished, but "${w.script}" could not be started after it.`);
          list[list.indexOf(w)] = { rec: next, run: next.run!, appId: w.appId, script: w.script };
        } else if (!w.ok) { w.ok = true; log(`"${r.title}" finished.`); }
        continue;
      }
      if (w.ok) continue;
      if (r.install) {
        if (Date.now() - started > t.install) throw failed(w, 'is still installing. Gave up waiting.');
      } else if (r.port) {
        if (w.port !== r.port) { w.port = r.port; w.portSince = Date.now(); }
        const owner = health[r.port];
        if (owner && within(owner.pid, r.pty!.pid, procs)) { w.ok = true; log(`"${r.title}" is up on port ${r.port}.`); }
        else if (owner && r.conflict === r.port) throw failed(w, `cannot listen: port ${r.port} is already in use.`);
        // Answered by a process outside this tree (docker compose, a server that daemonizes itself): fine while the script lives on.
        else if (owner && Date.now() - w.portSince! >= t.settle) { w.ok = true; log(`"${r.title}" is still running; port ${r.port} is answered by ${owner.name || 'another process'}, not by the script itself.`); }
        else if (!owner && Date.now() - w.portSince! > t.port) throw failed(w, `announced port ${r.port}, but nothing answers there after ${Math.round(t.port / 1000)} s.`);
      } else if (Date.now() - r.startedAt! >= t.settle) {
        // No port of its own to fall back on (a dev server that moved to another port would have announced it).
        if (r.conflict) throw failed(w, `cannot listen: port ${r.conflict} is already in use.`);
        w.ok = true;
        log(`"${r.title}" is still running.`);
      }
    }
  }
}

/**
 * After a deploy: restart the project's running scripts on the new code; if none were running, start its auto-start scripts.
 * Then wait until they are up. Throws when one fails; `signal` ends the wait and leaves the scripts running.
 */
export async function restartProject(projectId: string, log: (line: string) => void = () => {}, signal?: AbortSignal, timings: HealthTimings = HEALTH): Promise<string> {
  const before = new Map([...terms.values()].map((r) => [r.id, r.run || 0]));
  const running = [...terms.values()].filter((r) => r.projectId === projectId && r.status === 'running' && !r.install && !r.serviceId && r.script);
  const watch: Watch[] = [];
  if (running.length) {
    for (const r of running) {
      watch.push({ rec: r, run: (r.run || 0) + 1, appId: r.appId!, script: r.script! });
      await handle({ t: 'restart', id: r.id });
    }
    log(`Restarted ${running.length} running script${running.length > 1 ? 's' : ''}.`);
  } else {
    const p = config.projects.find((x) => x.id === projectId);
    if (!p?.apps.some((a) => a.autostart)) return 'Nothing was running and no script is set to auto-start.';
    const stopped = stops.get(projectId);
    // Cancel ends the wait, also while the start still waits for a service; the start itself goes on.
    let onAbort = () => {};
    const aborted = new Promise<never>((_, reject) => { onAbort = () => reject(signal!.reason); signal?.addEventListener('abort', onAbort); });
    try { signal?.throwIfAborted(); await Promise.race([startAll(projectId), aborted]); }
    finally { signal?.removeEventListener('abort', onAbort); }
    if (stops.get(projectId) !== stopped) return 'The project was stopped while its scripts were starting; nothing to check.';
    log('Started the auto-start scripts.');
    for (const a of p.apps) {
      if (!a.autostart) continue;
      const mine = [...terms.values()].filter((r) => r.appId === a.id && r.status === 'running');
      const rec = mine.find((r) => r.script === a.autostart) || mine.find((r) => r.install);
      // A script that already ended (crashed at once) is found by its new run.
      const ended = rec || [...terms.values()].find((r) => r.appId === a.id && r.script === a.autostart && (r.run || 0) > (before.get(r.id) || 0));
      if (!ended) throw new Error(`"${a.name} : ${a.autostart}" could not be started. Is the script still in package.json?`);
      watch.push({ rec: ended, run: ended.run!, appId: a.id, script: a.autostart });
    }
  }
  log(`Health check: waiting for ${watch.map((w) => `"${w.rec.title}"`).join(', ')}...`);
  await watchHealth(watch, before, log, signal, timings);
  return 'Health check done.';
}

export interface HandleOpts { allowServices?: boolean }
type Handler<T extends ClientMsg['t']> = (msg: Extract<ClientMsg, { t: T }>, opts?: HandleOpts) => unknown;
export const handlers: { [K in ClientMsg['t']]: Handler<K> } = {
  // A script (not a plain shell) first gets the services its project needs.
  spawn: async ({ appId, script }, opts?: HandleOpts) => {
    const { project } = findApp(appId);
    if (script && project && !await ensureServices(project, opts?.allowServices !== false)) return;
    spawnTerm(appId, script || null);
  },
  restart: async ({ id }, opts?: HandleOpts) => {
    const r = terms.get(id);
    if (!r) return;
    if (r.serviceId) return restartService(r.serviceId);
    if (r.pty) { r.restart = true; killTree(r); return; }
    const p = r.script && config.projects.find((x) => x.id === r.projectId);
    if (p && !await ensureServices(p, opts?.allowServices !== false)) return;
    if (terms.get(id) !== r || r.pty) return; // closed, or started by another click, while waiting
    startPty(r);
  },
  input: ({ id, data }) => terms.get(id)?.pty?.write(data),
  resize: ({ id, cols, rows }) => {
    const rec = terms.get(id);
    if (!rec || !(cols > 1 && rows > 1)) return;
    Object.assign(rec, { cols, rows });
    try { rec.pty?.resize(cols, rows); } catch {}
  },
  kill: ({ id }) => { const r = terms.get(id); if (r) { r.restart = false; r.then = undefined; killTree(r); } },
  close: ({ id }) => {
    const r = terms.get(id);
    if (!r) return;
    r.restart = false;
    if (r.pty) { r.closing = true; killTree(r); } else { terms.delete(id); broadcast({ t: 'closed', id }); }
  },
  startAll: ({ projectId }) => startAll(projectId),
  stopAll: ({ projectId }) => {
    stops.set(projectId, (stops.get(projectId) || 0) + 1);
    for (const r of terms.values()) if (r.projectId === projectId) { r.restart = false; r.then = undefined; killTree(r); }
  },
  startService: ({ serviceId }) => startService(serviceId),
  restartService: ({ serviceId }) => restartService(serviceId),
  stopService: ({ serviceId }) => {
    const rec = [...terms.values()].find((r) => r.serviceId === serviceId && r.pty);
    if (rec) { rec.restart = false; return killTree(rec); }
    // Started outside Devdeck (e.g. XAMPP panel): only a graceful stop command can reach it.
    const svc = config.services.find((s) => s.id === serviceId);
    if (svc?.stopCmd) runShell(svc.stopCmd, { cwd: isDir(svc.cwd) ? svc.cwd : ROOT, ...stopEnv(svc.id) }, () => checkHealth());
  },
  install: ({ appId }) => installApp(appId),
  // Only a process that currently owns a watched port can be killed this way; re-check fresh before killing.
  killPid: async ({ pid }) => {
    const ports = new Set([...config.services.map((s) => s.port), ...[...terms.values()].flatMap((r) => [r.port, r.conflict])].filter((p): p is number => !!p));
    const pids = await listeningPids();
    if (![...ports].some((port) => pids[String(port)] === pid)) throw new Error(`Process ${pid} no longer holds a watched port. Nothing was killed.`);
    const fresh = (await processInfo([pid])).get(pid);
    const cached = procCache.get(pid);
    // ps reports elapsed time in whole seconds, so the derived start time of one process wobbles between reads.
    if (cached?.startedAt && !(fresh?.startedAt && Math.abs(fresh.startedAt - cached.startedAt) < 2000)) {
      throw new Error(`Process ${pid} could not be verified as the one that was listed (the PID may have been reused). Nothing was killed.`);
    }
    killProcessTree(pid, () => setTimeout(checkHealth, 500));
  },
  docker: ({ action, id }) => dockerAction(action, id),
};
export async function handle(msg: ClientMsg, onError: (message: string) => void = () => {}, opts: HandleOpts = {}) {
  try {
    if (!msg || typeof msg !== 'object' || !Object.hasOwn(handlers, msg.t)) throw new Error('Unknown terminal action');
    const data = msg as unknown as Record<string, unknown>;
    const key = ['spawn', 'install'].includes(msg.t) ? 'appId'
      : ['startAll', 'stopAll'].includes(msg.t) ? 'projectId'
      : ['startService', 'stopService', 'restartService'].includes(msg.t) ? 'serviceId' : msg.t === 'killPid' ? null : 'id';
    if (key && (typeof data[key] !== 'string' || !(data[key] as string).length)) throw new Error(`Invalid ${key}`);
    if (msg.t === 'spawn' && msg.script != null && typeof msg.script !== 'string') throw new Error('Invalid script');
    if (msg.t === 'input' && (typeof msg.data !== 'string' || msg.data.length > BUF_LIMIT)) throw new Error('Invalid terminal input');
    if (msg.t === 'resize' && ![msg.cols, msg.rows].every((n) => Number.isInteger(n) && n > 1 && n <= 1000)) throw new Error('Invalid terminal size');
    if (msg.t === 'killPid' && (!Number.isInteger(msg.pid) || msg.pid <= 0)) throw new Error('Invalid process ID');
    if (msg.t === 'docker' && !['start', 'stop', 'restart'].includes(msg.action)) throw new Error('Invalid Docker action');
    await (handlers[msg.t] as Handler<typeof msg.t>)(msg as never, opts);
  } catch (e) { onError(e instanceof Error ? e.message : String(e)); }
}

// ---------- port health: who listens, since when (works for things started outside Devdeck too) ----------
export let health: Health = {};
export { listeningPids };
const procCache = new Map<number, Omit<PortOwner, 'pid'> & { checkedAt: number }>();
async function procInfo(pids: number[]) {
  const now = Date.now();
  const missing = pids.filter((p) => !procCache.has(p) || now - (procCache.get(p)?.checkedAt ?? 0) > 60_000);
  if (!missing.length) return;
  const got = await processInfo(missing);
  for (const p of missing) {
    const info = got.get(p);
    procCache.set(p, info ? { ...info, checkedAt: now } : { name: null, startedAt: null, checkedAt: now });
  }
}
// Reads the OS listening table instead of connecting: a TCP probe would spam MySQL's log with aborted connections.
let healthPending: Promise<void> | null = null;
export function checkHealth(): Promise<void> {
  if (healthPending) return healthPending;
  healthPending = checkHealthNow().finally(() => { healthPending = null; });
  return healthPending;
}
async function checkHealthNow() {
  const ports = new Set([...config.services.map((s) => s.port), ...[...terms.values()].flatMap((r) => [r.port, r.conflict])].filter((p): p is number => !!p));
  const pids = ports.size ? await listeningPids() : {};
  // PIDs get reused; forget processes that stopped listening so a new owner gets a fresh start time.
  const live = new Set(Object.values(pids));
  for (const pid of procCache.keys()) if (!live.has(pid)) procCache.delete(pid);
  // Another user's port has pid -1, which ps would reject along with the whole list.
  await procInfo([...new Set([...ports].map((p) => pids[p]).filter((pid) => pid > 0))]);
  const next: Health = {};
  for (const p of ports) {
    const pid = pids[p];
    const info = pid ? procCache.get(pid) : undefined;
    next[p] = pid ? { pid, name: info?.name ?? null, startedAt: info?.startedAt ?? null } : false;
  }
  for (const s of config.services) {
    const o = s.port && next[s.port];
    if (o && isForeign(s.cmd, o.name)) o.foreign = true;
  }
  if (JSON.stringify(next) !== JSON.stringify(health)) { health = next; broadcast({ t: 'health', health }); }
}
setInterval(() => checkHealth().catch(() => {}), 3000).unref();

// ---------- CPU / RAM: per process tree (npm -> node -> vite all count) and for the whole PC ----------
export let stats: Stats = {};
export let machine: Machine | null = null;
const HISTORY_POINTS = 720; // 1 hour at one sample per 5 s
const history: History = { machine: [], series: {}, labels: {} };
const prevCpu = new Map<string, { t: number; at: number }>();
let prevMachine: { idle: number; total: number } | null = null;

function treeUsage(rootPid: number, procs: Map<number, { mem: number; cpu: number }>, kids: Map<number, number[]>) {
  let mem = 0, cpu = 0;
  const seen = new Set<number>();
  for (const stack = [rootPid]; stack.length;) {
    const pid = stack.pop() as number;
    const p = procs.get(pid);
    if (seen.has(pid) || !p) continue; // seen: PID reuse can fake a cycle
    seen.add(pid);
    mem += p.mem;
    cpu += p.cpu;
    stack.push(...(kids.get(pid) || []));
  }
  return { mem, cpu };
}
function machineSample(): Machine {
  const cpus = os.cpus();
  const idle = cpus.reduce((s, c) => s + c.times.idle, 0);
  const total = cpus.reduce((s, c) => s + c.times.user + c.times.nice + c.times.sys + c.times.idle + c.times.irq, 0);
  const cpu = prevMachine && total > prevMachine.total ? Math.round((1 - (idle - prevMachine.idle) / (total - prevMachine.total)) * 1000) / 10 : null;
  prevMachine = { idle, total };
  return { cpu, memUsed: os.totalmem() - os.freemem(), memTotal: os.totalmem(), uptime: os.uptime() };
}
const push = <T>(list: T[], item: T) => { list.push(item); if (list.length > HISTORY_POINTS) list.shift(); };

/** Label a usage key for charts: project / script, or the service name. */
function labelFor(key: string): string {
  if (key.startsWith('t')) {
    const r = terms.get(key.slice(1));
    const project = config.projects.find((p) => p.id === r?.projectId)?.name;
    return r ? (project ? `${project} / ${r.title}` : r.title) : key;
  }
  const port = Number(key.slice(1));
  return config.services.find((s) => s.port === port)?.name || `:${port}`;
}

let statsBusy = false;
async function refreshStats() {
  if (statsBusy || !clients.size) return; // nobody is watching: skip the process listing
  statsBusy = true;
  try { await refreshStatsNow(); } finally { statsBusy = false; }
}
async function refreshStatsNow() {
  const now = Date.now();
  machine = machineSample();
  push(history.machine, { at: now, cpu: machine.cpu, mem: machine.memUsed, memTotal: machine.memTotal });

  const roots: Record<string, number> = {};
  for (const r of terms.values()) if (r.pty) roots[`t${r.id}`] = r.pty.pid;
  for (const [port, h] of Object.entries(health)) {
    // A service Devdeck started is already counted through its terminal.
    if (h && h.pid > 0 && !Object.values(roots).includes(h.pid)) roots[`p${port}`] = h.pid;
  }
  const next: Stats = {};
  if (Object.keys(roots).length) {
    const procs = await processTable(), kids = new Map<number, number[]>();
    for (const [pid, { ppid }] of procs) if (pid !== ppid) kids.set(ppid, [...(kids.get(ppid) || []), pid]);
    const cores = os.cpus().length;
    for (const [key, pid] of Object.entries(roots)) {
      const u = treeUsage(pid, procs, kids);
      const prev = prevCpu.get(key);
      // CPU time is in 100 ns units; % of the whole machine, like Task Manager.
      const pct = prev && u.cpu >= prev.t ? ((u.cpu - prev.t) / ((now - prev.at) * 1e4 * cores)) * 100 : null;
      prevCpu.set(key, { t: u.cpu, at: now });
      next[key] = { mem: u.mem, cpu: pct === null ? null : Math.round(pct * 10) / 10 };
      push(history.series[key] ??= [], { at: now, cpu: next[key].cpu, mem: u.mem });
      history.labels[key] = labelFor(key);
    }
  }
  for (const k of prevCpu.keys()) if (!(k in roots)) prevCpu.delete(k);
  // Keep a stopped process's line for the rest of the hour, then drop it.
  for (const [k, list] of Object.entries(history.series)) {
    if (!(k in roots) && (list.at(-1)?.at ?? 0) < now - HISTORY_POINTS * 5000) { delete history.series[k]; delete history.labels[k]; }
  }
  stats = next;
  broadcast({ t: 'stats', stats, machine, at: now });
}
setInterval(() => refreshStats().catch(() => {}), 5000).unref();
export const statsHistory = (): History => history;

// ---------- Docker (only when the CLI is installed) ----------
// PATH of an already running Devdeck may predate the Docker install, so also check the default location.
export const DOCKER = findExe('docker') || dockerFallback();
export let docker: DockerState = { available: !!DOCKER, running: false, containers: [] };
let dockerBusy = false;
export async function refreshDocker() {
  if (!DOCKER || dockerBusy || clients.size === 0) return;
  dockerBusy = true;
  try {
    const out = await new Promise<string | null>((resolve) => execFile(DOCKER, ['ps', '-a', '--no-trunc', '--format', '{{json .}}'],
      { windowsHide: true, timeout: 8000 }, (e, so) => resolve(e ? null : so)));
    // null = CLI present but the engine (Docker Desktop) is not running
    const containers = (out || '').split('\n').filter(Boolean).flatMap((l): DockerContainer[] => {
      try {
        const c = JSON.parse(l);
        return [{ ID: c.ID.slice(0, 12), Names: c.Names, Image: c.Image, State: c.State, Status: c.Status, Ports: c.Ports, Compose: c.Labels?.match(/com\.docker\.compose\.project=([^,]+)/)?.[1] || null }];
      } catch { return []; }
    });
    const next = { available: true, running: out !== null, containers };
    if (JSON.stringify(next) !== JSON.stringify(docker)) { docker = next; broadcast({ t: 'docker', docker }); }
  } finally { dockerBusy = false; }
}
function dockerAction(action: string, id: string) {
  if (!DOCKER || !['start', 'stop', 'restart'].includes(action) || !docker.containers.some((c) => c.ID === id)) return;
  return new Promise<void>((resolve, reject) => execFile(DOCKER, [action, id], { windowsHide: true }, (e, _out, stderr) => {
    refreshDocker();
    if (e) reject(new Error(String(stderr).trim() || e.message)); else resolve();
  }));
}
export function dockerLogs(id: string) {
  if (!DOCKER || !docker.containers.some((c) => c.ID === id)) return null;
  return new Promise<string>((resolve) => execFile(DOCKER, ['logs', '--tail', '2000', '--timestamps', id],
    { windowsHide: true, maxBuffer: 16 << 20 }, (_e, so, se) => resolve((so || '') + (se || ''))));
}
setInterval(() => refreshDocker().catch(() => {}), 5000).unref();

// ---------- external terminal: Windows Terminal / Terminal.app / the Linux terminal emulator ----------
export function openWt(projectId: string): boolean {
  const p = config.projects.find((x) => x.id === projectId);
  const apps = p?.apps.filter((a): a is typeof a & { autostart: string } => !!a.autostart && PMS.includes(a.pm)) || [];
  if (!p || !apps.length) return false;
  openTerminal(p.name, apps.map((a) => ({ title: `${p.name} / ${a.name}`, cwd: a.path, cmd: scriptCmd(a.pm, a.autostart) })));
  return true;
}
