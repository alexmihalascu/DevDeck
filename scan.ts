import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { App, InstallState, PackageManager, Project } from './types.ts';

const IGNORE = new Set(['node_modules', '.git', 'dist', 'build', '.next', 'out', 'coverage', '.turbo', '.cache']);
export const PMS: readonly PackageManager[] = ['npm', 'pnpm', 'yarn', 'bun', 'composer'];

interface PackageJson { scripts?: Record<string, string>; dependencies?: Record<string, string>; devDependencies?: Record<string, string>; version?: string; workspaces?: unknown; packageManager?: unknown }
interface ComposerJson { scripts?: Record<string, string | string[]>; require?: Record<string, string>; 'require-dev'?: Record<string, string>; version?: string }

const subdirs = (dir: string): string[] => {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !IGNORE.has(d.name) && !d.name.startsWith('.'))
      .map((d) => path.join(dir, d.name));
  } catch { return []; }
};

const readJson = <T>(file: string): T | null => { try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) as T; } catch { return null; } };
const readPkg = (dir: string) => readJson<PackageJson>(path.join(dir, 'package.json'));
export const readScripts = (dir: string, pm: PackageManager = 'npm'): string[] | null => {
  const p = readJson<PackageJson | ComposerJson>(path.join(dir, pm === 'composer' ? 'composer.json' : 'package.json'));
  return p && Object.keys(p.scripts || {});
};
export const runCmd = (pm: PackageManager, script: string): string[] => pm === 'composer' ? ['composer', 'run-script', script] : [pm, 'run', script];

const has = (dir: string, ...files: string[]) => files.some((f) => fs.existsSync(path.join(dir, f)));

// PHP projects (htdocs style): composer.json, Laravel's artisan, WordPress, or a plain index.php.
function phpApp(dir: string): App | null {
  if (!has(dir, 'composer.json', 'index.php', 'artisan', 'wp-config.php', 'public/index.php')) return null;
  const composer = readJson<ComposerJson>(path.join(dir, 'composer.json'));
  const req = { ...composer?.require, ...composer?.['require-dev'] };
  const scripts = Object.keys(composer?.scripts || {});
  const stack = ['php',
    has(dir, 'artisan') && 'laravel', has(dir, 'wp-config.php', 'wp-content') && 'wordpress',
    'symfony/framework-bundle' in req && 'symfony', 'codeigniter4/framework' in req && 'codeigniter',
  ].filter((s): s is string => !!s);
  return {
    id: `${dir}#php`, name: 'php', kind: 'php', path: dir, pm: 'composer', scripts,
    cmds: Object.fromEntries(scripts.map((s) => [s, ([] as string[]).concat(composer?.scripts?.[s] ?? []).join(' && ')])),
    stack, version: composer?.version || null, autostart: null,
  };
}

// A candidate file must resolve inside its own project/app folder: a symlink to an arbitrary host file is ignored.
const within = (root: string, file: string) => {
  try {
    const r = fs.realpathSync(root);
    const f = fs.realpathSync(file);
    return (f === r || f.startsWith(r + path.sep)) && fs.statSync(f).isFile();
  } catch { return false; }
};
// .env files are listed (and editable) per project; DB name links straight into phpMyAdmin.
const ENV_RE = /^\.env(\.[\w.-]+)?$/;
const envFiles = (dirs: string[]) => {
  const roots = [...new Set(dirs)];
  return roots.flatMap((d) => {
    try {
      return fs.readdirSync(d).filter((f) => ENV_RE.test(f)).map((f) => path.join(d, f))
        .filter((f) => roots.some((root) => within(root, f)));
    } catch { return []; }
  });
};
export function dbName(files: string[]): string | null {
  for (const f of files) {
    let text = '';
    try { text = fs.readFileSync(f, 'utf8'); } catch { continue; }
    if (f.endsWith('wp-config.php')) {
      const m = text.match(/define\(\s*['"]DB_NAME['"]\s*,\s*['"]([^'"]+)['"]/);
      if (m) return m[1];
      continue;
    }
    // [ \t] only: \s would run over the line break and read the next line as the value of an empty key.
    const v = (k: string) => text.match(new RegExp(`^[ \\t]*(?:export[ \\t]+)?${k}[ \\t]*=[ \\t]*["']?([^"'\\r\\n#]+)`, 'm'))?.[1]?.trim();
    const connection = v('DB_CONNECTION');
    if (connection && !/^(mysql|mariadb)$/i.test(connection)) return null; // sqlite, pgsql...: nothing for MySQL to serve
    const name = v('DB_DATABASE') || v('DB_NAME') || v('MYSQL_DATABASE') || v('DATABASE_URL')?.match(/^(?:mysql|mariadb)[^:]*:\/\/[^/]+\/([^?\s]+)/)?.[1];
    if (name) return name;
  }
  return null;
}

// Shown as tags in the overview; order = display priority.
const STACK = ['next', 'nuxt', '@sveltejs/kit', 'astro', 'vite', 'react', 'vue', 'svelte', '@angular/core', 'express', 'fastify', 'hono', '@nestjs/core', 'koa', 'electron', 'prisma', 'drizzle-orm', 'mongoose', 'typescript', 'tailwindcss', 'vitest', 'jest', 'playwright'];
const LABEL: Record<string, string> = { '@sveltejs/kit': 'sveltekit', '@angular/core': 'angular', '@nestjs/core': 'nestjs', 'drizzle-orm': 'drizzle' };

function gitBranch(dir: string): string | null {
  try {
    const dotgit = path.join(dir, '.git');
    const st = fs.statSync(dotgit);
    // Worktrees/submodules use a .git file pointing at the real git dir.
    const gitdir = st.isFile()
      ? (() => {
        const m = fs.readFileSync(dotgit, 'utf8').match(/^gitdir:\s*(.+)$/m);
        return m ? path.resolve(dir, m[1].trim()) : null;
      })()
      : dotgit;
    if (!gitdir) return null;
    const head = fs.readFileSync(path.join(gitdir, 'HEAD'), 'utf8').trim();
    return head.startsWith('ref: refs/heads/') ? head.slice(16) : null; // detached HEAD is not a branch
  } catch { return null; }
}

// Per folder, package.json "packageManager" ("pnpm@9.1.0", what Corepack enforces) wins over a lockfile.
function detectPm(...dirs: string[]): PackageManager {
  for (const d of dirs) {
    const declared = String(readPkg(d)?.packageManager ?? '').match(/^(npm|pnpm|yarn|bun)@/)?.[1];
    if (declared) return declared as PackageManager;
    if (fs.existsSync(path.join(d, 'pnpm-lock.yaml'))) return 'pnpm';
    if (fs.existsSync(path.join(d, 'yarn.lock'))) return 'yarn';
    if (fs.existsSync(path.join(d, 'bun.lockb')) || fs.existsSync(path.join(d, 'bun.lock'))) return 'bun';
    if (fs.existsSync(path.join(d, 'package-lock.json'))) return 'npm';
  }
  return 'npm';
}

// Where frameworks keep app icons; first hit wins, so vector/large formats come first.
const ICONS = [
  'app/icon.svg', 'src/app/icon.svg', 'public/favicon.svg', 'public/icon.svg', 'public/logo.svg', 'static/favicon.svg',
  'app/icon.png', 'src/app/icon.png', 'app/apple-icon.png', 'public/apple-touch-icon.png', 'public/icon.png', 'public/logo.png',
  'public/logo192.png', 'public/favicon.png', 'static/favicon.png', 'build/icon.png', 'resources/icon.png', 'assets/icon.png', 'src/assets/logo.svg', 'src/assets/logo.png',
  'app/favicon.ico', 'src/app/favicon.ico', 'public/favicon.ico', 'static/favicon.ico', 'favicon.ico', 'icon.png', 'logo.svg', 'logo.png',
];
const findIcon = (dirs: string[]): string | null => {
  for (const rel of ICONS) for (const d of dirs) {
    const f = path.join(d, rel);
    if (fs.existsSync(f) && dirs.some((root) => within(root, f))) return f;
  }
  return null;
};

// node_modules missing, or a dependency from package.json not installed (e.g. after a pull added one).
// Checks content, not timestamps: git checkouts and script edits touch mtimes without changing what's needed.
export function installState(dir: string, pkg: PackageJson | null = readPkg(dir)): InstallState {
  const deps = Object.keys({ ...pkg?.dependencies, ...pkg?.devDependencies });
  if (!deps.length) return 'ok'; // nothing to install, so no node_modules is fine
  // Workspace packages may hoist dependencies to a parent node_modules.
  const roots = [dir];
  let cur = path.resolve(dir);
  for (let i = 0; i < 6; i++) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    const parentPkg = readPkg(parent);
    if (fs.existsSync(path.join(parent, 'pnpm-workspace.yaml')) || (parentPkg && parentPkg.workspaces)) roots.push(parent);
    cur = parent;
  }
  if (roots.some((r) => fs.existsSync(path.join(r, '.pnp.cjs')))) return 'ok'; // Yarn PnP has no node_modules to inspect
  if (!roots.some((r) => fs.existsSync(path.join(r, 'node_modules')))) return 'missing';
  return deps.every((d) => roots.some((r) => fs.existsSync(path.join(r, 'node_modules', d, 'package.json')))) ? 'ok' : 'stale';
}

// Project = folder; apps = every package.json at depth 0..2 (root, backend/, packages/api/ ...)
export function scanProject(dir: string): Project {
  const candidates = [dir, ...subdirs(dir).flatMap((d) => [d, ...subdirs(d)])];
  const apps: App[] = [];
  for (const appDir of candidates) {
    const pkg = readPkg(appDir);
    if (!pkg) continue;
    const scripts = Object.keys(pkg.scripts || {});
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    apps.push({
      id: appDir,
      name: path.relative(dir, appDir).replaceAll('\\', '/') || path.basename(dir),
      path: appDir,
      pm: detectPm(appDir, dir),
      scripts,
      cmds: pkg.scripts || {},
      stack: STACK.filter((d) => d in deps).map((d) => LABEL[d] || d),
      version: pkg.version || null,
      install: installState(appDir, pkg),
      autostart: ['dev', 'start', 'serve'].find((s) => scripts.includes(s)) || null,
    });
  }
  const php = phpApp(dir);
  if (php) apps.push(php);
  const envs = envFiles([dir, ...apps.map((a) => a.path)]);
  return {
    id: dir, name: path.basename(dir), path: dir, branch: gitBranch(dir),
    icon: findIcon([dir, ...apps.map((a) => a.path)]), envFiles: envs,
    db: dbName([...envs.filter((f) => !/example|sample|template|dist/i.test(path.basename(f))), path.join(dir, 'wp-config.php')]),
    apps,
  };
}

/** Comparison key for a folder path (no trailing slash; case-insensitive on Windows and macOS, whose default volumes are, but not on Linux). */
export const pathKey = (p: string, platform: NodeJS.Platform = process.platform) => { const r = path.resolve(p); return platform === 'win32' || platform === 'darwin' ? r.toLowerCase() : r; };

export function scanAll({ roots = [], manual = [], excluded = [] }: { roots?: string[]; manual?: string[]; excluded?: string[] }): Project[] {
  const seen = new Set(excluded.map((p) => pathKey(p)));
  const dirs = [...roots.flatMap(subdirs), ...manual].map((dir) => path.resolve(dir)).filter((dir) => {
    const key = pathKey(dir);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return dirs.map(scanProject).filter((p) => p.apps.length);
}

// A package.json that is there but cannot be read or parsed (half-written, merge conflict, locked): not the same as deleted.
const brokenPkg = (a: App) => {
  if (a.kind === 'php') return false;
  try { JSON.parse(fs.readFileSync(path.join(a.path, 'package.json'), 'utf8').replace(/^\uFEFF/, '')); return false; }
  catch (e) { return !['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code ?? ''); }
};

// Fresh scan wins for structure, old config wins for user choices (name, hidden, autostart, links).
export function merge(oldProjects: Project[] = [], fresh: Project[], manual: string[] = [], roots: string[] = [], excluded: string[] = []): Project[] {
  const old = new Map(oldProjects.map((p) => [p.id, p]));
  // A folder that is temporarily unreachable (unplugged drive, network share) or has an unparsable package.json
  // keeps its settings, marked missing. "Remove" forgets it for good.
  const keys = new Set(manual.map((p) => pathKey(p)));
  const rootKeys = new Set(roots.map((p) => pathKey(p)));
  const skip = new Set(excluded.map((p) => pathKey(p)));
  const gone = oldProjects.filter((o) => {
    const key = pathKey(o.path);
    if (skip.has(key) || fresh.some((p) => p.id === o.id)) return false;
    if (!keys.has(key) && !rootKeys.has(pathKey(path.dirname(o.path)))) return false;
    return !fs.existsSync(o.path) || o.apps.some(brokenPkg);
  }).map((o) => ({ ...o, missing: true }));
  return [...fresh, ...gone].map((p) => {
    const o = old.get(p.id);
    if (!o) return p;
    const oldApps = new Map(o.apps.map((a) => [a.id, a]));
    return {
      ...p, name: o.name, hidden: o.hidden, services: o.services, bootStart: o.bootStart, skippedReqs: o.skippedReqs,
      apps: [
        ...p.apps.map((a) => {
          const oa = oldApps.get(a.id);
          return oa && (oa.autostart === null || a.scripts.includes(oa.autostart)) ? { ...a, autostart: oa.autostart } : a;
        }),
        ...o.apps.filter((a) => !p.apps.some((x) => x.id === a.id) && brokenPkg(a)),
      ],
    };
  });
}

// A service is only "up" when the program on its port is the one its command starts (IIS or Skype on :80 are not Apache).
const LAUNCHERS = new Set(['cmd', 'powershell', 'pwsh', 'node', 'npm', 'npx', 'python', 'python3', 'java', 'docker', 'wsl', 'wscript', 'sh', 'bash', 'zsh', 'fish', 'env', 'sudo']);
// A wrapper script shows up under its interpreter's name (or whatever it execs), never its own.
const SCRIPT_RE = /\.(sh|bash|zsh|fish|command|py|pyw|js|mjs|cjs|ts|rb|pl|php|cmd|bat|ps1|vbs)$/i;
/** The program a command starts when it names one explicitly: "x.exe" anywhere, or an absolute path ("/opt/lampp/bin/mysqld"). Scripts and PATH lookups: null. */
export function exeName(cmd: string): string | null {
  const exe = cmd.match(/([\w.-]+)\.exe\b/i)?.[1];
  if (exe) return exe.toLowerCase();
  const m = cmd.match(/^(?:&\s*)?(?:'([^']+)'|"([^"]+)"|(\S+))/);
  const first = m && (m[1] ?? m[2] ?? m[3]);
  return first?.startsWith('/') && !SCRIPT_RE.test(first) ? path.posix.basename(first).toLowerCase() : null;
}
/** Is the process called `owner` the program `exe`? Linux cuts process names to 15 characters. */
export const sameProgram = (exe: string, owner: string) => owner.toLowerCase() === (owner.length === 15 ? exe.slice(0, 15) : exe);
export function isForeign(cmd: string, owner: string | null | undefined): boolean {
  const exe = exeName(cmd);
  return !!(exe && owner && !LAUNCHERS.has(exe) && !sameProgram(exe, owner));
}

if (process.argv[1]?.endsWith('scan.ts') && process.argv.includes('--test')) {
  const apache = String.raw`& 'C:\xampp\apache\bin\httpd.exe'`;
  assert.equal(isForeign(apache, 'System'), true);
  assert.equal(isForeign(apache, 'httpd'), false);
  assert.equal(isForeign(apache, null), false);
  assert.equal(isForeign('npm run dev', 'node'), false);
  assert.equal(isForeign('cmd.exe /c redis', 'redis-server'), false);
  assert.equal(exeName("'/opt/lampp/bin/mysqld' --standalone"), 'mysqld');
  assert.equal(isForeign('/srv/start.sh --port 1', 'nginx'), false);
  assert.equal(isForeign("'/opt/lampp/bin/httpd' -DFOREGROUND", 'nginx'), true);
  assert.equal(isForeign("'/opt/lampp/bin/httpd' -DFOREGROUND", 'httpd'), false);
  assert.equal(isForeign('./start.sh', 'nginx'), false);
  assert.equal(pathKey('/Foo/Bar', 'linux') === pathKey('/foo/bar', 'linux'), false);
  assert.equal(pathKey('/Foo/Bar', 'darwin'), pathKey('/foo/bar', 'darwin'));
  assert.equal(pathKey('/Foo/Bar', 'win32'), pathKey('/foo/bar', 'win32'));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-scan-'));
  const write = (rel: string, content: string) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  };
  const find = <T extends { name: string }>(list: T[], name: string): T => {
    const x = list.find((p) => p.name === name);
    assert.ok(x, `missing ${name}`);
    return x;
  };
  write('shop/backend/package.json', JSON.stringify({ scripts: { start: 'node .', dev: 'nodemon' }, dependencies: { express: '5', '@nestjs/core': '1' } }));
  write('shop/.git/HEAD', 'ref: refs/heads/feature/x\n');
  write('shop/frontend/package.json', JSON.stringify({ scripts: { dev: 'vite', build: 'vite build' } }));
  write('shop/frontend/pnpm-lock.yaml', '');
  write('shop/frontend/public/favicon.ico', 'x');
  write('shop/frontend/src/app/icon.svg', '<svg/>');
  write('shop/frontend/node_modules/x/package.json', JSON.stringify({ scripts: { evil: 'x' } }));
  write('notes/readme.md', 'no package.json');
  write('mono/package.json', JSON.stringify({ scripts: { start: 'x' } }));
  write('mono/packages/api/package.json', '{broken json');

  const projects = scanAll({ roots: [root] });
  assert.deepEqual(projects.map((p) => p.name).sort(), ['mono', 'shop']);
  const shop = find(projects, 'shop');
  assert.deepEqual(shop.apps.map((a) => a.name).sort(), ['backend', 'frontend']);
  const fe = find(shop.apps, 'frontend');
  assert.equal(fe.pm, 'pnpm');
  assert.equal(fe.autostart, 'dev');
  const be = find(shop.apps, 'backend');
  assert.equal(be.pm, 'npm');
  assert.deepEqual(be.stack, ['express', 'nestjs']);
  assert.equal(be.cmds.dev, 'nodemon');
  assert.equal(shop.branch, 'feature/x');
  assert.equal(shop.icon, path.join(root, 'shop/frontend/src/app/icon.svg'));
  assert.equal(find(projects, 'mono').icon, null);

  // PHP + env + db detection
  write('blog/wp-config.php', "<?php define( 'DB_NAME', 'wp_blog' );");
  write('blog/index.php', '<?php');
  write('shop/backend/.env', 'PORT=1\nDATABASE_URL="mysql://root:@localhost:3306/shop_db?x=1"\n');
  write('shop/backend/.env.example', 'DB_DATABASE=nope');
  write('lara/artisan', '');
  write('lara/composer.json', JSON.stringify({ require: { 'laravel/framework': '11' }, scripts: { dev: ['php artisan serve'] } }));
  write('lara/.env', 'DB_DATABASE=lara_app');
  const again = scanAll({ roots: [root] });
  const blog = find(again, 'blog');
  assert.deepEqual(blog.apps.map((a) => a.kind), ['php']);
  assert.ok(blog.apps[0].stack.includes('wordpress'));
  assert.equal(blog.db, 'wp_blog');
  const shop2 = find(again, 'shop');
  assert.equal(shop2.db, 'shop_db');
  assert.equal(shop2.envFiles.length, 2);
  const lara = find(again, 'lara');
  assert.ok(lara.apps[0].stack.includes('laravel'));
  assert.equal(lara.apps[0].cmds.dev, 'php artisan serve');
  assert.equal(lara.db, 'lara_app');
  assert.deepEqual(readScripts(path.join(root, 'lara'), 'composer'), ['dev']);
  assert.deepEqual(runCmd('composer', 'dev'), ['composer', 'run-script', 'dev']);

  // install state
  assert.equal(be.install, 'missing');
  write('shop/backend/node_modules/express/package.json', '{}');
  assert.equal(installState(path.join(root, 'shop/backend')), 'stale', '@nestjs/core still missing');
  write('shop/backend/node_modules/@nestjs/core/package.json', '{}');
  assert.equal(installState(path.join(root, 'shop/backend')), 'ok');
  assert.deepEqual(find(projects, 'mono').apps.map((a) => a.name), ['mono']);

  const edited = projects.map((p) => p.name === 'shop' ? { ...p, name: 'Magazin', hidden: true, apps: p.apps.map((a) => ({ ...a, autostart: a.scripts.includes('build') ? 'build' : a.autostart })) } : p);
  const merged = merge(edited, scanAll({ roots: [root] }));
  const m = merged.find((p) => p.id === shop.id);
  assert.equal(m?.name, 'Magazin');
  assert.equal(m?.hidden, true);
  assert.equal(m?.apps.find((a) => a.name === 'frontend')?.autostart, 'build');

  // excluded folders are skipped; a project without node_modules is still scanned
  write('bare/package.json', JSON.stringify({ dependencies: { left: '1' } }));
  const bare = find(scanAll({ roots: [root], excluded: [path.join(root, 'SHOP') + path.sep] }), 'bare');
  assert.equal(bare.apps[0].install, 'missing');
  write('nodeps/package.json', JSON.stringify({ scripts: { start: 'node .' } }));
  assert.equal(installState(path.join(root, 'nodeps')), 'ok', 'no dependencies: nothing to install');
  assert.ok(!scanAll({ roots: [root], excluded: [path.join(root, 'shop')] }).some((p) => p.name === 'shop'));
  assert.deepEqual(merge([{ ...bare, skippedReqs: ['db'] }], [bare])[0].skippedReqs, ['db']);

  fs.rmSync(root, { recursive: true, force: true });
  console.log('scan.ts: all checks passed');
}
