// "Does this project have what it needs?" A checklist per project, each failed item with a fix where one exists.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Project, Requirement, Service } from './types.ts';

/**
 * Common stable Node version ranges, including minor/patch requirements.
 * Unsupported syntax is unknown rather than a misleading pass/fail.
 */
export function nodeSatisfies(spec: string, version = process.versions.node): boolean | null {
  if (!/^v?\d+\.\d+\.\d+$/.test(version)) return null;
  const actual = version.replace(/^v/, '').split('.').map(Number);
  const compare = (a: number[], b: number[]) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
  const upper = (lower: number[], index: number) => lower.map((n, i) => i < index ? n : i === index ? n + 1 : 0);
  const parts = spec.split('||').map((s) => s.trim()).filter(Boolean);
  if (!parts.length) return null;
  let unknown = false;
  for (const part of parts) {
    const conds = part.replace(/([<>=~^])\s+/g, '$1').split(/\s+/).filter(Boolean); // ">= 18" is one condition
    let ok = true, understood = true;
    for (const c of conds) {
      const m = c.match(/^(>=|>|<=|<|\^|~|=)?v?(\d+|x|\*)(?:\.(\d+|x|\*))?(?:\.(\d+|x|\*))?$/i);
      if (!m) { understood = false; break; }
      const op = m[1] || '';
      const components = m.slice(2, 5);
      const precision = components.findIndex((n) => n === undefined || /^[x*]$/i.test(n));
      const count = precision < 0 ? 3 : precision;
      if (components.slice(count).some((n) => n !== undefined && /^\d+$/.test(n))) { understood = false; break; }
      if (!count) { if (op && op !== '=') understood = false; continue; }
      const lower = components.map((n, i) => i < count ? Number(n) : 0);
      const cmp = compare(actual, lower);
      const ceiling = upper(lower, count - 1);
      if (op === '>=') ok &&= cmp >= 0;
      else if (op === '>') ok &&= count === 3 ? cmp > 0 : compare(actual, ceiling) >= 0;
      else if (op === '<=') ok &&= count === 3 ? cmp <= 0 : compare(actual, ceiling) < 0;
      else if (op === '<') ok &&= cmp < 0;
      else if (op === '~') ok &&= cmp >= 0 && compare(actual, upper(lower, count === 1 ? 0 : 1)) < 0;
      else if (op === '^') {
        const firstNonzero = lower.findIndex((n, i) => i < count && n > 0);
        ok &&= cmp >= 0 && compare(actual, upper(lower, firstNonzero < 0 ? count - 1 : firstNonzero)) < 0;
      } else ok &&= cmp >= 0 && compare(actual, ceiling) < 0;
    }
    if (!understood) { unknown = true; continue; }
    if (ok) return true;
  }
  return unknown ? null : false;
}

const readJson = (f: string) => { try { return JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, '')); } catch { return null; } };
const readText = (f: string) => { try { return fs.readFileSync(f, 'utf8').trim(); } catch { return ''; } };
export const envKeys = (text: string) => new Set([...text.matchAll(/^\s*(?:export\s+)?([A-Za-z_][\w.-]*)\s*=/gm)].map((m) => m[1]));
const EXAMPLE_RE = /^\.env\.(example|sample|template|dist)$/i;

interface Context { listening: Record<string, number>; databases: string[] | null; services: Service[]; needed: { id: string; auto: boolean }[] }

export function checkProject(p: Project, ctx: Context): Requirement[] {
  const out: Requirement[] = [];
  const dirs = [...new Set([p.path, ...p.apps.map((a) => a.path)])];
  const rel = (f: string) => path.relative(p.path, f).replaceAll('\\', '/') || '.';

  // Node version from engines.node / .nvmrc / .node-version
  for (const dir of dirs) {
    const spec = readJson(path.join(dir, 'package.json'))?.engines?.node || readText(path.join(dir, '.nvmrc')) || readText(path.join(dir, '.node-version'));
    if (!spec || /^(lts|node|stable)/i.test(spec)) continue;
    const ok = nodeSatisfies(String(spec));
    out.push({
      id: `node:${dir}`, label: `Node ${spec}${dirs.length > 1 ? ` (${rel(dir)})` : ''}`,
      status: ok === null ? 'unknown' : ok ? 'ok' : 'fail',
      detail: ok === null ? `Installed: ${process.version}. Can't tell from this range.` : `Installed: ${process.version}`,
    });
  }

  // Dependencies installed
  for (const a of p.apps.filter((x) => x.install)) {
    out.push({
      id: `deps:${a.id}`, label: p.apps.length > 1 ? `${a.name}: dependencies` : 'Dependencies',
      status: a.install === 'ok' ? 'ok' : 'fail',
      detail: a.install === 'ok' ? 'Dependencies satisfied (or none needed)' : a.install === 'missing' ? 'node_modules is missing' : 'Some packages from package.json are not installed',
      fix: a.install === 'ok' ? undefined : { kind: 'install', arg: a.id, label: `${a.pm} install` },
    });
  }

  // Services this project needs (ticked in Overview, or MySQL detected from its database settings)
  for (const { id, auto } of ctx.needed) {
    const s = ctx.services.find((x) => x.id === id);
    if (!s) continue;
    const up = !s.port || !!ctx.listening[s.port];
    out.push({
      id: `svc:${id}`, label: `${s.name} running`, status: up ? 'ok' : 'fail',
      detail: `${s.port ? (up ? `Listening on :${s.port}` : `Nothing on :${s.port}, starts with your scripts`) : 'No port to check'}${auto ? ' (needed: the project uses a database)' : ''}`,
      fix: up ? undefined : { kind: 'service', arg: id, label: `Start ${s.name}` },
    });
  }

  // .env next to every .env.example has all its keys
  for (const dir of dirs) {
    let files: string[] = [];
    try { files = fs.readdirSync(dir); } catch { continue; }
    for (const ex of files.filter((f) => EXAMPLE_RE.test(f))) {
      const env = path.join(dir, '.env');
      let want: Set<string>;
      try { want = envKeys(fs.readFileSync(path.join(dir, ex), 'utf8')); } catch { continue; }
      const id = `env:${dir}:${ex}`;
      if (!fs.existsSync(env)) {
        out.push({
          id, label: `${rel(path.join(dir, '.env'))}`, status: 'fail',
          detail: `Missing. ${ex} lists ${want.size} variable${want.size === 1 ? '' : 's'}.`,
          fix: { kind: 'env', arg: path.join(dir, ex), label: `Create from ${ex}` },
        });
        continue;
      }
      let have: Set<string>;
      try { have = envKeys(fs.readFileSync(env, 'utf8')); } catch { continue; }
      const missing = [...want].filter((k) => !have.has(k));
      out.push({
        id, label: `${rel(env)} complete`, status: missing.length ? 'warn' : 'ok',
        detail: missing.length ? `Missing from ${ex}: ${missing.slice(0, 6).join(', ')}${missing.length > 6 ? ` +${missing.length - 6}` : ''}` : `Has every key from ${ex}`,
        fix: missing.length ? { kind: 'env', arg: path.join(dir, ex), label: 'Add missing keys' } : undefined,
      });
    }
  }

  // The database the .env points at
  if (p.db) {
    const exists = ctx.databases?.includes(p.db);
    out.push({
      id: 'db', label: `Database ${p.db}`,
      status: ctx.databases === null ? 'unknown' : exists ? 'ok' : 'fail',
      detail: ctx.databases === null ? 'MySQL is not running, start it to check' : exists ? 'Exists in MySQL' : 'Not found in MySQL',
      fix: ctx.databases !== null && !exists ? { kind: 'db', arg: p.db, label: 'Create database' } : undefined,
    });
  }
  const skip = new Set(p.skippedReqs);
  return out.map((r) => skip.has(r.id) ? { ...r, status: 'unknown', skipped: true, fix: undefined } : r);
}

/** Create .env from the example, or append the keys it lacks (empty values, marked). Never overwrites a value. */
export function fillEnv(example: string): string {
  const dir = path.dirname(example);
  const env = path.join(dir, '.env');
  const exText = fs.readFileSync(example, 'utf8');
  if (!fs.existsSync(env)) { fs.writeFileSync(env, exText); return `Created .env from ${path.basename(example)}`; }
  const have = envKeys(fs.readFileSync(env, 'utf8'));
  const lines = exText.split(/\r?\n/).filter((l) => { const k = l.match(/^\s*(?:export\s+)?([A-Za-z_][\w.-]*)\s*=/)?.[1]; return k && !have.has(k); });
  if (!lines.length) return 'Nothing to add';
  fs.appendFileSync(env, `${os.EOL}# Added by Devdeck from ${path.basename(example)}${os.EOL}${lines.join(os.EOL)}${os.EOL}`);
  return `Added ${lines.length} key${lines.length === 1 ? '' : 's'} to .env`;
}

if (process.argv[1]?.endsWith('requirements.ts') && process.argv.includes('--test')) {
  assert.equal(nodeSatisfies('>=18', '24.14.0'), true);
  assert.equal(nodeSatisfies('^20', '24.14.0'), false);
  assert.equal(nodeSatisfies('20.x || 24.x', '24.14.0'), true);
  assert.equal(nodeSatisfies('v24.11.0', '24.14.0'), false);
  assert.equal(nodeSatisfies('>=18 <22', '24.14.0'), false);
  assert.equal(nodeSatisfies('lts/*', '24.14.0'), null);
  assert.deepEqual([...envKeys('A=1\n# B=2\nexport C="x"\n  D =\n')], ['A', 'C', 'D']);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-req-'));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ engines: { node: '>=99' } }));
  fs.writeFileSync(path.join(dir, '.env.example'), 'DB_HOST=localhost\nDB_DATABASE=app\nSECRET=\n');
  fs.writeFileSync(path.join(dir, '.env'), 'DB_HOST=127.0.0.1\n');
  const project: Project = {
    id: dir, name: 'x', path: dir, branch: null, icon: null, envFiles: [], db: 'app', services: ['mysql'],
    apps: [{ id: dir, name: 'x', path: dir, pm: 'npm', scripts: [], cmds: {}, stack: [], version: null, install: 'missing', autostart: null }],
  };
  const svc: Service = { id: 'mysql', name: 'MySQL', cmd: 'x', stopCmd: '', cwd: '', port: 3306, url: '', logs: [], autostart: false };
  const byId = (r: Requirement[]) => Object.fromEntries(r.map((x) => [x.id.split(':')[0], x]));
  const needed = [{ id: 'mysql', auto: false }];
  let r = byId(checkProject(project, { listening: {}, databases: null, services: [svc], needed }));
  assert.equal(r.node.status, 'fail');
  assert.equal(r.deps.fix?.kind, 'install');
  assert.equal(r.svc.status, 'fail');
  assert.equal(r.env.status, 'warn');
  assert.match(r.env.detail, /DB_DATABASE, SECRET/);
  assert.equal(r.db.status, 'unknown');
  assert.equal(fillEnv(path.join(dir, '.env.example')), 'Added 2 keys to .env');
  assert.match(fs.readFileSync(path.join(dir, '.env'), 'utf8'), /^DB_HOST=127\.0\.0\.1/, 'existing value untouched');
  r = byId(checkProject(project, { listening: { 3306: 1 }, databases: ['other'], services: [svc], needed }));
  assert.equal(r.env.status, 'ok');
  assert.equal(r.svc.status, 'ok');
  assert.equal(r.db.fix?.kind, 'db');
  r = byId(checkProject({ ...project, skippedReqs: [`node:${dir}`, 'db'] }, { listening: {}, databases: ['other'], services: [svc], needed }));
  assert.deepEqual([r.node.status, r.node.skipped, r.db.status, r.db.skipped, r.db.fix], ['unknown', true, 'unknown', true, undefined]);
  assert.equal(r.svc.skipped, undefined);
  fs.rmSync(dir, { recursive: true });
  console.log('requirements.ts: all checks passed');
}
