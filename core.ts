// Shared state and helpers: paths, config on disk, project scan, broadcasting to browsers.
import fs from 'node:fs';
import path from 'node:path';
import type { WebSocket } from 'ws';
import { scanAll, merge, pathKey } from './scan.ts';
import { detectStack, dropStandalone, restrict, restrictDir } from './platform.ts';
import { open, seal } from './vault.ts';
import type { App, Config, Project, PublicConfig, ServerMsg, Service } from './types.ts';

export const ROOT = import.meta.dirname;
// A separate data directory allows tests and previews without touching personal accounts/config.
export const DATA = path.resolve(process.env.DEVDECK_DATA_DIR || path.join(ROOT, 'data'));
export const PORT = Number(process.env.PORT) || 4321;
// Listens on the network, but nothing past the login gate answers until you sign in.
export const HOST = process.env.HOST || '0.0.0.0';

export type HttpError = Error & { status: number };
export const fail = (message: string, status = 400): HttpError => Object.assign(new Error(message), { status });
export const isDir = (p: string) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
export { run } from './platform.ts';

// ---------- config ----------
const CONFIG_FILE = path.join(DATA, 'config.json');
export const config: Config = { roots: [], manual: [], excluded: [], projects: [], services: [], mysql: { user: 'root', password: '' } };
// A broken config.json is set aside (never overwritten); the last good copy (.bak) is tried next.
for (const f of [CONFIG_FILE, `${CONFIG_FILE}.bak`]) {
  if (!fs.existsSync(f)) continue;
  try { Object.assign(config, JSON.parse(fs.readFileSync(f, 'utf8'))); break; }
  catch { try { fs.renameSync(f, `${f}.corrupt-${Date.now()}`); } catch {} }
}
config.excluded ||= [];
dropStandalone(config.services || []);
// Secrets sit sealed in config.json (vault.ts) and open in memory.
const SECRET_FIELDS = (c: Config, f: (v: string) => string) => {
  if (c.mysql?.password) c.mysql.password = f(c.mysql.password);
  if (c.deploy?.notifyUrl) c.deploy.notifyUrl = f(c.deploy.notifyUrl); // Slack/Discord URLs carry a token
  for (const k of Object.keys(c.deploy?.secrets || {})) c.deploy!.secrets[k] = f(c.deploy!.secrets[k]);
};
SECRET_FIELDS(config, (v) => open(DATA, v));
export const save = () => {
  fs.mkdirSync(DATA, { recursive: true });
  restrictDir(DATA);
  const tmp = `${CONFIG_FILE}.tmp`;
  const onDisk = structuredClone(config);
  SECRET_FIELDS(onDisk, (v) => seal(DATA, v));
  fs.writeFileSync(tmp, JSON.stringify(onDisk, null, 2));
  restrict(tmp); // holds the MySQL password and deploy secrets
  try { fs.copyFileSync(CONFIG_FILE, `${CONFIG_FILE}.bak`); } catch {}
  fs.renameSync(tmp, CONFIG_FILE);
};
// Secrets (MySQL password) never leave the server.
export const publicConfig = (): PublicConfig => {
  const { deploy, ...rest } = config;
  return { ...rest, mysql: { user: config.mysql?.user || 'root', hasPassword: !!config.mysql?.password },
    deploy: { hooks: Object.keys(deploy?.secrets || {}), notify: !!deploy?.notifyUrl, build: deploy?.build || {} } };
};

// ---------- MySQL + phpMyAdmin: XAMPP, or a MySQL/MariaDB on PATH (see platform.ts) ----------
let STACK = detectStack();
export let XAMPP = STACK.root;
export let MYSQL_BIN = STACK.mysqlBin;
/** Re-detect XAMPP/MySQL (after the user points the UI at a custom XAMPP folder) and update htdocs/db tool paths. */
export function rediscoverStack(dir?: string) {
  STACK = detectStack(dir);
  XAMPP = STACK.root;
  MYSQL_BIN = STACK.mysqlBin;
  return STACK;
}

export const cleanService = (b: Partial<Record<keyof Service, unknown>>): Service => ({
  id: typeof b.id === 'string' && b.id ? b.id : `svc-${Date.now().toString(36)}`,
  name: String(b.name || '').trim().slice(0, 60) || 'Service',
  cmd: String(b.cmd || '').trim(),
  stopCmd: String(b.stopCmd || '').trim(),
  cwd: String(b.cwd || '').trim(),
  port: Number(b.port) > 0 && Number(b.port) < 65536 ? Number(b.port) : null,
  url: /^(https?:\/\/|\/)/.test(String(b.url || '')) ? String(b.url) : '',
  logs: (Array.isArray(b.logs) ? b.logs : String(b.logs || '').split('\n')).map((l) => String(l).trim()).filter(Boolean),
  autostart: b.autostart === true || b.autostart === 'on',
});

export function detectXampp(dir?: string): Service[] {
  return detectStack(dir).services.map(cleanService);
}

// ---------- projects ----------
const XAMPP_SAMPLES = new Set(['dashboard', 'img', 'webalizer', 'xampp']);
export function rescan() {
  const htdocs = XAMPP && pathKey(path.join(XAMPP, 'htdocs'));
  config.projects = merge(config.projects, scanAll(config)
    .filter((p) => pathKey(p.id) !== pathKey(ROOT)) // Devdeck itself is not a project
    .filter((p) => !(htdocs && pathKey(path.dirname(p.path)) === htdocs && XAMPP_SAMPLES.has(p.name.toLowerCase())))
    .map((p) => htdocs && pathKey(p.path).startsWith(htdocs + path.sep)
      ? { ...p, url: `http://localhost/${p.path.slice(htdocs.length + 1).replaceAll('\\', '/')}/` } : p), config.manual, config.roots, config.excluded);
  save();
}
export function findApp(appId: string | undefined): { project?: Project; app?: App } {
  for (const p of config.projects) {
    const a = p.apps.find((x) => x.id === appId);
    if (a) return { project: p, app: a };
  }
  return {};
}

// ---------- browsers ----------
export const clients = new Set<WebSocket>();
export const broadcast = (msg: ServerMsg) => { const s = JSON.stringify(msg); for (const c of clients) {
  // A stalled browser must not make the server buffer terminal output without limit.
  if (msg.t === 'output' && c.bufferedAmount > 8 << 20) continue;
  c.send(s);
} };
