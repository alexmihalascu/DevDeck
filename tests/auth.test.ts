import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createAuth, parseCookies, totp, type LoginResult } from '../auth.ts';

const password = 'test-password-123';
function account() {
  const auth = createAuth({ file: ':memory:' });
  auth.createUser('tester', password);
  return { auth, uid: auth.users()[0].id };
}
function ticket(result: LoginResult) {
  assert.ok('ticket' in result);
  return result.ticket;
}

test('malformed unrelated cookies do not break session authentication', () => {
  assert.equal(parseCookies('broken=%; dd_session=valid-token').dd_session, 'valid-token');
  assert.equal(parseCookies('dd_session=%E0%A4%A').dd_session, undefined);
});

test('starting MFA setup cannot disable an already enabled second factor', () => {
  const { auth, uid } = account();
  const { secret } = auth.startMfa(uid);
  auth.confirmMfa(uid, totp(secret, Date.now() - 30_000));
  assert.throws(() => auth.startMfa(uid), /already enabled/i);
  assert.equal(auth.users()[0].totp_enabled, true);
  const result = auth.login('127.0.0.1', 'tester', password);
  assert.ok('mfa' in result);
  assert.ok('token' in auth.loginMfa('127.0.0.1', ticket(result), totp(secret)));
});

test('password reset invalidates pending MFA login tickets as well as sessions', () => {
  const { auth, uid } = account();
  const { secret } = auth.startMfa(uid);
  auth.confirmMfa(uid, totp(secret, Date.now() - 30_000));
  const pending = ticket(auth.login('127.0.0.1', 'tester', password));
  auth.setPassword(uid, 'replacement-password');
  assert.ok('error' in auth.loginMfa('127.0.0.1', pending, totp(secret)));
});

test('deleting and recreating an account cannot reuse its pending login tickets', () => {
  const { auth, uid } = account();
  const first = auth.startMfa(uid);
  auth.confirmMfa(uid, totp(first.secret, Date.now() - 30_000));
  const pending = ticket(auth.login('127.0.0.1', 'tester', password));
  auth.deleteUser(uid);
  auth.createUser('replacement', password);
  const replacement = auth.startMfa(auth.users()[0].id);
  auth.confirmMfa(auth.users()[0].id, totp(replacement.secret, Date.now() - 30_000));
  assert.ok('error' in auth.loginMfa('127.0.0.1', pending, totp(replacement.secret)));
});

test('lockout expires into a fresh attempt window', (t) => {
  const { auth } = account();
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  for (let i = 0; i < 8; i++) auth.login('127.0.0.1', 'tester', 'incorrect');
  assert.equal((auth.login('127.0.0.1', 'tester', password) as { status: number }).status, 429);
  now += 10 * 60_000 + 1;
  assert.equal((auth.login('127.0.0.1', 'tester', 'incorrect') as { status: number }).status, 401);
  assert.ok('token' in auth.login('127.0.0.1', 'tester', password));
});

test('MFA fails closed when the vault key is missing', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-mfa-key-'));
  t.after(() => { assert.equal(path.dirname(root), os.tmpdir()); fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const a = path.join(root, 'a'), b = path.join(root, 'b');
  fs.mkdirSync(a); fs.mkdirSync(b);
  const auth = createAuth({ file: path.join(a, 'devdeck.db') });
  auth.createUser('tester', password);
  const uid = auth.users()[0].id;
  const { secret } = auth.startMfa(uid);
  auth.confirmMfa(uid, totp(secret, Date.now() - 30_000));
  auth.close();
  // Restore only the database into a fresh folder, without the vault key that sealed the TOTP seed.
  fs.copyFileSync(path.join(a, 'devdeck.db'), path.join(b, 'devdeck.db'));
  const restored = createAuth({ file: path.join(b, 'devdeck.db') });
  const pending = ticket(restored.login('127.0.0.1', 'tester', password));
  const result = restored.loginMfa('127.0.0.1', pending, totp('', Date.now()));
  assert.ok('error' in result, 'empty decrypted secret must never verify');
  restored.close();
});

test('session revocation is scoped to its user and logout invalidates the token', () => {
  const { auth, uid } = account();
  auth.createUser('second', password);
  const login = auth.login('127.0.0.1', 'tester', password);
  assert.ok('token' in login);
  const req = { headers: { cookie: `dd_session=${login.token}` } };
  const session = auth.session(req)!;
  auth.revoke(session.tokenHash, auth.users().find((u) => u.id !== uid)!.id);
  assert.ok(auth.session(req));
  auth.logout(session.tokenHash);
  assert.equal(auth.session(req), null);
});

test('an invalid MFA ticket counts as a failed attempt', () => {
  const { auth } = account();
  for (let i = 0; i < 8; i++) auth.loginMfa('127.0.0.1', 'made-up', '000000');
  assert.equal((auth.loginMfa('127.0.0.1', 'made-up', '000000') as { status: number }).status, 429);
});

test('npm run reset works on DEVDECK_DATA_DIR and deletes the API tokens', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dd-reset-'));
  let after: ReturnType<typeof createAuth> | undefined;
  // Close first: Windows cannot delete a database file that is still open.
  t.after(() => { after?.close(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const file = path.join(dir, 'devdeck.db');
  const user = `reset-${process.pid}`; // cannot match a real account should the data folder be ignored
  const auth = createAuth({ file });
  auth.createUser(user, password);
  const uid = auth.users()[0].id;
  const token = auth.createToken(uid, 'ci');
  auth.changePassword(uid, password, password);
  assert.ok(auth.tokenSession(`Bearer ${token}`), 'an ordinary password change keeps tokens');
  auth.close();
  const out = execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'auth.ts', '--reset', user, 'replacement-password'],
    { cwd: path.resolve(import.meta.dirname, '..'), env: { ...process.env, DEVDECK_DATA_DIR: dir }, encoding: 'utf8' });
  assert.match(out, /API tokens deleted/);
  after = createAuth({ file });
  assert.equal(after.tokenSession(`Bearer ${token}`), null);
  assert.ok('token' in after.login('127.0.0.1', user, 'replacement-password'));
});
