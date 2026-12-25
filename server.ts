// HTTP + WebSocket: login gate, REST API, static files (browser TypeScript is type-stripped on the fly).
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import https from 'node:https';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { stripTypeScriptTypes } from 'node:module';
import { pipeline } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';
import QRCode from 'qrcode';
import { scanProject, pathKey } from './scan.ts';
import * as git from './git.ts';
import { createDb } from './db.ts';
import { createDeploys } from './deploy.ts';
import { pickFolder, openPath, openInVsCode, desktopShortcut, autostartEnabled, setAutostart, syncAutostart, restrict, restrictDir, type LaunchCtx } from './platform.ts';
import { createAudit, describe } from './audit.ts';
import { createAuth, isLoopback, isSecure, lanAddresses, type Session } from './auth.ts';
import { checkProject, fillEnv } from './requirements.ts';
import {
  config, save, publicConfig, rescan, cleanService, detectXampp, rediscoverStack, broadcast, clients, fail, isDir,
  ROOT, DATA, PORT, HOST, MYSQL_BIN, type HttpError,
} from './core.ts';
import {
  terms, meta, handle, startAll, restartProject, runningScripts, resumeScripts, neededServices, startService, killAll, checkHealth, listeningPids, openWt,
  health, stats, machine, statsHistory, docker, dockerLogs, refreshDocker,
} from './processes.ts';
import type { ClientMsg, Deployment, GitSummary, Project } from './types.ts';

// What was running, kept on disk so a restart can bring it back. Snapshot before killAll marks everything as stopped.
let resumeStarted = process.env.DEVDECK_AUTOSTART === '0'; // don't wipe the saved list before the boot-time resume had a chance to run
function snapshotRunning() {
  if (!config.resumeRunning || !resumeStarted) return;
  const now = runningScripts();
  if (JSON.stringify(now) !== JSON.stringify(config.resume || [])) { config.resume = now; save(); }
}
setInterval(() => { try { snapshotRunning(); } catch (e) { console.error('snapshot:', e); } }, 10_000);
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(sig, () => { snapshotRunning(); killAll(); process.exit(0); });
// A crash must not orphan child processes: log, snapshot what was running, kill everything, exit.
for (const ev of ['unhandledRejection', 'uncaughtException'] as const) process.on(ev, (e) => {
  console.error(ev, e);
  try { snapshotRunning(); killAll(); } finally { process.exit(1); }
});

// ---------- request helpers ----------
type Body = Record<string, unknown>;
interface Ctx { local: boolean; session: Session | null }
type Route = (body: Body, ctx: Ctx) => unknown;

const send = (res: ServerResponse, code: number, body: unknown) => {
  res.writeHead(code, { 'content-type': typeof body === 'string' ? 'text/plain' : 'application/json' });
  res.end(typeof body === 'string' ? body : JSON.stringify(body));
};
const readRaw = (req: IncomingMessage) => new Promise<Buffer>((resolve, reject) => {
  const chunks: Buffer[] = [];
  let bytes = 0, rejected = false;
  req.on('data', (chunk: Buffer) => {
    if (rejected) return;
    bytes += chunk.length;
    if (bytes > 1e6) { rejected = true; chunks.length = 0; reject(fail('Request body is too large', 413)); return; }
    chunks.push(chunk);
  });
  req.on('end', () => { if (!rejected) resolve(Buffer.concat(chunks)); });
  req.on('error', reject);
  req.on('aborted', () => reject(fail('Request aborted')));
});
const parseObject = (raw: Buffer): Body => {
  try {
    const body: unknown = raw.length ? JSON.parse(raw.toString('utf8')) : {};
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw 0;
    return body as Body;
  } catch { throw fail('Expected a valid JSON object'); }
};
const readBody = async (req: IncomingMessage) => parseObject(await readRaw(req));
const str = (v: unknown) => (typeof v === 'string' ? v : v == null ? '' : String(v));
const redirect = (res: ServerResponse, to: string) => { res.writeHead(302, { location: to }); res.end(); };

// Host must be a name of this PC: blocks DNS rebinding. LAN IPs are re-read so DHCP changes just work.
const hostOk = (host = '') => {
  const [, rawName = '', port] = host.match(/^(\[[^\]]*\]|[^:]*)(?::(.*))?$/) || [];
  // Browsers leave the scheme's default port out of Host.
  if ((port ?? (SCHEME === 'https' ? '443' : '80')) !== String(PORT)) return false;
  const name = rawName.toLowerCase();
  return name === 'localhost' || name === '127.0.0.1' || name === '[::1]' || name === os.hostname().toLowerCase() || lanAddresses().includes(name);
};
// A local reverse proxy makes remote clients look like loopback; forwarding headers mean the request is not local.
const FORWARD_HEADERS = ['forwarded', 'via', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-real-ip'];
const isLocalRequest = (req: IncomingMessage) => isLoopback(req.socket.remoteAddress) && !FORWARD_HEADERS.some((h) => req.headers[h] !== undefined);
// Resolve symlinks and only accept regular files that live inside one of the allowed project/app roots.
const realInside = (file: string, roots: string[]): string | null => {
  let real: string;
  try {
    real = fs.realpathSync(file);
    if (!fs.statSync(real).isFile()) return null;
  } catch { return null; }
  for (const root of roots) {
    try {
      const r = fs.realpathSync(root);
      if (real === r || real.startsWith(r + path.sep)) return real;
    } catch {}
  }
  return null;
};
// HTTPS only when the host PC points config.json "tls" at a certificate and key. A bad path stops the start: never fall back to plain HTTP silently.
const tls = (() => {
  if (!config.tls) return null;
  try { return { cert: fs.readFileSync(config.tls.cert), key: fs.readFileSync(config.tls.key) }; }
  catch (e) { console.error(`tls: cannot read the certificate or key (${(e as Error).message}). Fix "tls" in config.json or remove it.`); process.exit(1); }
})();
const SCHEME = tls ? 'https' : 'http';
const sameOrigin = (req: IncomingMessage) => req.headers.origin === `${isSecure(req) ? 'https' : 'http'}://${req.headers.host}`;

// ---------- static files ----------
const STATIC: Record<string, string> = {
  '/vendor/xterm/': 'node_modules/@xterm/xterm/',
  '/vendor/addon-fit/': 'node_modules/@xterm/addon-fit/',
  '/vendor/phosphor/': 'node_modules/@phosphor-icons/web/src/',
  '/vendor/geist-mono/': 'node_modules/@fontsource-variable/geist-mono/',
  '/vendor/geist/': 'node_modules/@fontsource-variable/geist/',
  '/': 'public/',
};
const TYPES: Record<string, string> = {
  '.html': 'text/html', '.js': 'text/javascript', '.ts': 'text/javascript', '.css': 'text/css',
  '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.svg': 'image/svg+xml',
};
// Browser modules are written in TypeScript; strip the types on request (cached until the file changes).
const tsCache = new Map<string, { mtime: number; js: string }>();
function serveStatic(res: ServerResponse, pathname: string) {
  if (pathname === '/') pathname = '/index.html';
  const prefix = Object.keys(STATIC).find((k) => pathname.startsWith(k)) as string;
  const base = path.join(ROOT, STATIC[prefix]);
  const file = path.join(base, decodeURIComponent(pathname.slice(prefix.length)));
  const relative = path.relative(base, file);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return send(res, 403, 'forbidden');
  fs.readFile(file, (err, data) => {
    if (err) return send(res, 404, 'not found');
    const ext = path.extname(file);
    let body: Buffer | string = data;
    if (ext === '.ts') {
      let mtime: number;
      try { mtime = fs.statSync(file).mtimeMs; } catch { return send(res, 404, 'not found'); }
      const hit = tsCache.get(file);
      if (hit?.mtime === mtime) body = hit.js;
      else {
        try { body = stripTypeScriptTypes(data.toString('utf8')); } catch (e) { return send(res, 500, `${file}: ${(e as Error).message}`); }
        tsCache.set(file, { mtime, js: body });
      }
    }
    res.writeHead(200, { 'content-type': TYPES[ext] || 'application/octet-stream', 'cache-control': 'no-cache' });
    res.end(body);
  });
}

function serveIcon(res: ServerResponse, id: string | null) {
  const project = config.projects.find((p) => p.id === id);
  const icon = project?.icon;
  if (!project || !icon) return send(res, 404, 'no icon');
  const real = realInside(icon, [project.path, ...project.apps.map((a) => a.path)]);
  if (!real) return send(res, 404, 'no icon');
  fs.readFile(real, (err, data) => {
    if (err) return send(res, 404, 'no icon');
    // Icons come from other projects' folders; an SVG must never run script on this origin.
    res.writeHead(200, {
      'content-type': ({ '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' } as Record<string, string>)[path.extname(real).toLowerCase()] || 'application/octet-stream',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
      'x-content-type-options': 'nosniff',
      'cache-control': 'max-age=300',
    });
    res.end(data);
  });
}

// ---------- host-PC helpers ----------
const knownPath = (p: string) => config.projects.some((x) => x.path === p || x.apps.some((a) => a.path === p)) || config.services.some((x) => x.cwd === p);
// Only .env files the scan found inside a known project can be read or written, and only while their real path stays inside it.
const envFile = (file: string) => {
  const p = config.projects.find((x) => x.envFiles?.includes(file));
  if (!p) throw fail('Not a known .env file', 403);
  if (!realInside(file, [p.path, ...p.apps.map((a) => a.path)])) throw fail('Not a known .env file', 403);
  return file;
};
function tail(file: string, bytes = 96_000) {
  const st = fs.statSync(file);
  const fd = fs.openSync(file, 'r');
  try {
    const len = Math.min(bytes, st.size);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, st.size - len);
    return { text: buf.toString('utf8'), size: st.size, mtime: st.mtimeMs, truncated: st.size > len };
  } finally { fs.closeSync(fd); }
}

// ---------- start with the user's session (Windows Startup, macOS LaunchAgent, Linux autostart); platform.ts has the files ----------
const LAUNCH: LaunchCtx = { node: process.execPath, root: ROOT, data: DATA, port: PORT, scheme: SCHEME };
// An existing entry from an older Devdeck (or another node/folder) is rewritten to the current one.
if (process.env.DEVDECK_AUTOSTART !== '0') syncAutostart(LAUNCH);

// ---------- telling the other tabs ----------
// Every browser fetches the config again, but only when what it would get has changed.
const configSnapshot = () => JSON.stringify(publicConfig());
const announceConfig = (before: string) => { if (configSnapshot() !== before) broadcast({ t: 'config' }); };

// ---------- databases ----------
const db = createDb({ dir: path.join(DATA, 'backups'), bin: () => MYSQL_BIN, creds: () => config.mysql });

// ---------- deployments ----------
// Tell the configured URL how a deploy ended. `text` is Slack's field, `content` Discord's.
function notifyDeploy(dep: Deployment, name: string) {
  const url = config.deploy?.notifyUrl;
  if (!url || dep.status === 'running') return;
  const text = `Devdeck: ${dep.status === 'ok' ? 'deployed' : 'deploy FAILED for'} ${name} (${dep.trigger}${dep.to ? `, ${dep.to.slice(0, 7)}` : ''})`;
  fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text, content: text, ...dep, log: undefined }), signal: AbortSignal.timeout(5000) })
    .catch((e) => console.error('deploy notification:', (e as Error).message));
}
const deploys = createDeploys({
  file: path.join(DATA, 'devdeck.db'),
  project: (id) => config.projects.find((p) => p.id === id),
  backup: async (name) => config.backup?.beforePull === false ? 'off in settings' : (await db.backup(name, '-pre-pull')).file,
  rescan: () => { const before = configSnapshot(); rescan(); announceConfig(before); },
  restart: restartProject,
  notify: notifyDeploy,
  changed: (projectId) => broadcast({ t: 'deploy', projectId }),
  buildScript: (id) => config.deploy?.build?.[id],
  secrets: () => (config.deploy ||= { secrets: {} }).secrets,
  saveSecrets: save,
});

let backupBusy = false;
async function backupTick() {
  if (backupBusy) return;
  const b = config.backup;
  if (!b?.enabled || Date.now() - (b.lastRun || 0) < b.everyHours * 3600_000) return;
  if (!(await listeningPids())[3306]) return; // MySQL off: try again next tick
  backupBusy = true;
  const started = Date.now();
  const result: string[] = [];
  try {
    try {
      for (const d of (await db.databases()).filter((x) => !x.system)) {
        try { await db.backup(d.name, '-auto'); result.push(d.name); } catch (e) { result.push(`${d.name}: ${(e as Error).message}`); }
      }
      db.prune(b.keep);
    } catch (e) { result.push((e as Error).message); }
  } finally {
    backupBusy = false;
    // The schedule may have been edited while the backup was running; record on the current object.
    const current = config.backup;
    if (current) { current.lastRun = started; current.lastResult = result; save(); }
  }
}
setInterval(() => backupTick().catch(console.error), 60_000);

// ---------- git summary for every project (sidebar + dashboard badges) ----------
const repoOf = (projectId: unknown) => {
  const p = config.projects.find((x) => x.id === projectId);
  if (!p || !git.isRepo(p.path)) throw fail('Not a git repository');
  return p.path;
};
let gitSummary: Record<string, GitSummary> = {};
let gitBusy = false;
async function refreshGit() {
  if (gitBusy || !clients.size) return; // nobody is watching: no git processes
  gitBusy = true;
  try {
    const next: Record<string, GitSummary> = {};
    let branchChanged = false;
    await Promise.all(config.projects.filter((p) => git.isRepo(p.path)).map(async (p) => {
      try {
        const s = await git.status(p.path);
        if (p.branch !== s.branch) { p.branch = s.branch; branchChanged = true; }
        next[p.id] = { branch: s.branch, upstream: s.upstream, ahead: s.ahead, behind: s.behind, changed: s.files.length };
      } catch {}
    }));
    // webhooks compare against the live branch. Caught: a failing write must not kill the server.
    if (branchChanged) try { save(); } catch (e) { console.error('git summary: config not saved:', (e as Error).message); }
    if (JSON.stringify(next) !== JSON.stringify(gitSummary)) { gitSummary = next; broadcast({ t: 'git', git: gitSummary }); }
  } finally { gitBusy = false; }
}
setInterval(refreshGit, 8000);

// ---------- accounts ----------
fs.mkdirSync(DATA, { recursive: true });
restrictDir(DATA);
const auth = createAuth({ file: path.join(DATA, 'devdeck.db') });
const audit = createAudit({ file: path.join(DATA, 'devdeck.db') });
// On the host PC you manage every account; from another PC only your own.
const targetUser = (id: unknown, { local, session }: Ctx) => (local && id ? Number(id) : (session as Session).userId);

// ---------- API ----------
const api: Record<string, Route> = {
  'GET /api/config': () => config,
  'GET /api/stats/history': () => statsHistory(),
  'PUT /api/config': ({ projects, roots, manual }) => {
    // Only user choices are editable; structure always comes from disk.
    if (Array.isArray(roots)) config.roots = config.roots.filter((r) => roots.includes(r));
    if (Array.isArray(manual)) config.manual = config.manual.filter((r) => manual.includes(r));
    if (projects !== undefined && !Array.isArray(projects)) throw fail('Invalid projects');
    const list = (Array.isArray(projects) ? projects : []) as Partial<Project>[];
    if (list.some((p) => !p || typeof p !== 'object' || Array.isArray(p))) throw fail('Invalid projects');
    const byId = new Map(list.map((p) => [p.id, p]));
    config.projects = config.projects.map((p) => {
      const n = byId.get(p.id);
      if (!n) return p;
      if (n.apps !== undefined && !Array.isArray(n.apps)) throw fail('Invalid apps');
      const apps = new Map((n.apps || []).filter((a) => a && typeof a === 'object').map((a) => [a.id, a]));
      return {
        ...p, name: String(n.name || p.name).slice(0, 80), hidden: n.hidden === undefined ? p.hidden : !!n.hidden,
        services: Array.isArray(n.services) ? n.services.filter((id) => config.services.some((s) => s.id === id)) : p.services,
        bootStart: n.bootStart === undefined ? p.bootStart : !!n.bootStart,
        apps: p.apps.map((a) => {
          const s = apps.get(a.id)?.autostart;
          return s === null || (typeof s === 'string' && a.scripts.includes(s)) ? { ...a, autostart: s } : a;
        }),
      };
    });
    rescan();
    return config;
  },
  'POST /api/scan': () => { rescan(); return config; },
  // Remove = forget, never delete from disk. A scanned project goes to `excluded` so rescans don't bring it back.
  'POST /api/projects/remove': async ({ id }) => {
    const p = config.projects.find((x) => x.id === id);
    if (!p) throw fail('Unknown project', 404);
    await handle({ t: 'stopAll', projectId: p.id });
    const key = pathKey(p.path);
    const wasManual = config.manual.some((m) => pathKey(m) === key);
    config.manual = config.manual.filter((m) => pathKey(m) !== key);
    const underRoot = config.roots.some((r) => pathKey(path.dirname(p.path)) === pathKey(r));
    if ((!wasManual || underRoot) && !config.excluded.some((e) => pathKey(e) === key)) config.excluded.push(p.path);
    config.projects = config.projects.filter((x) => x !== p);
    save();
    return config;
  },
  'POST /api/projects/restore': ({ path: raw }) => {
    const key = pathKey(str(raw));
    if (!config.excluded.some((e) => pathKey(e) === key)) throw fail('Not an excluded project', 404);
    config.excluded = config.excluded.filter((e) => pathKey(e) !== key);
    rescan();
    return config;
  },
  'POST /api/folders': ({ path: raw, kind }) => {
    const dir = path.resolve(str(raw).trim().replace(/^"|"$/g, ''));
    if (!isDir(dir)) throw fail(`Folder not found: ${dir}`);
    if (kind === 'project') {
      if (!scanProject(dir).apps.length) throw fail('No package.json found in this folder or its subfolders.');
      if (!config.manual.includes(dir)) config.manual.push(dir);
    } else if (!config.roots.includes(dir)) config.roots.push(dir);
    rescan();
    return config;
  },
  // Clone a repository into data/apps and add it as a project. It runs code from the repo (install), so it needs the same permission as a shell.
  'POST /api/deploy/clone': async ({ url }) => {
    const u = str(url).trim();
    if (!git.cloneUrlOk(u)) throw fail('Use an https://, ssh:// or git@host:path address.');
    const apps = path.join(DATA, 'apps');
    fs.mkdirSync(apps, { recursive: true });
    const base = git.repoDirName(u);
    let dest = path.join(apps, base);
    for (let i = 2; fs.existsSync(dest); i++) dest = path.join(apps, `${base}-${i}`);
    await git.clone(u, dest);
    if (!scanProject(dest).apps.length) { fs.rmSync(dest, { recursive: true, force: true }); throw fail('Cloned, but there is no package.json in it.'); }
    config.manual.push(dest);
    rescan();
    const p = config.projects.find((x) => pathKey(x.path) === pathKey(dest));
    for (const a of p?.apps || []) if (a.install && a.install !== 'ok') void handle({ t: 'install', appId: a.id });
    return { projectId: p?.id || null };
  },
  'POST /api/pick-folder': async () => ({ path: await pickFolder() }),
  'POST /api/open': ({ path: p, with: app }) => {
    const target = str(p);
    if (!knownPath(target)) throw fail('Unknown path');
    if (app === 'code') openInVsCode(target);
    else openPath(target);
    return { ok: true };
  },
  'POST /api/open-wt': ({ projectId }) => {
    if (!openWt(str(projectId))) throw fail('No starred scripts in this project. Star a script first.');
    return { ok: true };
  },

  // services
  'POST /api/services': (body) => {
    const svc = cleanService(body);
    if (!svc.cmd) throw fail('Command is required.');
    const i = config.services.findIndex((x) => x.id === svc.id);
    if (i >= 0) config.services[i] = svc; else config.services.push(svc);
    if (config.removedServices?.includes(svc.id)) config.removedServices = config.removedServices.filter((x) => x !== svc.id);
    save(); checkHealth();
    return config;
  },
  'POST /api/services/remove': ({ id }) => {
    const svcId = str(id);
    for (const r of terms.values()) if (r.serviceId === svcId) handle({ t: 'close', id: r.id });
    config.services = config.services.filter((x) => x.id !== svcId);
    config.removedServices = [...new Set([...(config.removedServices || []), svcId])];
    save();
    return config;
  },
  'POST /api/services/detect-xampp': ({ path: dir }) => {
    const requested = dir ? path.resolve(str(dir)) : undefined;
    const found = detectXampp(requested);
    if (!found.length) throw fail('XAMPP or MySQL/MariaDB not found. Install XAMPP (apachefriends.org) or MySQL, or pick the XAMPP folder.', 404);
    if (requested) rediscoverStack(requested);
    for (const svc of found) {
      if (!config.services.some((x) => x.id === svc.id)) config.services.push(svc);
      if (config.removedServices?.includes(svc.id)) config.removedServices = config.removedServices.filter((x) => x !== svc.id);
    }
    save(); rescan(); checkHealth();
    return config;
  },
  'POST /api/log': ({ path: p }) => {
    const file = str(p);
    // Only files a service declared as its log can be read.
    if (!config.services.some((s) => s.logs.includes(file))) throw fail('Not a registered log file', 403);
    if (!fs.existsSync(file)) return { text: '', missing: true };
    return tail(file);
  },
  'POST /api/docker/logs': async ({ id }) => {
    const out = await dockerLogs(str(id));
    if (out === null) throw fail('Unknown container', 404);
    return { text: out, size: out.length, mtime: Date.now() };
  },

  // .env
  'POST /api/env/read': ({ file }) => ({ text: fs.readFileSync(envFile(str(file)), 'utf8') }),
  'POST /api/env/write': ({ file, text }) => {
    const f = envFile(str(file));
    // Keep the previous version: a bad save must never lose secrets.
    const dir = path.join(DATA, 'env-backups');
    fs.mkdirSync(dir, { recursive: true });
    restrictDir(dir);
    const backup = path.join(dir, `${path.basename(path.dirname(f))}${path.basename(f)}.${Date.now()}`);
    fs.copyFileSync(f, backup);
    restrict(backup);
    fs.writeFileSync(f, str(text));
    rescan(); // .env changes the DB name and requirement checks
    return { ok: true };
  },

  // databases
  'POST /api/db/list': async () => ({ ...(await db.list()), schedule: config.backup }),
  'POST /api/db/backup': ({ name }) => db.backup(str(name)),
  'POST /api/db/restore': ({ file }) => db.restore(str(file)),
  'POST /api/db/delete-backup': ({ file }) => db.remove(str(file)),
  'POST /api/db/credentials': ({ user, password }) => {
    config.mysql = { user: (str(user) || 'root').slice(0, 64), password: str(password) };
    save();
    return { ok: true };
  },
  'POST /api/db/schedule': ({ enabled, everyHours, keep, beforePull }) => {
    config.backup = {
      ...config.backup, enabled: !!enabled, beforePull: beforePull !== false,
      everyHours: Math.min(Math.max(Number(everyHours) || 24, 1), 168), keep: Math.min(Math.max(Number(keep) || 7, 1), 100),
    };
    save();
    return config.backup;
  },
  // requirements checklist per project
  'POST /api/requirements': async ({ projectId }) => {
    const p = config.projects.find((x) => x.id === projectId);
    if (!p) throw fail('Unknown project', 404);
    const listening = await listeningPids();
    const databases = listening[3306] ? await db.databases().then((d) => d.map((x) => x.name), () => null) : null;
    return checkProject(p, { listening, databases, services: config.services, needed: neededServices(p) });
  },
  'POST /api/requirements/skip': ({ projectId, reqId, skip }) => {
    const p = config.projects.find((x) => x.id === projectId);
    if (!p) throw fail('Unknown project', 404);
    const id = str(reqId);
    if (!id || id.length > 1000) throw fail('Invalid reqId');
    const rest = (p.skippedReqs || []).filter((x) => x !== id);
    p.skippedReqs = skip === true ? [...rest, id] : rest;
    save();
    return { skippedReqs: p.skippedReqs };
  },
  'POST /api/requirements/fix': async ({ projectId, kind, arg }) => {
    const p = config.projects.find((x) => x.id === projectId);
    if (!p) throw fail('Unknown project', 404);
    const target = str(arg);
    if (kind === 'db') {
      if (target !== p.db) throw fail('Not this project\'s database');
      await db.create(target);
      return { message: `Created database ${target}` };
    }
    if (kind === 'env') {
      // Only an example file sitting in one of this project's folders.
      const dirs = new Set([p.path, ...p.apps.map((a) => a.path)]);
      if (!dirs.has(path.dirname(target)) || !/^\.env\.(example|sample|template|dist)$/i.test(path.basename(target)) || !fs.existsSync(target)) throw fail('Not an .env example of this project', 403);
      const message = fillEnv(target);
      rescan();
      return { message };
    }
    throw fail('Unknown fix');
  },
  'POST /api/db/open-folder': () => { fs.mkdirSync(db.DIR, { recursive: true }); openPath(db.DIR); return { ok: true }; },

  // git
  'POST /api/git/status': async ({ projectId }) => {
    const dir = repoOf(projectId);
    const [st, history] = await Promise.all([git.status(dir), git.log(dir)]);
    const p = config.projects.find((x) => x.id === projectId);
    if (p && p.branch !== st.branch) { p.branch = st.branch; save(); }
    return { ...st, log: history };
  },
  'POST /api/git/diff': async ({ projectId, file }) => {
    const dir = repoOf(projectId);
    // Only diff files git itself reports as changed, never an arbitrary path.
    const f = (await git.status(dir)).files.find((x) => x.path === file);
    if (!f) throw fail('File is no longer changed. Refresh.', 404);
    return { diff: await git.diff(dir, f.path, f.untracked) };
  },
  'POST /api/git/show': async ({ projectId, hash }) => ({ diff: await git.show(repoOf(projectId), str(hash)) }),
  'POST /api/git/commit': async ({ projectId, message, files }) => {
    const dir = repoOf(projectId);
    const changed = new Set((await git.status(dir)).files.map((f) => f.path));
    if (!Array.isArray(files) || !files.length || !files.every((f): f is string => typeof f === 'string' && changed.has(f))) {
      throw fail('Select changed files to commit. Refresh if the selection is stale.');
    }
    const out = await git.commit(dir, str(message), files);
    refreshGit();
    return { output: out };
  },
  'POST /api/git/remote': async ({ projectId, action }) => {
    // A pull can bring migrations: snapshot the project's database first (best effort, MySQL may be off).
    let note = '';
    const proj = config.projects.find((x) => x.id === projectId);
    if (action === 'pull' && proj?.db && config.backup?.beforePull !== false) {
      try { note = `DB backup: ${(await db.backup(proj.db, '-pre-pull')).file}\n`; }
      catch (e) { note = `DB backup skipped (${(e as Error).message}); pull continues without it\n`; }
    }
    const out = note + await git.remote(repoOf(projectId), str(action));
    if (action === 'pull') rescan(); // package.json may have changed
    refreshGit();
    return { output: out };
  },

  // deployments
  'POST /api/deploy/list': ({ projectId }) => ({ items: deploys.list(str(projectId)) }),
  'POST /api/deploy/start': ({ projectId }) => deploys.start(str(projectId), 'manual'),
  'POST /api/deploy/rollback': ({ id }) => deploys.rollback(Number(id)),
  'POST /api/deploy/cancel': ({ id }, { session }) => deploys.cancel(Number(id), (session as Session).user),
  // The webhook address and its secret: host PC only, the secret lets whoever holds it trigger deploys.
  'POST /api/deploy/hook': ({ projectId, rotate }) => {
    const id = str(projectId);
    if (!config.projects.some((p) => p.id === id)) throw fail('Unknown project', 404);
    const hook = `/hooks/deploy/${encodeURIComponent(id)}`;
    return { secret: deploys.secret(id, !!rotate), urls: lanAddresses().map((a) => `${SCHEME}://${a}:${PORT}${hook}`) };
  },
  // Which npm script a deploy runs after the code changed: one that really exists in the project, or empty for none.
  'POST /api/deploy/build': ({ projectId, script }) => {
    const p = config.projects.find((x) => x.id === str(projectId));
    if (!p) throw fail('Unknown project', 404);
    const s = str(script).trim();
    if (s && !p.apps.some((a) => a.scripts.includes(s))) throw fail(`No app in this project has a "${s}" script.`);
    const b = ((config.deploy ||= { secrets: {} }).build ||= {});
    if (s) b[p.id] = s; else delete b[p.id];
    save();
    return publicConfig();
  },
  'POST /api/deploy/notify': ({ url }) => {
    const u = str(url).trim();
    if (u && !/^https?:\/\/\S+$/i.test(u)) throw fail('Use an http(s) address.');
    (config.deploy ||= { secrets: {} }).notifyUrl = u || undefined;
    save();
    return publicConfig();
  },

  // accounts: the host PC manages everyone, a remote user only themself
  'GET /api/users': (_, { local, session }) => {
    const s = session as Session;
    return local
      ? { users: auth.users(), sessions: auth.allSessions().map((x) => ({ ...x, current: x.id === s.tokenHash })) }
      : { users: auth.users().filter((u) => u.id === s.userId), sessions: auth.sessions(s.userId).map((x) => ({ ...x, current: x.id === s.tokenHash })) };
  },
  'GET /api/audit': () => ({ items: audit.list() }),
  'POST /api/tokens': (_, { session }) => ({ items: auth.tokens((session as Session).userId) }),
  'POST /api/tokens/create': ({ name }, { session }) => ({ token: auth.createToken((session as Session).userId, name) }),
  'POST /api/tokens/delete': ({ id }, { session }) => { auth.deleteToken((session as Session).userId, Number(id)); return { ok: true }; },
  'POST /api/users/create': ({ username, password }) => { auth.createUser(username, password); return { ok: true }; },
  'POST /api/users/delete': ({ id }) => { auth.deleteUser(Number(id)); return { ok: true }; },
  'POST /api/users/password': ({ id, password, current }, ctx) => {
    const uid = targetUser(id, ctx);
    // Your own password needs the current one; the host PC may reset someone else's.
    if (uid === (ctx.session as Session).userId) auth.changePassword(uid, current, password); else auth.setPassword(uid, password);
    return { ok: true };
  },
  'POST /api/users/mfa/start': async ({ id }, ctx) => {
    const { secret, uri } = auth.startMfa(targetUser(id, ctx));
    return { secret, qr: await QRCode.toString(uri, { type: 'svg', margin: 1 }) };
  },
  'POST /api/users/mfa/confirm': ({ id, code }, ctx) => { auth.confirmMfa(targetUser(id, ctx), str(code).trim()); return { ok: true }; },
  'POST /api/users/mfa/disable': ({ id, code }, ctx) => {
    const uid = targetUser(id, ctx);
    // Remotely, turning MFA off needs a current code: a stolen session cookie alone is not enough.
    if (!ctx.local) auth.confirmMfa(uid, str(code).trim());
    auth.disableMfa(uid);
    return { ok: true };
  },
  'POST /api/sessions/revoke': ({ id }, { local, session }) => { auth.revoke(str(id), local ? null : (session as Session).userId); return { ok: true }; },

  // host PC
  'POST /api/resume': ({ enabled }) => {
    config.resumeRunning = !!enabled;
    config.resume = config.resumeRunning ? runningScripts() : [];
    save();
    return publicConfig();
  },
  'POST /api/autostart':({ enabled }) => { setAutostart(!!enabled, LAUNCH); return { enabled: autostartEnabled(LAUNCH) }; },
  'POST /api/shortcut': async () => ({ path: await desktopShortcut(LAUNCH) }),
  'POST /api/remote-shell': ({ enabled }) => { config.allowRemoteShell = !!enabled; save(); return publicConfig(); },
};

// Things that act on the host PC's desktop (or manage other people's accounts) are refused from another machine.
const LOCAL_ONLY = new Set(['POST /api/pick-folder', 'POST /api/open', 'POST /api/open-wt', 'POST /api/db/open-folder',
  'POST /api/autostart', 'POST /api/resume', 'POST /api/shortcut', 'POST /api/users/create', 'POST /api/users/delete',
  'POST /api/folders', 'POST /api/remote-shell', 'POST /api/deploy/hook', 'POST /api/deploy/notify']);
// Anything that runs commands (shell terminals, service commands, phpMyAdmin) is refused from another machine unless the host allows it.
const REMOTE_SHELL = new Set(['POST /api/services', 'POST /api/services/remove', 'POST /api/services/detect-xampp', 'POST /api/deploy/clone']);
// Routes an API token may call (scripts, CI): deploys only, never terminals or files.
const TOKEN_ROUTES = new Set(['POST /api/deploy/list', 'POST /api/deploy/start', 'POST /api/deploy/rollback', 'POST /api/deploy/cancel']);
// POST routes that only read: not worth a line in the audit log.
const READS = new Set(['POST /api/deploy/list', 'POST /api/tokens', 'POST /api/log', 'POST /api/docker/logs', 'POST /api/env/read', 'POST /api/db/list',
  'POST /api/requirements', 'POST /api/git/status', 'POST /api/git/diff', 'POST /api/git/show', 'POST /api/pick-folder']);
const SHELL_OFF = 'Remote shell access is off. Turn on "allowRemoteShell" on the host PC to use this from another device.';
const shellBlocked = (local: boolean) => !local && !config.allowRemoteShell;
const PUBLIC = new Set(['/login.html', '/style.css']);
const isPublic = (req: IncomingMessage, pathname: string) => req.method === 'GET' && (PUBLIC.has(pathname) || pathname.startsWith('/vendor/'));

// phpMyAdmin through Devdeck: Apache sees a local request (XAMPP allows it only from localhost) and Devdeck's login already ran.
function proxyPma(req: IncomingMessage, res: ServerResponse) {
  const port = config.services.find((s) => s.id === 'xampp-apache')?.port || 80;
  if (health[port] && health[port].foreign) return send(res, 502, `Port ${port} is used by ${health[port].name} (PID ${health[port].pid}), not Apache. Stop it or change Apache's port.`);
  const cookie = (req.headers.cookie || '').split(';').filter((c) => !c.trim().startsWith('dd_session=')).join(';');
  const headers = { ...req.headers, host: port === 80 ? 'localhost' : `localhost:${port}`, cookie };
  delete headers.origin;
  const up = http.request({ host: '127.0.0.1', port, path: req.url, method: req.method, headers }, (r) => {
    const h = { ...r.headers };
    if (h.location) h.location = h.location.replace(/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?/, '');
    res.writeHead(r.statusCode || 502, h);
    pipeline(r, res, () => {}); // a response cut midway ends the browser's request too
  });
  res.on('close', () => { if (!res.writableFinished) up.destroy(); }); // the browser gave up
  up.on('error', () => { if (!res.headersSent) send(res, 502, 'phpMyAdmin is not running. Start "phpMyAdmin" and "MySQL" in Devdeck > Services.'); });
  req.pipe(up);
}

// Push webhook (GitHub style). No session: the HMAC of the body, made with the project's secret, is the credential.
// It answers 401 for an unknown project and for a bad signature alike, so project ids cannot be probed.
async function webhook(req: IncomingMessage, res: ServerResponse) {
  const id = decodeURIComponent((req.url || '').slice('/hooks/deploy/'.length).split('?')[0]);
  const raw = await readRaw(req);
  if (!deploys.verify(id, raw, req.headers['x-hub-signature-256'])) return send(res, 401, { error: 'Bad signature' });
  const event = req.headers['x-github-event'];
  if (event === 'ping') return send(res, 200, { ok: true, pong: true });
  if (event && event !== 'push') return send(res, 200, { ok: true, skipped: `${event} event` });
  const body = parseObject(raw);
  const proj = config.projects.find((p) => p.id === id);
  if (!proj) return send(res, 401, { error: 'Bad signature' });
  let branch = proj.branch;
  if (git.isRepo(proj.path)) {
    try {
      branch = (await git.status(proj.path)).branch;
      if (proj.branch !== branch) { proj.branch = branch; save(); }
    } catch {}
  }
  // A push to some other branch (or to a detached checkout) is not a deploy of this checkout.
  if (typeof body.ref === 'string' && (!branch || body.ref !== `refs/heads/${branch}`)) {
    return send(res, 200, { ok: true, skipped: branch ? `push to ${body.ref}` : 'detached HEAD' });
  }
  audit.record('webhook', req.socket.remoteAddress || '', 'POST /hooks/deploy', `projectId=${id}`);
  try { send(res, 202, { id: (await deploys.start(id, 'webhook')).id }); }
  catch (e) { send(res, (e as HttpError).status || 500, { error: (e as Error).message }); }
}

async function onRequest(req: IncomingMessage, res: ServerResponse) {
  if (req.method === 'POST' && req.url?.startsWith('/hooks/deploy/')) return webhook(req, res);
  // Host check blocks DNS rebinding; same-origin check blocks other sites from triggering commands.
  if (!hostOk(req.headers.host)) return send(res, 403, 'bad host');
  const url = new URL(req.url || '/', 'http://x');
  const { pathname } = url;
  const key = `${req.method} ${pathname}`;
  const ip = req.socket.remoteAddress || '';
  const local = isLocalRequest(req);
  // A script with an API token has no cookie and no Origin header; it only gets the routes in TOKEN_ROUTES.
  const bearer = TOKEN_ROUTES.has(key) && String(req.headers.authorization).startsWith('Bearer ');
  const viaToken = bearer ? auth.tokenSession(req.headers.authorization) : null;
  if (bearer && !viaToken) return send(res, 401, { error: 'Invalid API token.' });
  if (req.method !== 'GET' && req.method !== 'HEAD' && !viaToken && !sameOrigin(req)) return send(res, 403, 'bad origin');
  const session = auth.session(req) ?? viaToken;
  // Before the first account exists only this PC gets in, and only to create that account.
  const setup = local && !auth.hasUsers();

  if (req.method === 'GET' && pathname === '/api/setup-state') return send(res, 200, { setup, local, hasUsers: auth.hasUsers() });
  if (req.method === 'POST' && pathname === '/api/setup') {
    if (!setup) return send(res, 403, { error: 'Setup is already done.' });
    const body = await readBody(req);
    // Another setup request may have completed while this one's body was arriving.
    if (auth.hasUsers()) return send(res, 403, { error: 'Setup is already done.' });
    try { auth.createUser(body.user, body.password); } catch (e) { return send(res, (e as HttpError).status || 400, { error: (e as Error).message }); }
    const r = auth.login(ip, body.user, body.password, req.headers['user-agent']);
    if ('token' in r) res.setHeader('set-cookie', auth.cookie(r.token, undefined, isSecure(req)));
    return send(res, 200, { ok: true });
  }
  if (req.method === 'POST' && (pathname === '/api/login' || pathname === '/api/login/mfa')) {
    if (!auth.hasUsers()) return send(res, 403, { error: local ? 'Create your account first.' : 'Network access is off. Create an account on the host PC first.' });
    const body = await readBody(req);
    const agent = req.headers['user-agent'];
    const r = pathname === '/api/login' ? auth.login(ip, body.user, body.password, agent) : auth.loginMfa(ip, body.ticket, body.code, agent);
    if ('error' in r) {
      if (r.status !== 429) audit.record(str(body.user) || '?', ip, `${key} failed`, r.error); // a locked-out flood must not push real entries out
      return send(res, r.status, { error: r.error });
    }
    if ('mfa' in r) return send(res, 200, { mfa: true, ticket: r.ticket });
    res.setHeader('set-cookie', auth.cookie(r.token, undefined, isSecure(req)));
    audit.record(auth.session({ headers: { cookie: `dd_session=${r.token}` } })!.user, ip, key);
    return send(res, 200, { ok: true });
  }
  if (!session) {
    if (!auth.hasUsers() && !local) return send(res, 403, 'Network access is off. Open Devdeck on the host PC and create an account.');
    if (isPublic(req, pathname)) return serveStatic(res, pathname);
    if (pathname.startsWith('/api/')) return send(res, 401, { error: setup ? 'Create your account first' : 'Login required' });
    return redirect(res, '/login.html');
  }
  if (pathname === '/phpmyadmin' || pathname.startsWith('/phpmyadmin/')) return shellBlocked(local) ? send(res, 403, SHELL_OFF) : proxyPma(req, res);
  if (req.method === 'POST' && pathname === '/api/logout') {
    auth.logout(session.tokenHash);
    disconnectRevokedSessions();
    res.setHeader('set-cookie', auth.cookie('', 0, isSecure(req)));
    return send(res, 200, { ok: true });
  }
  if (req.method === 'GET' && pathname === '/api/me') {
    return send(res, 200, {
      local, user: session.user, userId: session.userId, hasUsers: auth.hasUsers(),
      mfa: !!auth.users().find((u) => u.id === session.userId)?.totp_enabled,
      urls: lanAddresses().map((a) => `${SCHEME}://${a}:${PORT}`), https: !!tls, hostname: os.hostname(), autostart: local ? autostartEnabled(LAUNCH) : null,
    });
  }
  if (!local && LOCAL_ONLY.has(key)) return send(res, 403, { error: 'Only available on the host PC.' });
  if (REMOTE_SHELL.has(key) && shellBlocked(local)) return send(res, 403, { error: SHELL_OFF });
  if (req.method === 'GET' && pathname === '/api/icon') return serveIcon(res, url.searchParams.get('id'));
  const route = api[key];
  if (!route) return req.method === 'GET' ? serveStatic(res, pathname) : send(res, 404, 'not found');
  try {
    const body = req.method === 'GET' ? {} : await readBody(req);
    const who = viaToken ? `${session.user} (token)` : session.user;
    const logged = req.method !== 'GET' && !READS.has(key);
    const before = logged ? configSnapshot() : '';
    let out;
    try { out = await route(body, { local, session }); }
    catch (e) { if (logged) audit.record(who, ip, `${key} failed`, `${describe(body)} ${(e as Error).message}`.trim()); throw e; }
    if (logged) audit.record(who, ip, key, describe(body));
    disconnectRevokedSessions();
    if (logged) announceConfig(before);
    send(res, 200, out === config ? publicConfig() : out);
  } catch (e) {
    send(res, (e as HttpError).status || 500, { error: (e as Error).message });
  }
}

// URIError: the client sent malformed percent-encoding.
const handler = (req: IncomingMessage, res: ServerResponse) => { onRequest(req, res).catch((e) => { if (!res.headersSent) send(res, (e as HttpError).status || (e instanceof URIError ? 400 : 500), { error: (e as Error).message }); }); };
const server = tls ? https.createServer(tls, handler) : http.createServer(handler);

const socketSessions = new Map<WebSocket, IncomingMessage>();
function disconnectRevokedSessions() {
  for (const [ws, req] of socketSessions) {
    if (auth.session(req)) continue;
    clients.delete(ws);
    socketSessions.delete(ws);
    ws.close(1008, 'Session expired');
  }
}
setInterval(disconnectRevokedSessions, 30_000).unref();
const wss = new WebSocketServer({ noServer: true, maxPayload: 1 << 20 });
server.on('upgrade', (req, socket, head) => {
  if (!hostOk(req.headers.host) || !sameOrigin(req) || !auth.session(req)) return socket.destroy();
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
});
wss.on('connection', (ws, req) => {
  const local = isLocalRequest(req);
  clients.add(ws);
  socketSessions.set(ws, req);
  ws.send(JSON.stringify({ t: 'init', health, git: gitSummary, docker, stats, machine, terms: [...terms.values()].map((r) => ({ ...meta(r), buf: r.buf })) }));
  refreshDocker().catch(() => {});
  refreshGit(); // skipped while nobody watched
  ws.on('message', (raw) => {
    if (!auth.session(req)) { disconnectRevokedSessions(); return; }
    let msg: ClientMsg;
    try { msg = JSON.parse(String(raw)); } catch { return; }
    if (!msg || typeof msg.t !== 'string') return;
    const reply = (message: string) => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ t: 'error', message })); };
    // Shells, service commands, installs and host Docker/kill actions need allowRemoteShell.
    // Project script terminals (with a script and no serviceId) may still be started/typed into/restarted/closed.
    const blocked = shellBlocked(local);
    if (blocked) {
      const term = terms.get(typeof (msg as { id?: unknown }).id === 'string' ? (msg as { id: string }).id : '');
      const scriptTerm = !!term && !!term.script && !term.serviceId;
      const deny =
        msg.t === 'spawn' ? !msg.script
          : ['startService', 'stopService', 'restartService', 'install', 'docker', 'killPid', 'startAll', 'stopAll'].includes(msg.t) ? true
            : ['input', 'restart', 'kill', 'close'].includes(msg.t) ? !scriptTerm
              : false;
      if (deny) return reply(SHELL_OFF);
    }
    void handle(msg, reply, { allowServices: !blocked });
  });
  ws.on('error', () => ws.terminate());
  ws.on('close', () => { clients.delete(ws); socketSessions.delete(ws); });
});

// ---------- startup ----------
if (config.roots.length || config.manual.length) rescan();
// XAMPP installed? Its MySQL and Apache (phpMyAdmin) show up as services without any setup, unless the user removed them.
for (const svc of detectXampp()) if (!config.removedServices?.includes(svc.id) && !config.services.some((x) => x.id === svc.id)) { config.services.push(svc); save(); }
const apacheSvc = config.services.find((s) => s.id === 'xampp-apache');
if (apacheSvc && apacheSvc.name !== 'phpMyAdmin') { Object.assign(apacheSvc, { name: 'phpMyAdmin', url: '/phpmyadmin/' }); save(); }
const mysqlSvc = config.services.find((s) => s.id === 'xampp-mysql');
if (mysqlSvc?.url?.startsWith('http://localhost/phpmyadmin')) { mysqlSvc.url = '/phpmyadmin/'; save(); }
// Services and projects marked to start with Devdeck (skip a service whose port is already taken).
if (process.env.DEVDECK_AUTOSTART !== '0') listeningPids().then((pids) => {
  for (const s of config.services) if (s.autostart && !(s.port && pids[s.port])) startService(s.id);
  for (const p of config.projects) if (p.bootStart) startAll(p.id).catch((e) => console.error(`bootStart ${p.name}:`, e));
  return config.resumeRunning && config.resume?.length ? resumeScripts(config.resume) : undefined;
}).catch((e) => console.error('autostart:', e)).finally(() => { resumeStarted = true; });
refreshDocker();

server.on('error', (e: NodeJS.ErrnoException) => {
  if (e.code === 'EADDRINUSE') { console.log(`Devdeck is already running: ${SCHEME}://localhost:${PORT}`); process.exit(0); }
  throw e;
});
server.listen(PORT, HOST, () => {
  deploys.recover(); // only now: a second Devdeck exits on EADDRINUSE and must not touch the first one's deploys
  console.log(`Devdeck: ${SCHEME}://localhost:${PORT}  (network: ${lanAddresses().map((a) => `${SCHEME}://${a}:${PORT}`).join(', ')})`);
});
