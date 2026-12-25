// Deployments: pull (or roll back), reinstall when dependencies changed, restart what was running. Every run is a row in SQLite.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import * as git from './git.ts';
import { fail } from './core.ts';
import { shellSpec, restrict, killTree, jobPids } from './platform.ts';
import type { Deployment, Project } from './types.ts';

const PMS = ['npm', 'pnpm', 'yarn', 'bun', 'composer'];
const JS_LOCKS = ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb'];
// A change to one of these means that package manager has to install again.
const JS_DEPS = new Set(['package.json', ...JS_LOCKS]);
const PHP_DEPS = new Set(['composer.json', 'composer.lock']);
const LOCKFILES = new Set([...JS_LOCKS, 'composer.lock']);
const KEEP = 50;      // deployments kept per project
const LOG_MAX = 64_000;

interface Deps {
  file: string;
  project: (id: string) => Project | undefined;
  /** Snapshot a project's database before its code changes. Returns the backup file name. */
  backup: (db: string) => Promise<string>;
  /** Read the projects from disk again: the new code may bring other scripts, apps or dependencies. */
  rescan: () => void;
  /** Bring the project's scripts back up on the new code and wait until they are up. Returns a line for the log, throws when one fails. */
  restart: (projectId: string, log: (line: string) => void, signal: AbortSignal) => Promise<string>;
  /** Longest an install or build may take. */
  timeout?: number;
  /** Told how every deploy ended. */
  notify: (d: Deployment, name: string) => void;
  /** A deployment row changed: tell the browsers. */
  changed: (projectId: string) => void;
  /** The npm script to run after the code changed (e.g. "build"), if the project has one set. */
  buildScript: (projectId: string) => string | undefined;
  /** HMAC secrets per project id (persisted by the caller). */
  secrets: () => Record<string, string>;
  saveSecrets: () => void;
}

/** Where a rollback goes, and the branch that deploy ran on (null for rows from before it was stored). */
interface Target { hash: string; branch: string | null }

const tail = (s: string, n = 4000) => (s.length > n ? `…${s.slice(-n)}` : s).trim();

export function createDeploys(d: Deps) {
  const db = new DatabaseSync(d.file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS deployments (
      id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT NOT NULL, trigger TEXT NOT NULL,
      from_commit TEXT, to_commit TEXT, status TEXT NOT NULL, log TEXT NOT NULL DEFAULT '',
      started INTEGER NOT NULL, ended INTEGER
    );
    CREATE INDEX IF NOT EXISTS deployments_project ON deployments (project, id DESC);
  `);
  restrict(d.file);
  // Older databases have no branch column; their rows stay null.
  if (!db.prepare('PRAGMA table_info(deployments)').all().some((c) => c.name === 'branch')) db.exec('ALTER TABLE deployments ADD COLUMN branch TEXT');

  const jobs = new Map<number, AbortController>(); // running deploys, for cancel
  const row = (r: Record<string, unknown>): Deployment => ({
    ...(jobs.get(Number(r.id))?.signal.aborted && { stopping: true }),
    id: Number(r.id), project: String(r.project), trigger: r.trigger as Deployment['trigger'],
    from: (r.from_commit as string) || null, to: (r.to_commit as string) || null,
    status: r.status as Deployment['status'], log: String(r.log), started: Number(r.started), ended: r.ended == null ? null : Number(r.ended),
  });
  const get = (id: number) => { const r = db.prepare('SELECT * FROM deployments WHERE id = ?').get(id); return r ? row(r) : undefined; };
  const inFlight = new Set<string>();
  const pending = new Set<string>(); // projects that got a webhook while their deploy was running

  const append = (id: number, text: string) => {
    const r = db.prepare(`UPDATE deployments SET log = substr(log || ?, -${LOG_MAX}) WHERE id = ? RETURNING project`).get(`${text}\n`, id);
    if (r) try { d.changed(String(r.project)); } catch {} // the running row shows the newest line
  };

  /** `<pm> install` or `<pm> run <script>` in an app folder. pm is from the PMS allowlist, script is a name taken from that app's package.json.
   * Cancel and the time limit kill the whole process tree, and it rejects only once that is gone. */
  const runPm = (signal: AbortSignal, cwd: string, pm: string, script?: string) => new Promise<string>((resolve, reject) => {
    if (!PMS.includes(pm)) return resolve('');
    if (script !== undefined && !/^[\w:.-]+$/.test(script)) return reject(new Error('Bad script name'));
    const cmd = pm === 'composer'
      ? (script === undefined ? 'composer install' : `composer run-script ${script}`)
      : (script === undefined ? `${pm} install` : `${pm} run ${script}`);
    if (signal.aborted) return reject(new Error(`${cmd} not started`));
    // npm & co are .cmd shims on Windows (need PowerShell); on macOS/Linux a plain sh does it.
    const { file, args } = shellSpec(cmd, 'exec');
    // Its own process group on macOS/Linux, so a kill also reaches processes whose parent already exited.
    const child = spawn(file, args, { cwd, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
    const pid = child.pid;
    if (pid) jobPids.add(pid);
    let out = '', errOut = '', why = '', spawnError = '';
    let killed: Promise<void> | undefined;
    child.stdout.setEncoding('utf8').on('data', (s) => { out = (out + s).slice(-8000); });
    child.stderr.setEncoding('utf8').on('data', (s) => { errOut = (errOut + s).slice(-8000); });
    const stop = (reason: string) => {
      if (why || !pid) return;
      why = reason;
      killed = new Promise<void>((done) => {
        const giveUp = setTimeout(done, 15_000);
        killTree(pid, () => {
          clearTimeout(giveUp);
          // Something that escaped the tree must not keep the deploy waiting on its pipes.
          child.stdout.destroy(); child.stderr.destroy();
          done();
        });
      });
    };
    const cancel = () => stop('cancelled');
    signal.addEventListener('abort', cancel);
    const limit = d.timeout ?? 600_000;
    const timer = setTimeout(() => stop(`took longer than ${Math.round(limit / 1000)} s and was stopped`), limit);
    child.on('error', (e) => { spawnError = e.message; });
    child.on('close', async (code, sig) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      await killed;
      if (pid) jobPids.delete(pid);
      if (why) reject(new Error(`${cmd} ${why}`));
      else if (code === 0) resolve(tail(out));
      else reject(new Error(`${cmd} failed: ${tail(errOut || out || spawnError || `exit ${code ?? sig}`)}`));
    });
  });

  /** Which apps need `install` after the files between two commits changed. */
  const appsToInstall = (p: Project, changed: string[]) => p.apps.filter((a) => {
    const rel = path.relative(p.path, a.path).replaceAll('\\', '/');
    const prefix = rel && rel !== '.' ? `${rel}/` : '';
    const composer = a.pm === 'composer';
    if (composer && !fs.existsSync(path.join(a.path, 'composer.json'))) return false;
    return changed.some((f) => f.startsWith(prefix) && (composer ? PHP_DEPS : JS_DEPS).has(f.slice(prefix.length)));
  });

  /** Install, then put back the lockfiles the install rewrote or created: a dirty tree would block the next pull or rollback.
   * Files the user had already changed or added are left alone. */
  async function install(id: number, signal: AbortSignal, dir: string, apps: Project['apps']) {
    if (!apps.length) return;
    const dirty = new Set((await git.status(dir)).files.map((f) => f.path));
    try {
      for (const a of apps) {
        signal.throwIfAborted();
        append(id, `Dependencies changed in ${a.name}: ${a.pm} install`);
        append(id, await runPm(signal, a.path, a.pm));
      }
    } finally {
      try {
        const made = (await git.status(dir)).files.filter((f) => !dirty.has(f.path) && LOCKFILES.has(path.basename(f.path)) && !/(^|\/)(node_modules|vendor)\//.test(f.path));
        for (const f of made.filter((x) => x.untracked)) fs.rmSync(path.join(dir, f.path), { force: true });
        const tracked = made.filter((x) => !x.untracked).map((x) => x.path);
        if (tracked.length) await git.restore(dir, tracked);
      } catch (e) { append(id, `Lockfiles not restored: ${(e as Error).message}`); } // never hide the install's own error
    }
  }

  async function execute(id: number, p: Project, trigger: Deployment['trigger'], target?: Target) {
    const dir = p.path;
    const { signal } = jobs.get(id)!;
    try {
      // Cancel only takes effect between steps: git and the database backup are never cut off halfway.
      signal.throwIfAborted();
      const from = await git.head(dir);
      if (p.db) {
        try { append(id, `Database backup: ${await d.backup(p.db)}`); }
        catch (e) { append(id, `Database backup skipped (${(e as Error).message}); the deploy continues without it`); }
      }
      signal.throwIfAborted();
      if (trigger === 'rollback') append(id, `Rolling back to ${target?.hash.slice(0, 7)}\n${tail(await git.resetTo(dir, String(target?.hash), target?.branch))}`);
      else append(id, tail(await git.remote(dir, 'pull')));
      const to = await git.head(dir);
      db.prepare('UPDATE deployments SET to_commit = ? WHERE id = ?').run(to, id);
      d.rescan();
      signal.throwIfAborted();
      const now = d.project(p.id);
      if (!now) throw new Error('The scan no longer finds this project after the update. Nothing was installed or restarted.');
      // Deploys that failed since the last good one may have left new code unbuilt: compare from where the oldest of them started too.
      const failed = db.prepare("SELECT from_commit FROM deployments WHERE project = ? AND status = 'failed' AND id < ? AND id > COALESCE((SELECT MAX(id) FROM deployments WHERE project = ? AND status = 'ok'), 0) ORDER BY id LIMIT 1").get(p.id, id, p.id);
      // Compare from what the last good deploy left too: code pulled outside Deploy was never installed or built.
      const good = db.prepare("SELECT to_commit FROM deployments WHERE project = ? AND status = 'ok' AND id < ? ORDER BY id DESC LIMIT 1").get(p.id, id);
      const last = good?.to_commit as string | null | undefined;
      const deployed = last && await git.hasCommit(dir, last) ? last : from; // the commit may be gone from the repo
      const base = failed ? (failed.from_commit as string | null) : from;
      if (to && (from !== to || base !== to || deployed !== to)) { // from=null on an unborn repo: the first pull still needs install/build
        // All ranges: a rollback can land exactly on `base` and still has to rebuild.
        const since = (c: string | null) => git.changedBetween(dir, c || '4b825dc642cb6eb9a060e54bf8d69288fbee4904', to);
        const stale = appsToInstall(now, [...await since(base), ...await since(from), ...await since(deployed)]);
        await install(id, signal, dir, stale);
        // The build runs on every app that has the script, once the code changed.
        const script = d.buildScript(p.id);
        for (const a of script ? now.apps.filter((x) => x.scripts.includes(script)) : []) {
          signal.throwIfAborted();
          append(id, `Build ${a.name}: ${a.pm} run ${script}`);
          append(id, await runPm(signal, a.path, a.pm, script));
        }
        if (stale.length) d.rescan(); // the apps' install state changed
      } else append(id, 'Already up to date.');
      signal.throwIfAborted();
      append(id, await d.restart(p.id, (line) => append(id, line), signal));
      signal.throwIfAborted(); // an accepted cancel never ends as "ok"
      db.prepare("UPDATE deployments SET status = 'ok', ended = ? WHERE id = ?").run(Date.now(), id);
    } catch (e) {
      try { append(id, signal.aborted ? `Cancelled by ${signal.reason}.` : `Failed: ${(e as Error).message}`); } catch {}
      try { db.prepare("UPDATE deployments SET status = 'failed', ended = ? WHERE id = ?").run(Date.now(), id); } catch {}
    } finally {
      try { db.prepare('DELETE FROM deployments WHERE project = ? AND id NOT IN (SELECT id FROM deployments WHERE project = ? ORDER BY id DESC LIMIT ?)').run(p.id, p.id, KEEP); } catch {}
      jobs.delete(id);
      let done: Deployment | undefined;
      try { done = get(id); } catch {}
      inFlight.delete(p.id);
      try { d.changed(p.id); } catch {}
      if (done) { try { d.notify(done, p.name); } catch {} }
      // Caught: an unhandled rejection would kill the server.
      if (pending.delete(p.id)) start(p.id, 'webhook').catch((e) => console.error(`Queued deploy of ${p.name} failed to start: ${(e as Error).message}`));
    }
  }

  /** Start a deploy and return its row at once; it finishes in the background (the row says how it went). */
  async function start(projectId: string, trigger: Deployment['trigger'], target?: Target): Promise<Deployment> {
    const p = d.project(projectId);
    if (!p || !git.isRepo(p.path)) throw fail('Not a git repository');
    if (trigger === 'rollback' && !target) throw fail('Nothing to roll back to.');
    // Read before the check: from here to the INSERT nothing awaits, so inFlight always has its running row.
    const from = await git.head(p.path), branch = await git.branch(p.path);
    if (inFlight.has(p.id)) {
      if (trigger !== 'webhook') throw fail('A deploy of this project is already running.', 409);
      pending.add(p.id); // a push must not get lost: deploy once more when this one ends
      return row(db.prepare("SELECT * FROM deployments WHERE project = ? AND status = 'running' ORDER BY id DESC LIMIT 1").get(p.id)!);
    }
    inFlight.add(p.id);
    try {
      const info = db.prepare("INSERT INTO deployments (project, trigger, from_commit, branch, status, started) VALUES (?, ?, ?, ?, 'running', ?)")
        .run(p.id, trigger, from, branch, Date.now());
      const id = Number(info.lastInsertRowid);
      jobs.set(id, new AbortController());
      d.changed(p.id);
      void execute(id, p, trigger, target);
      return get(id)!;
    } catch (e) {
      inFlight.delete(p.id);
      throw e;
    }
  }

  return {
    start,
    /** A restart in the middle of a deploy leaves a row that would stay "running" forever. Only the instance that owns the port may call this. */
    recover() {
      db.prepare("UPDATE deployments SET status = 'failed', ended = ?, log = log || 'Devdeck stopped during this deploy.\n' WHERE status = 'running'").run(Date.now());
    },
    list: (projectId: string, n = 20) => db.prepare('SELECT * FROM deployments WHERE project = ? ORDER BY id DESC LIMIT ?').all(projectId, n).map(row),
    get,
    /** Stop a running deploy. It ends as "failed"; asking again while it is stopping changes nothing. */
    cancel(deployId: number, user: string) {
      const dep = get(deployId);
      if (!dep) throw fail('Unknown deploy', 404);
      const job = jobs.get(deployId);
      if (dep.status !== 'running' || !job) throw fail('That deploy is not running.', 409);
      if (!job.signal.aborted) {
        append(deployId, `Stopping: cancel requested by ${user}. A git step or database backup under way finishes first.`);
        job.abort(user);
      }
      return get(deployId)!;
    },
    /** Roll back to the commit a deployment started from. */
    rollback(deployId: number) {
      const dep = get(deployId);
      if (!dep?.from) throw fail('That deploy has no earlier commit to return to.', 404);
      const branch = db.prepare('SELECT branch FROM deployments WHERE id = ?').get(deployId)!.branch as string | null;
      return start(dep.project, 'rollback', { hash: dep.from, branch });
    },
    /** The webhook secret of a project, created on first use. */
    secret(projectId: string, rotate = false) {
      const all = d.secrets();
      if (!Object.hasOwn(all, projectId)) {
        Object.defineProperty(all, projectId, { value: crypto.randomBytes(24).toString('hex'), enumerable: true, configurable: true, writable: true });
        d.saveSecrets();
      } else if (rotate || !all[projectId]) {
        all[projectId] = crypto.randomBytes(24).toString('hex');
        d.saveSecrets();
      }
      return all[projectId];
    },
    /** GitHub-style: `X-Hub-Signature-256: sha256=<hmac of the raw body>`. */
    verify(projectId: string, raw: Buffer, header: unknown) {
      if (!d.project(projectId)) return false;
      const all = d.secrets();
      if (!Object.hasOwn(all, projectId)) return false;
      const secret = all[projectId];
      if (typeof secret !== 'string' || !secret || typeof header !== 'string') return false;
      const want = Buffer.from(`sha256=${crypto.createHmac('sha256', secret).update(raw).digest('hex')}`);
      const got = Buffer.from(header);
      return want.length === got.length && crypto.timingSafeEqual(want, got);
    },
  };
}
