import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import https from 'node:https';
import http from 'node:http';
import { execFileSync, spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

const root = path.resolve(import.meta.dirname, '..');
const openssl = (() => { try { execFileSync('openssl', ['version'], { stdio: 'ignore' }); return true; } catch { return false; } })();

function call(mod: typeof https | typeof http, port: number, route: string, opts: https.RequestOptions = {}, body?: string) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }>((resolve, reject) => {
    const req = mod.request({ host: '127.0.0.1', port, path: route, timeout: 3000, ...opts }, (res) => {
      let text = ''; res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, text }));
    });
    req.on('error', reject); req.on('timeout', () => req.destroy(new Error('timeout')));
    req.end(body);
  });
}

test('with "tls" in config.json the server speaks HTTPS: trusted cert, Secure cookie, https Origin', { skip: !openssl }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devdeck-tls-'));
  const reserved = net.createServer();
  await new Promise<void>((r) => reserved.listen(0, '127.0.0.1', r));
  const port = (reserved.address() as net.AddressInfo).port;
  await new Promise<void>((r) => reserved.close(() => r()));
  const cert = path.join(dir, 'cert.pem'), key = path.join(dir, 'key.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '2', '-subj', '/CN=devdeck-test',
    '-addext', 'subjectAltName=IP:127.0.0.1'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ tls: { cert, key } }));
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server.ts'], {
    cwd: root, windowsHide: true, stdio: 'ignore',
    env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), DEVDECK_DATA_DIR: dir, DEVDECK_AUTOSTART: '0' },
  });
  try {
    const ca = fs.readFileSync(cert);
    let up = false;
    for (let i = 0; i < 100 && !up; i++) {
      try { up = (await call(https, port, '/api/setup-state', { ca })).status === 200; } catch { await delay(100); }
    }
    assert.ok(up, 'HTTPS server did not start');
    // Plain HTTP to the same port is not served.
    await assert.rejects(call(http, port, '/api/setup-state'));
    const origin = `https://127.0.0.1:${port}`;
    const json = { 'content-type': 'application/json' };
    // An http Origin is the wrong site for an https server.
    assert.equal((await call(https, port, '/api/setup', { ca, method: 'POST', headers: { ...json, origin: `http://127.0.0.1:${port}` } }, '{}')).status, 403);
    const setup = await call(https, port, '/api/setup', { ca, method: 'POST', headers: { ...json, origin } }, JSON.stringify({ user: 'tls', password: 'tls-password-1' }));
    assert.equal(setup.status, 200);
    assert.match(String(setup.headers['set-cookie']), /; Secure/);
    const cookie = String(setup.headers['set-cookie']).split(';')[0];
    const me = JSON.parse((await call(https, port, '/api/me', { ca, headers: { cookie } })).text);
    assert.equal(me.https, true);
    assert.ok(me.urls.every((u: string) => u.startsWith('https://')));
  } finally {
    child.kill();
    await new Promise((r) => child.once('exit', r));
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('a certificate path that cannot be read stops the server instead of falling back to HTTP', { skip: !openssl }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devdeck-tls-'));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ tls: { cert: path.join(dir, 'missing.pem'), key: path.join(dir, 'missing.key') } }));
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server.ts'], {
    cwd: root, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, HOST: '127.0.0.1', PORT: '0', DEVDECK_DATA_DIR: dir, DEVDECK_AUTOSTART: '0' },
  });
  let err = '';
  child.stderr.on('data', (d) => { err += d; });
  const code = await new Promise((r) => child.once('exit', r));
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  assert.equal(code, 1);
  assert.match(err, /tls: cannot read/);
});
