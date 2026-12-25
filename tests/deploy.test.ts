import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createDeploys } from '../deploy.ts';
import type { Deployment, Project } from '../types.ts';

const g = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' }).trim();

// npm install would otherwise ask the registry for an audit: slow, and it needs a network.
Object.assign(process.env, { npm_config_audit: 'false', npm_config_fund: 'false', npm_config_update_notifier: 'false' });

const roots: string[] = [];
// Best effort: Windows keeps the open SQLite file locked until the process ends.
after(() => { for (const r of roots) try { fs.rmSync(r, { recursive: true, force: true, maxRetries: 3 }); } catch {} });

function setup(build?: string, restart: Parameters<typeof createDeploys>[0]['restart'] = async () => 'Restarted.', rescan: (p: Project) => Project | undefined = (p) => p, timeout?: number) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devdeck-deploy-'));
  roots.push(root);
  const origin = path.join(root, 'origin.git'), live = path.join(root, 'live'), dev = path.join(root, 'dev');
  g(root, 'init', '--bare', '-b', 'main', origin);
  g(root, 'clone', origin, dev);
  fs.writeFileSync(path.join(dev, 'a.txt'), '1');
  fs.writeFileSync(path.join(dev, 'package.json'), JSON.stringify({ name: 'x', version: '1.0.0', scripts: { build: "node -e \"require('fs').writeFileSync('built.txt', 'yes')\"" } }));
  g(dev, 'add', '-A'); g(dev, 'commit', '-m', 'one'); g(dev, 'push', 'origin', 'HEAD:main');
  g(root, 'clone', origin, live);
  const project = { id: live, name: 'live', path: live, branch: 'main', apps: [{ id: 'a', name: 'app', path: live, pm: 'npm', scripts: ['build'] }], db: null } as unknown as Project;
  let scanned: Project | undefined = project;
  const ended: Deployment[] = [];
  const secrets: Record<string, string> = {};
  const deploys = createDeploys({
    file: path.join(root, 'd.db'), project: (id) => (id === live ? scanned : undefined), rescan: () => { scanned = rescan(project); },
    buildScript: () => build, backup: async () => 'x.sql', restart, timeout, notify: (d) => ended.push(d), changed: () => {},
    secrets: () => secrets, saveSecrets: () => {},
  });
  const done = async (id: number) => { for (let i = 0; i < 600 && deploys.get(id)!.status === 'running'; i++) await new Promise((r) => setTimeout(r, 50)); return deploys.get(id)!; };
  const deploy = async () => done((await deploys.start(live, 'manual')).id);
  /** Commit files in the other clone and push them, as a colleague would. */
  const push = (files: Record<string, string>) => {
    for (const [name, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dev, name)), { recursive: true });
      fs.writeFileSync(path.join(dev, name), text);
    }
    g(dev, 'add', '-A'); g(dev, 'commit', '-m', Object.keys(files).join(' ')); g(dev, 'push', 'origin', 'HEAD:main');
  };
  return { root, live, dev, deploys, ended, done, deploy, push };
}

test('deploy pulls new commits, rollback returns to the previous one, a dirty tree blocks it', async () => {
  const { live, dev, deploys, ended, done } = setup();
  const first = g(live, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(dev, 'a.txt'), '2');
  g(dev, 'commit', '-am', 'two'); g(dev, 'push', 'origin', 'HEAD:main');

  const d = await done((await deploys.start(live, 'manual')).id);
  assert.equal(d.status, 'ok');
  assert.equal(d.from, first);
  assert.notEqual(d.to, first);
  assert.equal(fs.readFileSync(path.join(live, 'a.txt'), 'utf8'), '2');
  assert.match(d.log, /Restarted\./);
  assert.equal(ended.at(-1)?.status, 'ok');

  fs.writeFileSync(path.join(live, 'a.txt'), 'local edit');
  const blocked = await done((await deploys.rollback(d.id)).id);
  assert.equal(blocked.status, 'failed');
  assert.match(blocked.log, /uncommitted/);
  assert.equal(fs.readFileSync(path.join(live, 'a.txt'), 'utf8'), 'local edit', 'nothing uncommitted is thrown away');

  g(live, 'checkout', '--', 'a.txt');
  const back = await done((await deploys.rollback(d.id)).id);
  assert.equal(back.status, 'ok');
  assert.equal(g(live, 'rev-parse', 'HEAD'), first);
  assert.equal(deploys.list(live).length, 3);
});

test('a second deploy while one runs is refused, an unknown project is too', async () => {
  const { live, deploys, done } = setup();
  const a = await deploys.start(live, 'manual');
  await assert.rejects(deploys.start(live, 'manual'), /already running/);
  await done(a.id);
  await assert.rejects(deploys.start('nope', 'manual'), /Not a git repository/);
});

test('webhook signature: only the right secret and body pass', () => {
  const { live, deploys } = setup();
  const secret = deploys.secret(live);
  const body = Buffer.from('{"ref":"refs/heads/main"}');
  const sig = `sha256=${crypto.createHmac('sha256', secret).update(body).digest('hex')}`;
  assert.equal(deploys.verify(live, body, sig), true);
  assert.equal(deploys.verify(live, Buffer.from('{}'), sig), false);
  assert.equal(deploys.verify(live, body, 'sha256=00'), false);
  assert.equal(deploys.verify(live, body, undefined), false);
  assert.equal(deploys.verify('other', body, sig), false, 'a project without a secret never verifies');
});

test('the build script runs after the code changed, not when nothing did; a failing build fails the deploy', async () => {
  const { live, dev, deploys, done } = setup('build');
  const noop = await done((await deploys.start(live, 'manual')).id);
  assert.match(noop.log, /Already up to date/);
  assert.equal(fs.existsSync(path.join(live, 'built.txt')), false);
  fs.writeFileSync(path.join(dev, 'a.txt'), '2'); g(dev, 'commit', '-am', 'two'); g(dev, 'push', 'origin', 'HEAD:main');
  const ok = await done((await deploys.start(live, 'manual')).id);
  assert.equal(ok.status, 'ok', ok.log);
  assert.equal(fs.readFileSync(path.join(live, 'built.txt'), 'utf8'), 'yes');
  assert.match(ok.log, /Build app: npm run build/);

  fs.writeFileSync(path.join(dev, 'package.json'), JSON.stringify({ name: 'x', version: '1.0.0', scripts: { build: 'node -e "process.exit(3)"' } }));
  g(dev, 'commit', '-am', 'broken build'); g(dev, 'push', 'origin', 'HEAD:main');
  const bad = await done((await deploys.start(live, 'manual')).id);
  assert.equal(bad.status, 'failed');
  assert.match(bad.log, /npm run build failed/);
});

test('after a failed build the next deploy retries it, until one succeeds', async () => {
  const { live, dev, deploys, done } = setup('build');
  const deploy = async () => done((await deploys.start(live, 'manual')).id);
  const good = g(live, 'rev-parse', 'HEAD');
  // The build passes only once ok.flag exists, so it can be fixed without a new commit.
  fs.writeFileSync(path.join(dev, 'package.json'), JSON.stringify({ name: 'x', version: '1.0.0', scripts: { build: "node -e \"process.exit(require('fs').existsSync('ok.flag') ? 0 : 3)\"" } }));
  g(dev, 'commit', '-am', 'needs flag'); g(dev, 'push', 'origin', 'HEAD:main');
  for (let i = 0; i < 2; i++) {
    const bad = await deploy();
    assert.equal(bad.status, 'failed', bad.log);
    assert.match(bad.log, /npm run build failed/);
  }
  // Rolling back to the last good commit must still install and build, although it equals the retry baseline.
  const [, first] = deploys.list(live);
  assert.equal(first.from, good);
  const back = await done((await deploys.rollback(first.id)).id);
  assert.match(back.log, /Build app: npm run build/);
  assert.match(back.log, /Dependencies changed in app/);
  assert.equal(back.status, 'ok', back.log);

  assert.equal((await deploy()).status, 'failed');
  fs.writeFileSync(path.join(live, 'ok.flag'), '');
  const fixed = await deploy();
  assert.equal(fixed.status, 'ok', fixed.log);
  assert.match(fixed.log, /Build app: npm run build/);
  assert.match((await deploy()).log, /Already up to date/);
});

test('a failed pull does not force a rebuild on the next deploy', async () => {
  const { root, live, deploys, done } = setup('build');
  const deploy = async () => done((await deploys.start(live, 'manual')).id);
  fs.renameSync(path.join(root, 'origin.git'), path.join(root, 'away.git'));
  assert.equal((await deploy()).status, 'failed');
  fs.renameSync(path.join(root, 'away.git'), path.join(root, 'origin.git'));
  const next = await deploy();
  assert.equal(next.status, 'ok', next.log);
  assert.match(next.log, /Already up to date/);
  assert.doesNotMatch(next.log, /Build app/);
});

test('webhooks during a running deploy collapse into exactly one follow-up deploy', async () => {
  let release = () => {};
  const gate = new Promise<void>((r) => { release = r; });
  const { live, deploys, done } = setup(undefined, async () => { await gate; return 'Restarted.'; });
  const running = await deploys.start(live, 'manual');
  assert.equal((await deploys.start(live, 'webhook')).id, running.id);
  assert.equal((await deploys.start(live, 'webhook')).id, running.id);
  await assert.rejects(deploys.start(live, 'manual'), /already running/);
  release();
  await done(running.id);
  for (let i = 0; i < 100 && deploys.list(live).length < 2; i++) await new Promise((r) => setTimeout(r, 50));
  const [next] = deploys.list(live);
  assert.equal(next.trigger, 'webhook');
  assert.equal((await done(next.id)).status, 'ok');
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(deploys.list(live).length, 2);
});

test('a rollback never destroys unpushed commits and stays on the branch it deployed', async () => {
  const { live, deploys, done, deploy, push } = setup();
  push({ 'a.txt': '2' });
  const d = await deploy();
  const rollback = async () => done((await deploys.rollback(d.id)).id);

  g(live, 'commit', '--allow-empty', '-m', 'only here');
  const local = g(live, 'rev-parse', 'HEAD');
  const unpushed = await rollback();
  assert.equal(unpushed.status, 'failed');
  assert.match(unpushed.log, /unpushed/);
  assert.equal(g(live, 'rev-parse', 'HEAD'), local);
  g(live, 'reset', '--hard', 'origin/main');

  g(live, 'checkout', '-b', 'other', '--track', 'origin/main');
  assert.match((await rollback()).log, /ran on branch "main"/);
  g(live, 'checkout', 'main');

  g(live, 'branch', '--unset-upstream');
  assert.match((await rollback()).log, /no upstream/);
  g(live, 'branch', '--set-upstream-to', 'origin/main');

  assert.equal((await rollback()).status, 'ok');
  assert.equal((await rollback()).status, 'ok', 'a second rollback');
  assert.equal((await deploy()).status, 'ok', 'a deploy after a rollback');
  assert.equal(g(live, 'rev-parse', 'HEAD'), d.to);
});

test('an old database gets the branch column; running rows are failed only by recover()', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devdeck-deploy-'));
  roots.push(root);
  const file = path.join(root, 'd.db');
  const old = new DatabaseSync(file);
  t.after(() => old.close());
  old.exec(`CREATE TABLE deployments (id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT NOT NULL, trigger TEXT NOT NULL,
    from_commit TEXT, to_commit TEXT, status TEXT NOT NULL, log TEXT NOT NULL DEFAULT '', started INTEGER NOT NULL, ended INTEGER);
    INSERT INTO deployments (project, trigger, status, started) VALUES ('p', 'manual', 'running', 1)`);
  const deploys = createDeploys({ file } as Parameters<typeof createDeploys>[0]);
  assert.equal(deploys.get(1)!.status, 'running', 'opening the database must not fail a live deploy');
  assert.equal(old.prepare('SELECT branch FROM deployments').get()!.branch, null);
  deploys.recover();
  assert.equal(deploys.get(1)!.status, 'failed');
});

test('apps added by the pull are installed and built; a project gone after it fails the deploy', async () => {
  const added = (p: Project) => ({ ...p, apps: [...p.apps, { id: 'b', name: 'api', path: path.join(p.path, 'api'), pm: 'npm', scripts: ['build'] }] }) as Project;
  const one = setup('build', undefined, added);
  one.push({ 'api/package.json': JSON.stringify({ name: 'api', version: '1.0.0', scripts: { build: 'node -e 0' } }) });
  const d = await one.deploy();
  assert.equal(d.status, 'ok', d.log);
  assert.match(d.log, /Dependencies changed in api/);
  assert.match(d.log, /Build api: npm run build/);

  const gone = setup(undefined, undefined, () => undefined);
  const lost = await gone.deploy();
  assert.equal(lost.status, 'failed');
  assert.match(lost.log, /no longer finds this project/);
});

test('composer files install only composer apps, JS files only JS apps', async () => {
  const php = (p: Project) => ({ ...p, apps: [...p.apps,
    { id: 'p', name: 'php', path: p.path, pm: 'composer', scripts: [] }, { id: 'q', name: 'bare', path: path.join(p.path, 'bare'), pm: 'composer', scripts: [] }] }) as Project;
  const { deploy, push } = setup(undefined, undefined, php);
  push({ 'package.json': JSON.stringify({ name: 'x', version: '1.0.1' }), 'bare/package.json': '{}' });
  const js = await deploy();
  assert.match(js.log, /Dependencies changed in app/);
  assert.doesNotMatch(js.log, /composer install/);
  // composer may be missing on this PC: only which installs were attempted matters.
  push({ 'composer.json': '{}', 'bare/composer.lock': '{}' });
  const composer = await deploy();
  assert.match(composer.log, /Dependencies changed in php: composer install/);
  assert.doesNotMatch(composer.log, /Dependencies changed in (app|bare)/);
});

test('the install leaves no lockfile dirty, even when it fails, and keeps the user\'s own', async () => {
  const { live, deploy, push } = setup();
  const pkg = (version: string, extra = {}) => JSON.stringify({ name: 'x', version, ...extra });
  const clean = () => g(live, 'status', '--porcelain');
  push({ 'package.json': pkg('1.0.1') });
  assert.equal((await deploy()).status, 'ok');
  assert.equal(clean(), '', 'a lockfile the install created is removed');

  const stale = JSON.stringify({ name: 'x', version: '0.0.1', lockfileVersion: 3, requires: true, packages: { '': { name: 'x', version: '0.0.1' } } });
  push({ 'package-lock.json': stale, 'package.json': pkg('1.0.2') });
  assert.equal((await deploy()).status, 'ok');
  assert.equal(clean(), '', 'a tracked lockfile the install rewrote is restored');

  push({ 'package.json': pkg('1.0.3', { scripts: { postinstall: 'node -e "require(\'fs\').writeFileSync(\'yarn.lock\', \'x\');process.exit(1)"' } }) });
  assert.equal((await deploy()).status, 'failed');
  assert.equal(clean(), '', 'also after a failed install');

  fs.writeFileSync(path.join(live, 'yarn.lock'), 'mine');
  push({ 'package.json': pkg('1.0.4') });
  assert.equal((await deploy()).status, 'ok');
  assert.equal(fs.readFileSync(path.join(live, 'yarn.lock'), 'utf8'), 'mine');
});

test('code pulled outside Deploy is still installed by the next deploy', async () => {
  const { root, live, deploy, push } = setup('build');
  push({ 'a.txt': '2' });
  assert.equal((await deploy()).status, 'ok');
  push({ 'package.json': JSON.stringify({ name: 'x', version: '2.0.0', scripts: { build: 'node -e 0' } }) });
  g(live, 'pull', '--ff-only');
  const d = await deploy();
  assert.match(d.log, /Dependencies changed in app/);
  assert.match(d.log, /Build app/);
  assert.match((await deploy()).log, /Already up to date/);

  // The same when a deploy failed in between: its starting commit is already past the hand pull.
  push({ 'package.json': JSON.stringify({ name: 'x', version: '3.0.0', scripts: { build: 'node -e 0' } }) });
  g(live, 'pull', '--ff-only');
  fs.renameSync(path.join(root, 'origin.git'), path.join(root, 'away.git'));
  assert.equal((await deploy()).status, 'failed');
  fs.renameSync(path.join(root, 'away.git'), path.join(root, 'origin.git'));
  const after = await deploy();
  assert.match(after.log, /Dependencies changed in app/);
  assert.match(after.log, /Build app/);
});

const until = async (what: () => unknown) => { for (let i = 0; i < 300 && !what(); i++) await new Promise((r) => setTimeout(r, 50)); assert.ok(what(), 'timed out waiting'); };
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
/** A postinstall that leaves a lockfile and a grandchild that ignores SIGTERM, then never ends, unless ../quick exists. */
const HANG = `const fs = require('fs'), cp = require('child_process');
if (!fs.existsSync('../quick')) {
  fs.writeFileSync('yarn.lock', 'x');
  const c = cp.spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); require('fs').writeFileSync('../pid', String(process.pid)); setInterval(() => {}, 1000)"], { stdio: 'inherit' });
  setInterval(() => {}, 1000);
}`;
const hanging = { 'hang.js': HANG, 'package.json': JSON.stringify({ name: 'x', version: '1.0.1', scripts: { postinstall: 'node hang.js' } }) };

test('cancel kills the whole install tree, leaves the tree clean, runs a queued push, and the next deploy installs', async () => {
  const { root, live, deploys, ended, done, deploy, push } = setup();
  push(hanging);
  const running = await deploys.start(live, 'manual');
  const pidFile = path.join(root, 'pid');
  await until(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8'));
  const grandchild = Number(fs.readFileSync(pidFile, 'utf8'));
  await deploys.start(live, 'webhook'); // queued
  fs.writeFileSync(path.join(root, 'quick'), ''); // only the queued deploy sees it
  assert.equal(deploys.cancel(running.id, 'ann').stopping, true);
  deploys.cancel(running.id, 'bob'); // harmless
  const d = await done(running.id);
  assert.equal(d.status, 'failed', d.log);
  assert.match(d.log, /Stopping: cancel requested by ann/);
  assert.match(d.log, /Cancelled by ann\./);
  assert.doesNotMatch(d.log, /bob|Restarted/);
  assert.equal(d.stopping, undefined);
  assert.equal(alive(grandchild), false, 'the grandchild is gone');
  assert.equal(ended[0].status, 'failed');
  assert.throws(() => deploys.cancel(d.id, 'ann'), /not running/);
  assert.throws(() => deploys.cancel(999, 'ann'), /Unknown deploy/);
  await until(() => deploys.list(live)[0].trigger === 'webhook');
  const next = await done(deploys.list(live)[0].id);
  assert.equal(next.status, 'ok', next.log);
  assert.match(next.log, /Dependencies changed in app/, 'what was skipped is installed');
  assert.equal(g(live, 'status', '--porcelain'), '');
  assert.equal(deploys.get(d.id)!.log, d.log, 'the finished row never changed');
  assert.equal((await deploy()).status, 'ok');
});

test('the time limit of an install kills the whole tree too', async () => {
  const { root, live, deploy, push } = setup(undefined, undefined, undefined, 3000);
  push(hanging);
  const d = await deploy();
  assert.equal(d.status, 'failed');
  assert.match(d.log, /npm install took longer than 3 s/);
  assert.equal(alive(Number(fs.readFileSync(path.join(root, 'pid'), 'utf8'))), false);
  assert.equal(g(live, 'status', '--porcelain'), '');
});

test('cancel during the health check ends the wait and fails the deploy', async () => {
  const { live, deploys, done } = setup(undefined, (_id, log, signal) => new Promise((_resolve, reject) => {
    log('Health check: waiting');
    signal.addEventListener('abort', () => reject(signal.reason));
  }));
  const { id } = await deploys.start(live, 'manual');
  await until(() => /Health check/.test(deploys.get(id)!.log));
  deploys.cancel(id, 'ann');
  const d = await done(id);
  assert.equal(d.status, 'failed');
  assert.match(d.log, /Cancelled by ann\./);
});

test('a script that crashes after the restart fails the deploy, and the next one builds again', async (t) => {
  process.env.DEVDECK_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'devdeck-deploy-'));
  roots.push(process.env.DEVDECK_DATA_DIR);
  const { config } = await import('../core.ts');
  const { restartProject, handle, terms } = await import('../processes.ts');
  const timings = { settle: 1500, port: 2500, poll: 100, install: 20_000 };
  const { live, deploys, deploy, push, ended } = setup('build', (_id, log, signal) => restartProject('p', log, signal, timings));
  config.services = [];
  config.projects = [{ id: 'p', name: 'P', path: live, db: null, apps: [{ id: 'a', name: 'app', path: live, pm: 'npm', autostart: 'dev', install: 'ok' }] }] as unknown as Project[];
  t.after(() => handle({ t: 'stopAll', projectId: 'p' }));
  push({ 'package.json': JSON.stringify({ name: 'x', version: '1.0.0', scripts: { build: 'node -e 0', dev: 'node -e "console.log(\'BOOM\'); process.exit(2)"' } }) });
  const d = await deploy();
  assert.equal(d.status, 'failed', d.log);
  assert.match(d.log, /"app : dev" exited with code 2[\s\S]*BOOM/);
  assert.equal(ended.at(-1)!.status, 'failed');
  assert.equal(deploys.list(live).length, 1, 'no automatic rollback');
  assert.equal(g(live, 'rev-parse', 'HEAD'), d.to);
  for (const id of terms.keys()) await handle({ t: 'close', id });
  const again = await deploy();
  assert.match(again.log, /Build app/);
});
