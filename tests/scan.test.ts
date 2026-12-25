import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { scanAll, merge, installState, dbName, exeName, isForeign } from '../scan.ts';

test('workspace and manual imports do not duplicate a project', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-scan-test-'));
  t.after(() => { assert.equal(path.dirname(root), os.tmpdir()); fs.rmSync(root, { recursive: true, force: true }); });
  const project = path.join(root, 'app');
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, 'package.json'), JSON.stringify({ scripts: { dev: 'node .' } }));
  const found = scanAll({ roots: [root, root], manual: [project, `${project}${path.sep}`] });
  assert.equal(found.length, 1);
  assert.equal(found[0].id, project);
  if (process.platform === 'win32') assert.equal(scanAll({ manual: [project, project.toUpperCase()] }).length, 1);
  const edited = { ...found[0], name: 'Custom', hidden: true, bootStart: true, apps: found[0].apps.map((a) => ({ ...a, autostart: null })) };
  const refreshed = merge([edited], scanAll({ roots: [root] }))[0];
  assert.equal(refreshed.name, 'Custom');
  assert.equal(refreshed.hidden, true);
  assert.equal(refreshed.bootStart, true);
  assert.equal(refreshed.apps[0].autostart, null);
});

test('excluded folders stay out of scans, missing node_modules is still a project, skippedReqs survive merge', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-scan-test-'));
  t.after(() => { assert.equal(path.dirname(root), os.tmpdir()); fs.rmSync(root, { recursive: true, force: true }); });
  for (const n of ['a', 'b']) {
    fs.mkdirSync(path.join(root, n));
    fs.writeFileSync(path.join(root, n, 'package.json'), JSON.stringify({ scripts: { dev: 'x' }, dependencies: { left: '1' } }));
  }
  const all = scanAll({ roots: [root] });
  assert.deepEqual(all.map((p) => p.name).sort(), ['a', 'b']);
  assert.equal(all[0].apps[0].install, 'missing');
  const rest = scanAll({ roots: [root], manual: [path.join(root, 'a')], excluded: [path.join(root, 'a')] });
  assert.deepEqual(rest.map((p) => p.name), ['b']);
  assert.deepEqual(merge([{ ...all[0], skippedReqs: ['db'] }], all)[0].skippedReqs, ['db']);
});

test('unreachable manual folder keeps its settings; BOM in package.json is tolerated', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-scan-test-'));
  t.after(() => { assert.equal(path.dirname(root), os.tmpdir()); fs.rmSync(root, { recursive: true, force: true }); });
  fs.writeFileSync(path.join(root, 'package.json'), '﻿' + JSON.stringify({ scripts: { dev: 'x' } }));
  const [p] = scanAll({ manual: [root] });
  assert.deepEqual(p.apps[0].scripts, ['dev']);
  const gone = path.join(root, 'unplugged');
  const old = { ...p, id: gone, path: gone, name: 'Mine', bootStart: true };
  const merged = merge([old], [], [gone]);
  assert.equal(merged[0].name, 'Mine');
  assert.equal(merged[0].missing, true);
  assert.deepEqual(merge([old], [], []), []);
});

test('workspace dependencies hoisted to the repo root count as installed', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-scan-test-'));
  t.after(() => { assert.equal(path.dirname(root), os.tmpdir()); fs.rmSync(root, { recursive: true, force: true }); });
  const app = path.join(root, 'packages', 'web');
  fs.mkdirSync(app, { recursive: true });
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ private: true, workspaces: ['packages/*'] }));
  fs.writeFileSync(path.join(app, 'package.json'), JSON.stringify({ scripts: { dev: 'x' }, dependencies: { left: '1' } }));
  fs.mkdirSync(path.join(root, 'node_modules', 'left'), { recursive: true });
  fs.writeFileSync(path.join(root, 'node_modules', 'left', 'package.json'), '{}');
  assert.equal(installState(app), 'ok');
});

test('a rescan keeps the settings of projects and apps that are briefly unreadable', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-scan-test-'));
  t.after(() => { assert.equal(path.dirname(root), os.tmpdir()); fs.rmSync(root, { recursive: true, force: true }); });
  const dir = path.join(root, 'shop');
  const pkg = JSON.stringify({ scripts: { dev: 'x' } });
  for (const d of [dir, path.join(dir, 'api')]) { fs.mkdirSync(d); fs.writeFileSync(path.join(d, 'package.json'), pkg); }
  const rescan = (old: ReturnType<typeof scanAll>, excluded: string[] = [], roots = [root]) => merge(old, scanAll({ roots, excluded }), [], roots, excluded);
  const old = scanAll({ roots: [root] }).map((p) => ({ ...p, name: 'Mine', apps: p.apps.map((a) => ({ ...a, autostart: null })) }));

  fs.writeFileSync(path.join(dir, 'api', 'package.json'), '{ half');
  let [p] = rescan(old);
  assert.deepEqual([p.missing, p.apps.map((a) => a.name), p.apps[1].autostart], [undefined, ['shop', 'api'], null]);

  fs.writeFileSync(path.join(dir, 'package.json'), '<<<<<<< HEAD');
  [p] = rescan(old);
  assert.deepEqual([p.name, p.missing, p.apps.length], ['Mine', true, 2]);
  assert.deepEqual(rescan(old, [dir]), [], 'excluded');
  assert.deepEqual(rescan(old, [], []), [], 'root removed');

  fs.renameSync(dir, path.join(root, '.away'));
  [p] = rescan(old);
  assert.deepEqual([p.name, p.missing], ['Mine', true]);
  fs.renameSync(path.join(root, '.away'), dir);
  for (const d of [dir, path.join(dir, 'api')]) fs.writeFileSync(path.join(d, 'package.json'), pkg);
  [p] = rescan([p]);
  assert.deepEqual([p.name, p.missing], ['Mine', undefined]);
  fs.rmSync(path.join(dir, 'api'), { recursive: true });
  assert.equal(rescan([p])[0].apps.length, 1, 'a deleted app goes');
});

test('database name: empty values stay empty, other database engines are not MySQL', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-scan-test-'));
  t.after(() => { assert.equal(path.dirname(root), os.tmpdir()); fs.rmSync(root, { recursive: true, force: true }); });
  const env = path.join(root, '.env');
  const read = (text: string) => { fs.writeFileSync(env, text); return dbName([env]); };
  assert.equal(read('DB_DATABASE=\nDB_USERNAME=root\n'), null);
  assert.equal(read('DB_DATABASE =  app\r\n'), 'app');
  assert.equal(read('DB_CONNECTION=sqlite\nDB_DATABASE=app\n'), null);
  assert.equal(read('DB_CONNECTION=mariadb\nDB_DATABASE=app\n'), 'app');
  assert.equal(read('export DB_DATABASE=app\n'), 'app');
  assert.equal(read('export DB_CONNECTION=pgsql\nexport DB_DATABASE=app\n'), null);
});

test('wrapper scripts and names cut to 15 characters are not foreign', () => {
  for (const cmd of ['/srv/run.sh', "'/srv/my app/serve.py' --x", '/srv/main.js']) assert.equal(exeName(cmd), null, cmd);
  assert.equal(isForeign('/usr/bin/elasticsearch-server', 'elasticsearch-s'), false);
  assert.equal(isForeign('/usr/bin/elasticsearch-server', 'elasticsearch'), true);
});

test('the packageManager field picks the package manager, before lockfiles and for nested apps', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-scan-test-'));
  t.after(() => { assert.equal(path.dirname(root), os.tmpdir()); fs.rmSync(root, { recursive: true, force: true }); });
  const pms = (packageManager: unknown, lock?: string) => {
    const dir = fs.mkdtempSync(path.join(root, 'p-'));
    fs.mkdirSync(path.join(dir, 'api'));
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ packageManager }));
    fs.writeFileSync(path.join(dir, 'api', 'package.json'), '{}');
    if (lock) fs.writeFileSync(path.join(dir, lock), '');
    return scanAll({ manual: [dir] })[0].apps.map((a) => a.pm);
  };
  assert.deepEqual(pms('pnpm@9.1.0'), ['pnpm', 'pnpm']);
  assert.deepEqual(pms('yarn@4.5.0+sha224.abc', 'package-lock.json'), ['yarn', 'yarn']);
  assert.deepEqual(pms(undefined, 'yarn.lock'), ['yarn', 'yarn']);
  for (const bad of ['evil; rm@1', 'composer@2', 42, null]) assert.deepEqual(pms(bad), ['npm', 'npm'], String(bad));
});
