import assert from 'node:assert/strict';
import { before, after, test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { WebSocket } from 'ws';
import { startTestServer } from './helpers/server.ts';
import { totp } from '../auth.ts';

let server: Awaited<ReturnType<typeof startTestServer>>;
let cookie = '';
const password = 'integration-password';
before(async () => { server = await startTestServer(); });
after(async () => { await server?.stop(); });

function request(route: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}) {
  return fetch(`${server.url}${route}`, {
    method, headers: { origin: server.url, cookie, 'content-type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(5000),
  });
}
async function login() {
  const result = await request('/api/login', 'POST', { user: 'reviewer', password });
  assert.equal(result.status, 200);
  cookie = result.headers.get('set-cookie')!.split(';')[0];
}
function openSocket(cookieHeader = cookie, extraHeaders: Record<string, string> = {}) {
  return new Promise<WebSocket>((resolve, reject) => {
    const ws = new WebSocket(server.url.replace('http:', 'ws:'), { origin: server.url, headers: { cookie: cookieHeader, ...extraHeaders } });
    ws.once('error', reject);
    ws.once('message', (raw) => { assert.equal(JSON.parse(String(raw)).t, 'init'); resolve(ws); });
  });
}
function closed(ws: WebSocket) {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Revoked socket remained connected')), 2000);
    ws.once('close', () => { clearTimeout(timer); resolve(); });
  });
}

test('HTTP gate blocks unauthenticated API calls and cross-origin writes', async () => {
  assert.equal((await request('/api/config')).status, 401);
  assert.equal((await request('/api/setup', 'POST', {}, { origin: 'http://untrusted.invalid' })).status, 403);
  const status = await new Promise<number>((resolve, reject) => {
    http.get(`${server.url}/api/setup-state`, { headers: { host: `untrusted.invalid:${server.port}` } }, (response) => {
      response.resume(); response.on('end', () => resolve(response.statusCode!));
    }).on('error', reject);
  });
  assert.equal(status, 403);
});

test('only one first account can be created, including overlapping setup requests', async () => {
  const delayedBody = JSON.stringify({ user: 'unexpected', password });
  let delayed: http.ClientRequest;
  const pending = new Promise<number>((resolve, reject) => {
    delayed = http.request(`${server.url}/api/setup`, {
      method: 'POST', headers: { origin: server.url, 'content-type': 'application/json', 'content-length': Buffer.byteLength(delayedBody) },
    }, (response) => { response.resume(); response.on('end', () => resolve(response.statusCode!)); });
    delayed.on('error', reject);
    delayed.flushHeaders();
  });
  // The slow first request reaches the handler before the complete second request.
  await new Promise((resolve) => setTimeout(resolve, 100));
  const response = await request('/api/setup', 'POST', { user: 'reviewer', password });
  assert.equal(response.status, 200);
  cookie = response.headers.get('set-cookie')!.split(';')[0];
  delayed!.end(delayedBody);
  assert.equal(await pending, 403);
  const accounts = await (await request('/api/users')).json();
  assert.deepEqual(accounts.users.map((user: { username: string }) => user.username), ['reviewer']);
});

test('config API never exposes MySQL credentials', async () => {
  assert.equal((await request('/api/db/credentials', 'POST', { user: 'tester', password: 'fixture-secret' })).status, 200);
  const result = await request('/api/config');
  const text = await result.text();
  assert.ok(!text.includes('fixture-secret'));
  assert.deepEqual(JSON.parse(text).mysql, { user: 'tester', hasPassword: true });
  // On disk the password is sealed, not readable in config.json.
  const onDisk = fs.readFileSync(path.join(server.dir, 'config.json'), 'utf8');
  assert.ok(!onDisk.includes('fixture-secret'));
  assert.match(JSON.parse(onDisk).mysql.password, /^enc:1:/);
});

test('malformed and non-object JSON return a client error', async () => {
  for (const body of ['{bad', 'null', '[]', '1']) {
    const response = await fetch(`${server.url}/api/services`, {
      method: 'POST', headers: { origin: server.url, cookie, 'content-type': 'application/json' }, body,
    });
    assert.equal(response.status, 400, body);
  }
});

test('oversized requests return 413 without killing the server', async () => {
  const response = await request('/api/services', 'POST', { name: 'x'.repeat(1_100_000) });
  assert.equal(response.status, 413);
  assert.equal((await request('/api/me')).status, 200);
});

test('import and rescan preserve configuration and avoid duplicate projects', async () => {
  const root = path.join(server.dir, 'workspace');
  const project = path.join(root, 'sample');
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, 'package.json'), JSON.stringify({ scripts: { dev: 'node -e 0' } }));
  assert.equal((await request('/api/folders', 'POST', { path: root, kind: 'root' })).status, 200);
  assert.equal((await request('/api/folders', 'POST', { path: project, kind: 'project' })).status, 200);
  let config = await (await request('/api/config')).json();
  assert.equal(config.projects.length, 1);
  config.projects[0].name = 'Renamed project';
  config.projects[0].apps[0].autostart = null;
  config = await (await request('/api/config', 'PUT', config)).json();
  assert.equal(config.projects[0].name, 'Renamed project');
  assert.equal(config.projects[0].apps[0].autostart, null);
});

test('unknown env files are refused and backup deletion changes only isolated data', async () => {
  assert.equal((await request('/api/env/read', 'POST', { file: path.join(server.dir, 'config.json') })).status, 403);
  const backup = 'fixture-20260101-010101.sql';
  fs.mkdirSync(path.join(server.dir, 'backups'), { recursive: true });
  fs.writeFileSync(path.join(server.dir, 'backups', backup), '-- fixture');
  assert.equal((await request('/api/db/delete-backup', 'POST', { file: backup })).status, 200);
  assert.ok(!fs.existsSync(path.join(server.dir, 'backups', backup)));
});

test('browser TypeScript is served as executable JavaScript', async () => {
  const result = await request('/src/net.ts');
  assert.equal(result.status, 200);
  assert.match(result.headers.get('content-type')!, /javascript/);
  const body = await result.text();
  assert.ok(!body.includes('import type'));
  assert.ok(!body.includes('Promise<T>'));
});

test('logout immediately disconnects authenticated WebSocket sessions', async (t) => {
  await login();
  const ws = await openSocket();
  t.after(() => ws.terminate());
  const disconnected = closed(ws);
  assert.equal((await request('/api/logout', 'POST')).status, 200);
  await disconnected;
  assert.equal((await request('/api/config')).status, 401);
  await login();
});

test('password reset disconnects existing sockets and revokes HTTP sessions', async (t) => {
  await login();
  const me = await (await request('/api/me')).json();
  const ws = await openSocket();
  t.after(() => ws.terminate());
  const disconnected = closed(ws);
  assert.equal((await request('/api/users/password', 'POST', { id: me.userId, password, current: password })).status, 200);
  await disconnected;
  assert.equal((await request('/api/config')).status, 401);
  await login();
});

test('malformed cookies and unknown WebSocket commands cannot crash the server', async (t) => {
  await login();
  const ws = await openSocket(`broken=%; ${cookie}`);
  t.after(() => ws.terminate());
  ws.send(JSON.stringify({ t: '__defineGetter__' }));
  ws.send(JSON.stringify({ t: 'resize', id: 'missing', cols: Infinity, rows: -5 }));
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal((await request('/api/me')).status, 200);
});

test('removing a scanned project excludes it until restored; skipping requirements persists', async () => {
  const root = path.join(server.dir, 'ws2');
  const project = path.join(root, 'gone');
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, 'package.json'), JSON.stringify({ scripts: { dev: 'node -e 0' }, dependencies: { x: '1' } }));
  await request('/api/folders', 'POST', { path: root, kind: 'root' });
  let config = await (await request('/api/config')).json();
  const p = config.projects.find((x: { path: string }) => x.path === project);
  assert.equal(p.apps[0].install, 'missing');
  assert.equal((await request('/api/requirements/skip', 'POST', { projectId: 'nope', reqId: 'db', skip: true })).status, 404);
  const skipped = await (await request('/api/requirements/skip', 'POST', { projectId: p.id, reqId: `deps:${p.apps[0].id}`, skip: true })).json();
  assert.deepEqual(skipped.skippedReqs, [`deps:${p.apps[0].id}`]);
  config = await (await request('/api/scan', 'POST', {})).json();
  assert.deepEqual(config.projects.find((x: { id: string }) => x.id === p.id).skippedReqs, [`deps:${p.apps[0].id}`]);
  const reqs = await (await request('/api/requirements', 'POST', { projectId: p.id })).json();
  assert.equal(reqs.find((r: { id: string }) => r.id === `deps:${p.apps[0].id}`).skipped, true);

  assert.equal((await request('/api/projects/remove', 'POST', { id: path.join(root, 'other') })).status, 404);
  config = await (await request('/api/projects/remove', 'POST', { id: p.id })).json();
  assert.ok(!config.projects.some((x: { id: string }) => x.id === p.id));
  assert.deepEqual(config.excluded, [project]);
  config = await (await request('/api/scan', 'POST', {})).json();
  assert.ok(!config.projects.some((x: { id: string }) => x.id === p.id), 'rescan must not resurrect it');
  assert.ok(fs.existsSync(project), 'disk untouched');
  assert.equal((await request('/api/projects/restore', 'POST', { path: path.join(root, 'unknown') })).status, 404);
  config = await (await request('/api/projects/restore', 'POST', { path: project })).json();
  assert.deepEqual(config.excluded, []);
  assert.ok(config.projects.some((x: { id: string }) => x.id === p.id));
});

test('changing your own password needs the current one; allowRemoteShell is off until the host turns it on', async () => {
  await login();
  assert.equal((await request('/api/users/password', 'POST', { password: 'another-password' })).status, 403);
  assert.equal((await request('/api/users/password', 'POST', { password: 'another-password', current: 'wrong-password' })).status, 403);
  assert.ok(!(await (await request('/api/config')).json()).allowRemoteShell);
  assert.equal((await (await request('/api/remote-shell', 'POST', { enabled: true })).json()).allowRemoteShell, true);
  assert.equal((await request('/api/users/password', 'POST', { password: 'another-password', current: password })).status, 200);
});

test('deploy webhook needs a valid signature, no session; secrets never reach the browser config', async () => {
  const hook = (id: string, headers: Record<string, string> = {}) => fetch(`${server.url}/hooks/deploy/${encodeURIComponent(id)}`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: '{}', signal: AbortSignal.timeout(5000),
  });
  assert.equal((await hook('nope')).status, 401);
  assert.equal((await hook('nope', { 'x-hub-signature-256': 'sha256=00' })).status, 401);
  // The previous test changed the password.
  const signedIn = await request('/api/login', 'POST', { user: 'reviewer', password: 'another-password' });
  assert.equal(signedIn.status, 200);
  cookie = signedIn.headers.get('set-cookie')!.split(';')[0];
  const cfg = await (await request('/api/config')).json();
  assert.deepEqual(Object.keys(cfg.deploy).sort(), ['build', 'hooks', 'notify']);
  assert.equal(JSON.stringify(cfg).includes('secret'), false);
});

test('API tokens reach deploy routes only; every change lands in the audit log without secrets', async () => {
  assert.equal((await request('/api/tokens/create', 'POST', { name: '' })).status, 400);
  const { token } = await (await request('/api/tokens/create', 'POST', { name: 'ci' })).json();
  assert.match(token, /^ddt_[0-9a-f]{48}$/);
  // A script sends no cookie and no Origin.
  const script = (route: string, method: string, auth = `Bearer ${token}`) =>
    fetch(`${server.url}${route}`, { method, headers: { authorization: auth, 'content-type': 'application/json' }, ...(method === 'POST' ? { body: '{"projectId":"x"}' } : {}), signal: AbortSignal.timeout(5000) });
  assert.equal((await script('/api/deploy/list', 'POST')).status, 200);
  assert.equal((await script('/api/deploy/list', 'POST', 'Bearer ddt_' + '0'.repeat(48))).status, 401);
  assert.equal((await script('/api/deploy/start', 'POST')).status, 400); // unknown project: reaches the route, not blocked
  assert.equal((await script('/api/deploy/cancel', 'POST')).status, 404); // reaches the route: no such deploy
  assert.equal((await request('/api/deploy/cancel', 'POST', { id: 1 }, { cookie: '' })).status, 401);
  assert.equal((await script('/api/config', 'GET')).status, 401);        // not on the token list
  assert.equal((await script('/api/services', 'POST')).status, 403);      // no cookie, no Origin: the browser rules apply
  const listed = await (await request('/api/tokens', 'POST', {})).json();
  assert.deepEqual(listed.items.map((t: { name: string }) => t.name), ['ci']);
  assert.ok(!JSON.stringify(listed).includes(token));
  await request('/api/tokens/delete', 'POST', { id: listed.items[0].id });
  assert.equal((await script('/api/deploy/list', 'POST')).status, 401);

  assert.equal((await request('/api/login', 'POST', { user: 'reviewer', password: 'not-the-password' })).status, 401);
  const log = JSON.stringify((await (await request('/api/audit')).json()).items);
  assert.ok(log.includes('/api/tokens/create'));
  assert.ok(log.includes('/api/deploy/cancel failed'));
  assert.ok(log.includes('/api/deploy/start') && log.includes('reviewer (token)'));
  assert.ok(log.includes('/api/login failed'));
  assert.ok(!log.includes('another-password') && !log.includes('fixture-secret') && !log.includes('not-the-password'));
});

test('malformed config input returns 400 and prototype webhook ids cannot crash the server', async () => {
  assert.equal((await request('/api/config', 'PUT', { projects: [null] })).status, 400);
  const cfg = await (await request('/api/config')).json();
  const pid = cfg.projects[0]?.id;
  if (pid) assert.equal((await request('/api/config', 'PUT', { projects: [{ id: pid, apps: {} }] })).status, 400);
  const hook = await fetch(`${server.url}/hooks/deploy/__proto__`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-hub-signature-256': 'x' }, body: '{}', signal: AbortSignal.timeout(5000),
  });
  assert.equal(hook.status, 401);
});

test('forwarding headers are treated as remote; remote WebSocket service/shell actions stay blocked', async (t) => {
  assert.equal((await request('/api/remote-shell', 'POST', { enabled: false })).status, 200);
  const setup = await (await request('/api/setup-state', 'GET', undefined, { 'x-forwarded-for': '203.0.113.9' })).json();
  assert.equal(setup.local, false);
  const ws = await openSocket(cookie, { 'x-forwarded-for': '203.0.113.9' });
  t.after(() => ws.terminate());
  const errors: string[] = [];
  ws.on('message', (raw) => { const m = JSON.parse(String(raw)); if (m.t === 'error') errors.push(m.message); });
  ws.send(JSON.stringify({ t: 'stopService', serviceId: 'xampp-mysql' }));
  ws.send(JSON.stringify({ t: 'spawn', appId: 'x' }));
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.ok(errors.length >= 2 && errors.every((e) => /Remote shell access is off/.test(e)), JSON.stringify(errors));
});

test('malformed percent-encoding in a path is a client error', async () => {
  assert.equal((await request('/vendor/%E0%A4%A')).status, 400);
  assert.equal((await request('/hooks/deploy/%E0%A4%A', 'POST', {})).status, 400);
});

test('a sign-in completed with a two-factor code is written to the audit log', async () => {
  const { secret } = await (await request('/api/users/mfa/start', 'POST', {})).json();
  assert.equal((await request('/api/users/mfa/confirm', 'POST', { code: totp(secret, Date.now() - 30_000) })).status, 200);
  const { ticket } = await (await request('/api/login', 'POST', { user: 'reviewer', password: 'another-password' })).json();
  const code = totp(secret);
  const done = await request('/api/login/mfa', 'POST', { ticket, code });
  assert.equal(done.status, 200);
  cookie = done.headers.get('set-cookie')!.split(';')[0];
  const { items } = await (await request('/api/audit')).json();
  const entry = items.find((x: { action: string }) => x.action === 'POST /api/login/mfa');
  assert.equal(entry?.user, 'reviewer');
  const log = JSON.stringify(items);
  assert.ok(!log.includes(ticket) && !log.includes(cookie.split('=')[1]) && !items.some((x: { detail: string }) => x.detail.includes(code)));
});

test('a partial config update leaves the rest alone, and tabs are told only about real changes', async (t) => {
  await request('/api/remote-shell', 'POST', { enabled: false });
  const before = await (await request('/api/config')).json();
  assert.ok(before.projects.length >= 2);
  const [first, ...rest] = before.projects;
  const ws = await openSocket();
  t.after(() => ws.terminate());
  let told = 0;
  ws.on('message', (raw) => { if (JSON.parse(String(raw)).t === 'config') told++; });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 200));
  const after = await (await request('/api/config', 'PUT', { projects: [{ ...first, name: 'Only this one' }] })).json();
  assert.deepEqual(after.roots, before.roots);
  assert.deepEqual(after.manual, before.manual);
  assert.deepEqual(after.projects.slice(1), rest);
  assert.equal(after.projects[0].name, 'Only this one');
  await settle();
  assert.equal(told, 1);
  assert.equal((await request('/api/config', 'PUT', {})).status, 200);
  await request('/api/config');
  await request('/api/scan', 'POST', {});
  await settle();
  assert.equal(told, 1, 'nothing changed, nothing sent');
  const put = async (project: object) => (await (await request('/api/config', 'PUT', { projects: [project] })).json()).projects[0];
  assert.equal((await put({ id: first.id, hidden: true })).hidden, true);
  const kept = await put({ id: first.id });
  assert.equal(kept.hidden, true, 'an absent field keeps its value');
  assert.equal(kept.name, 'Only this one');
  assert.equal((await put({ id: first.id, hidden: false })).hidden, false);
});

test('sign-in floods cannot fill the audit log', async () => {
  const user = 'u'.repeat(500);
  const attempt = () => request('/api/login', 'POST', { user, password: 'wrong' });
  let status = 0;
  for (let i = 0; i < 12 && status !== 429; i++) status = (await attempt()).status;
  assert.equal(status, 429);
  const items = async () => (await (await request('/api/audit')).json()).items as { user: string }[];
  const before = await items();
  assert.ok(before.every((x) => x.user.length <= 60));
  assert.equal((await attempt()).status, 429);
  assert.equal((await items()).length, before.length);
});

test('a webhook for another GitHub event than push deploys nothing', async () => {
  const { projects } = await (await request('/api/config')).json();
  const id = projects[0].id;
  const { secret } = await (await request('/api/deploy/hook', 'POST', { projectId: id })).json();
  const hook = (event: string, signature = `sha256=${crypto.createHmac('sha256', secret).update('{}').digest('hex')}`) =>
    fetch(`${server.url}/hooks/deploy/${encodeURIComponent(id)}`, {
      method: 'POST', headers: { 'x-github-event': event, 'x-hub-signature-256': signature }, body: '{}', signal: AbortSignal.timeout(5000),
    });
  assert.equal((await hook('issues', 'sha256=00')).status, 401);
  const skipped = await hook('issues');
  assert.equal(skipped.status, 200);
  assert.match((await skipped.json()).skipped, /issues/);
});

test('a config that cannot be saved during the git refresh does not kill the server', async (t) => {
  const project = path.join(server.dir, 'repo');
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, 'package.json'), '{}');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: project });
  git('init', '-q', '-b', 'main');
  assert.equal((await request('/api/folders', 'POST', { path: project, kind: 'project' })).status, 200);
  git('checkout', '-q', '-b', 'moved');
  const tmp = path.join(server.dir, 'config.json.tmp');
  fs.mkdirSync(tmp); // every save fails from here
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const ws = await openSocket(); // connecting refreshes git
  t.after(() => ws.terminate());
  for (let i = 0; i < 50 && !server.output().includes('config not saved'); i++) await new Promise((resolve) => setTimeout(resolve, 100));
  assert.match(server.output(), /config not saved/);
  assert.equal((await request('/api/me')).status, 200);
});
