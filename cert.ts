// Self-signed HTTPS certificate for this PC, no openssl needed:  npm run cert -- [address ...]
// Writes data/tls/cert.pem + key.pem and points config.json "tls" at them. Stop Devdeck first, then start it again.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

// ---- minimal DER (ASN.1) writer: just what an X.509 v3 certificate needs ----
const len = (n: number) => n < 128 ? Buffer.from([n]) : n < 256 ? Buffer.from([0x81, n]) : Buffer.from([0x82, n >> 8, n & 255]);
const der = (tag: number, ...parts: Buffer[]) => { const body = Buffer.concat(parts); return Buffer.concat([Buffer.from([tag]), len(body.length), body]); };
const oid = (dotted: string) => {
  const [a, b, ...rest] = dotted.split('.').map(Number);
  const bytes = [40 * a + b];
  for (const n of rest) { const t = [n & 127]; for (let v = n >> 7; v; v >>= 7) t.unshift(128 | (v & 127)); bytes.push(...t); }
  return der(0x06, Buffer.from(bytes));
};
const name = (cn: string) => der(0x30, der(0x31, der(0x30, oid('2.5.4.3'), der(0x0c, Buffer.from(cn)))));
const utc = (d: Date) => der(0x17, Buffer.from(`${d.toISOString().slice(2, 19).replace(/[-:T]/g, '')}Z`));
const ext = (id: string, value: Buffer, critical = false) => der(0x30, oid(id), ...(critical ? [Buffer.from([1, 1, 0xff])] : []), der(0x04, value));
const sigAlg = der(0x30, oid('1.2.840.10045.4.3.2')); // ecdsa-with-SHA256

/** A self-signed ECDSA P-256 certificate valid for these IPv4 addresses and DNS names. */
export function makeCert(hosts: string[], days = 365) {
  if (!hosts.length) throw new Error('Give at least one address or name.');
  const names = hosts.map((h) => {
    if (net.isIP(h) === 6) throw new Error('IPv6 addresses are not supported here.');
    if (net.isIP(h) === 4) return der(0x87, Buffer.from(h.split('.').map(Number)));
    if (!/^[\w.-]+$/.test(h)) throw new Error(`Not an address or host name: ${h}`);
    return der(0x82, Buffer.from(h));
  });
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const serial = crypto.randomBytes(16); serial[0] = (serial[0] & 0x7f) | 1; // positive, never zero
  const now = Date.now();
  const tbs = der(0x30,
    der(0xa0, der(0x02, Buffer.from([2]))), der(0x02, serial), sigAlg, name('Devdeck'),
    der(0x30, utc(new Date(now - 3600_000)), utc(new Date(now + days * 864e5))), name('Devdeck'),
    publicKey.export({ type: 'spki', format: 'der' }),
    der(0xa3, der(0x30,
      ext('2.5.29.19', der(0x30), true),                          // not a CA
      ext('2.5.29.15', Buffer.from([0x03, 0x02, 0x07, 0x80]), true), // digitalSignature
      ext('2.5.29.37', der(0x30, oid('1.3.6.1.5.5.7.3.1'))),      // server authentication
      ext('2.5.29.17', der(0x30, ...names)))));                   // subject alternative names
  const signature = crypto.sign('sha256', tbs, privateKey);
  const certDer = der(0x30, tbs, sigAlg, der(0x03, Buffer.from([0]), signature));
  const pem = (label: string, buf: Buffer) => `-----BEGIN ${label}-----\n${buf.toString('base64').match(/.{1,64}/g)!.join('\n')}\n-----END ${label}-----\n`;
  return {
    cert: pem('CERTIFICATE', certDer),
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
    fingerprint: new crypto.X509Certificate(certDer).fingerprint256,
  };
}

if (process.argv[1]?.endsWith('cert.ts')) {
  if (process.argv.includes('--test')) {
    const c = makeCert(['192.168.0.10', 'localhost', 'devdeck.lan']);
    const x = new crypto.X509Certificate(c.cert);
    assert.ok(x.checkIP('192.168.0.10') && !x.checkIP('192.168.0.11'));
    assert.ok(x.checkHost('localhost') && x.checkHost('devdeck.lan') && !x.checkHost('other.lan'));
    assert.ok(x.verify(x.publicKey), 'self-signature');
    assert.equal(x.ca, false);
    assert.throws(() => makeCert([]));
    assert.throws(() => makeCert(['::1']));
    assert.throws(() => makeCert(['bad name']));
    console.log('cert.ts: all checks passed');
  } else {
    const dir = path.resolve(process.env.DEVDECK_DATA_DIR || path.join(import.meta.dirname, 'data'));
    // Default: every IPv4 address of this PC, its name and localhost.
    const nets = Object.values(os.networkInterfaces()).flat().filter((n) => n && n.family === 'IPv4' && !n.internal).map((n) => n!.address);
    const hosts = process.argv.slice(2).length ? process.argv.slice(2) : [...nets, os.hostname(), 'localhost', '127.0.0.1'];
    const c = makeCert(hosts);
    const tlsDir = path.join(dir, 'tls');
    fs.mkdirSync(tlsDir, { recursive: true });
    const files = { cert: path.join(tlsDir, 'cert.pem'), key: path.join(tlsDir, 'key.pem') };
    fs.writeFileSync(files.cert, c.cert);
    fs.writeFileSync(files.key, c.key, { mode: 0o600 });
    const file = path.join(dir, 'config.json');
    const config = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
    // Temp file then rename: a crash midway must not leave a half-written config.
    const mode = fs.existsSync(file) ? fs.statSync(file).mode & 0o777 : 0o600;
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ ...config, tls: files }, null, 2));
    fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, file);
    console.log(`Certificate for ${hosts.join(', ')} written to ${tlsDir}\nSHA-256 ${c.fingerprint}\nRestart Devdeck and open https://<address>:4321. The browser warns once per device: compare this fingerprint with the one it shows, then continue.`);
  }
}
