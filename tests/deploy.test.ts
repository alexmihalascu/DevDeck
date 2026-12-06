import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDeploys } from '../deploy.ts';
import type { Deployment, Project } from '../types.ts';

const g = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' }).trim();

function setup(build?: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'devdeck-deploy-'));
  const origin = path.join(root, 'origin.git'), live = path.join(root, 'live'), dev = path.join(root, 'dev');
  g(root, 'init', '--bare', '-b', 'main', origin);
  g(root, 'clone', origin, dev);
  fs.writeFileSync(path.join(dev, 'a.txt'), '1');
  fs.writeFileSync(path.join(dev, 'package.json'), JSON.stringify({ name: 'x', version: '1.0.0', scripts: { build: "node -e \"require('fs').writeFileSync('built.txt', 'yes')\"" } }));
  g(dev, 'add', '-A'); g(dev, 'commit', '-m', 'one'); g(dev, 'push', 'origin', 'HEAD:main');
  g(root, 'clone', origin, live);
  const project = { id: live, name: 'live', path: live, branch: 'main', apps: [{ id: 'a', name: 'app', path: live, pm: 'npm', scripts: ['build'] }], db: null } as unknown as Project;
  const ended: Deployment[] = [];
  const secrets: Record<string, string> = {};
  const deploys = createDeploys({
    file: path.join(root, 'd.db'), project: (id) => (id === live ? project : undefined),
    buildScript: () => build, backup: async () => 'x.sql', restart: async () => 'Restarted.', notify: (d) => ended.push(d), changed: () => {},
    secrets: () => secrets, saveSecrets: () => {},
  });
  const done = async (id: number) => { for (let i = 0; i < 100 && deploys.get(id)!.status === 'running'; i++) await new Promise((r) => setTimeout(r, 50)); return deploys.get(id)!; };
  return { root, live, dev, deploys, ended, done };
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
