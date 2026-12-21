// Deployments: pull (or roll back), reinstall when dependencies changed, restart what was running. Every run is a row in SQLite.
import crypto from 'node:crypto';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import * as git from './git.ts';
import { fail } from './core.ts';
import { shellSpec, restrict } from './platform.ts';
import type { Deployment, Project } from './types.ts';

const PMS = ['npm', 'pnpm', 'yarn', 'bun', 'composer'];
const LOCKS = new Set(['package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb', 'composer.json', 'composer.lock']);
const KEEP = 50;      // deployments kept per project
const LOG_MAX = 64_000;

interface Deps {
  file: string;
  project: (id: string) => Project | undefined;
  /** Snapshot a project's database before its code changes. Returns the backup file name. */
  backup: (db: string) => Promise<string>;
  /** Bring the project's scripts back up on the new code. Returns a line for the log. */
  restart: (projectId: string) => Promise<string>;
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
  // A restart in the middle of a deploy leaves a row that would stay "running" forever.
  db.prepare("UPDATE deployments SET status = 'failed', ended = ?, log = log || 'Devdeck stopped during this deploy.\n' WHERE status = 'running'").run(Date.now());

  const row = (r: Record<string, unknown>): Deployment => ({
    id: Number(r.id), project: String(r.project), trigger: r.trigger as Deployment['trigger'],
    from: (r.from_commit as string) || null, to: (r.to_commit as string) || null,
    status: r.status as Deployment['status'], log: String(r.log), started: Number(r.started), ended: r.ended == null ? null : Number(r.ended),
  });
  const get = (id: number) => { const r = db.prepare('SELECT * FROM deployments WHERE id = ?').get(id); return r ? row(r) : undefined; };
  const inFlight = new Set<string>();

  const append = (id: number, text: string) => {
    db.prepare(`UPDATE deployments SET log = substr(log || ?, -${LOG_MAX}) WHERE id = ?`).run(`${text}\n`, id);
  };

  /** `<pm> install` or `<pm> run <script>` in an app folder. pm is from the PMS allowlist, script is a name taken from that app's package.json. */
  const runPm = (cwd: string, pm: string, script?: string) => new Promise<string>((resolve, reject) => {
    if (!PMS.includes(pm)) return resolve('');
    if (script !== undefined && !/^[\w:.-]+$/.test(script)) return reject(new Error('Bad script name'));
    const cmd = pm === 'composer'
      ? (script === undefined ? 'composer install' : `composer run-script ${script}`)
      : (script === undefined ? `${pm} install` : `${pm} run ${script}`);
    // npm & co are .cmd shims on Windows (need PowerShell); on macOS/Linux a plain sh does it.
    const { file, args } = shellSpec(cmd, 'exec');
    execFile(file, args, { cwd, windowsHide: true, timeout: 600_000, maxBuffer: 8 << 20 },
      (err, out, errOut) => err ? reject(new Error(`${cmd} failed: ${tail(errOut || out || err.message)}`)) : resolve(tail(out)));
  });

  /** Which apps need `install` after the files between two commits changed. */
  const appsToInstall = (p: Project, changed: string[]) => p.apps.filter((a) => {
    const rel = path.relative(p.path, a.path).replaceAll('\\', '/');
    const prefix = rel && rel !== '.' ? `${rel}/` : '';
    return changed.some((f) => f.startsWith(prefix) && LOCKS.has(f.slice(prefix.length)));
  });

  async function execute(id: number, p: Project, trigger: Deployment['trigger'], target?: string) {
    const dir = p.path;
    try {
      const from = await git.head(dir);
      if (p.db) {
        try { append(id, `Database backup: ${await d.backup(p.db)}`); }
        catch (e) { append(id, `Database backup skipped (${(e as Error).message}); the deploy continues without it`); }
      }
      if (trigger === 'rollback') append(id, `Rolling back to ${target?.slice(0, 7)}\n${tail(await git.resetTo(dir, String(target)))}`);
      else append(id, tail(await git.remote(dir, 'pull')));
      const to = await git.head(dir);
      db.prepare('UPDATE deployments SET to_commit = ? WHERE id = ?').run(to, id);
      if (to && from !== to) { // from=null on an unborn repo: the first pull still needs install/build
        for (const a of appsToInstall(p, await git.changedBetween(dir, from || '4b825dc642cb6eb9a060e54bf8d69288fbee4904', to))) {
          append(id, `Dependencies changed in ${a.name}: ${a.pm} install`);
          append(id, await runPm(a.path, a.pm));
        }
        // The build runs on every app that has the script, once the code changed.
        const script = d.buildScript(p.id);
        for (const a of script ? p.apps.filter((x) => x.scripts.includes(script)) : []) {
          append(id, `Build ${a.name}: ${a.pm} run ${script}`);
          append(id, await runPm(a.path, a.pm, script));
        }
      } else append(id, 'Already up to date.');
      append(id, await d.restart(p.id));
      db.prepare("UPDATE deployments SET status = 'ok', ended = ? WHERE id = ?").run(Date.now(), id);
    } catch (e) {
      try { append(id, `Failed: ${(e as Error).message}`); } catch {}
      try { db.prepare("UPDATE deployments SET status = 'failed', ended = ? WHERE id = ?").run(Date.now(), id); } catch {}
    } finally {
      try { db.prepare('DELETE FROM deployments WHERE project = ? AND id NOT IN (SELECT id FROM deployments WHERE project = ? ORDER BY id DESC LIMIT ?)').run(p.id, p.id, KEEP); } catch {}
      let done: Deployment | undefined;
      try { done = get(id); } catch {}
      inFlight.delete(p.id);
      try { d.changed(p.id); } catch {}
      if (done) { try { d.notify(done, p.name); } catch {} }
    }
  }

  /** Start a deploy and return its row at once; it finishes in the background (the row says how it went). */
  async function start(projectId: string, trigger: Deployment['trigger'], target?: string): Promise<Deployment> {
    const p = d.project(projectId);
    if (!p || !git.isRepo(p.path)) throw fail('Not a git repository');
    if (inFlight.has(p.id)) throw fail('A deploy of this project is already running.', 409);
    if (trigger === 'rollback' && !target) throw fail('Nothing to roll back to.');
    inFlight.add(p.id);
    try {
      const info = db.prepare("INSERT INTO deployments (project, trigger, from_commit, status, started) VALUES (?, ?, ?, 'running', ?)")
        .run(p.id, trigger, await git.head(p.path), Date.now());
      const id = Number(info.lastInsertRowid);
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
    list: (projectId: string, n = 20) => db.prepare('SELECT * FROM deployments WHERE project = ? ORDER BY id DESC LIMIT ?').all(projectId, n).map(row),
    get,
    /** Roll back to the commit a deployment started from. */
    rollback(deployId: number) {
      const dep = get(deployId);
      if (!dep?.from) throw fail('That deploy has no earlier commit to return to.', 404);
      return start(dep.project, 'rollback', dep.from);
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
