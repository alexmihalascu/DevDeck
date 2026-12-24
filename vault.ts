// Secrets at rest: AES-256-GCM with a random key kept in `<data dir>/.key`.
// What it buys: a copied config.json / devdeck.db (cloud sync, a backup, a screenshot of the file) no longer holds the
// MySQL password, webhook secrets or TOTP seeds in clear. What it does not: anyone who also copies `.key` (the whole data/ folder) can read them.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { restrict } from './platform.ts';

const PREFIX = 'enc:1:';
const keys = new Map<string, Buffer>();

function keyFor(dir: string) {
  const cached = keys.get(dir);
  if (cached) return cached;
  const file = path.join(dir, '.key');
  // Only a missing file means "no key yet": writing over a key that merely cannot be read loses every secret.
  let text: string | null = null;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
  let key = Buffer.from((text ?? '').trim(), 'hex');
  if (key.length !== 32) {
    if (text !== null) fs.renameSync(file, `${file}.corrupt-${Date.now()}`);
    key = crypto.randomBytes(32);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, key.toString('hex'), { mode: 0o600 });
    restrict(file);
  }
  keys.set(dir, key);
  return key;
}

export const isSealed = (v: unknown) => typeof v === 'string' && v.startsWith(PREFIX);

export function seal(dir: string, plain: string): string {
  if (!plain || isSealed(plain)) return plain;
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', keyFor(dir), iv);
  const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return PREFIX + Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64');
}

/** Like open(), but returns null when a sealed value cannot be opened (lost or changed key). Plain text passes through. */
export function openOrNull(dir: string, value: string): string | null {
  if (!isSealed(value)) return value;
  const key = keyFor(dir); // outside the try: an unreadable key must throw, not turn into null and get saved as ''
  try {
    const raw = Buffer.from(value.slice(PREFIX.length), 'base64');
    const d = crypto.createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
    d.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8');
  } catch { return null; }
}

/** Plain text passes through (data written before sealing existed). A value that cannot be opened becomes ''. */
export function open(dir: string, value: string): string {
  return openOrNull(dir, value) ?? '';
}

if (process.argv[1]?.endsWith('vault.ts') && process.argv.includes('--test')) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TEMP || '/tmp'), 'vault-'));
  const s = seal(dir, 'p@ss word');
  assert.ok(isSealed(s) && !s.includes('p@ss'));
  assert.equal(open(dir, s), 'p@ss word');
  assert.equal(seal(dir, s), s, 'sealing twice changes nothing');
  assert.equal(open(dir, 'plain'), 'plain');
  assert.equal(seal(dir, ''), '');
  assert.notEqual(seal(dir, 'x'), seal(dir, 'x'), 'fresh IV every time');
  keys.clear(); // a new process reads the same key back
  assert.equal(open(dir, s), 'p@ss word');
  fs.writeFileSync(path.join(dir, '.key'), crypto.randomBytes(32).toString('hex')); keys.clear();
  assert.equal(open(dir, s), '', 'a different key cannot open it');
  assert.equal(openOrNull(dir, s), null, 'openOrNull reports failure so callers can fail closed');
  assert.equal(openOrNull(dir, 'plain'), 'plain');
  const file = path.join(dir, '.key');
  fs.writeFileSync(file, 'junk'); keys.clear(); // not a key: set aside, then a new one
  assert.equal(open(dir, seal(dir, 'y')), 'y');
  const aside = fs.readdirSync(dir).find((f) => f.startsWith('.key.corrupt-'));
  assert.equal(aside && fs.readFileSync(path.join(dir, aside), 'utf8'), 'junk');
  fs.rmSync(file); fs.mkdirSync(file); keys.clear(); // there but unreadable (EISDIR): never replaced, never ''
  assert.throws(() => openOrNull(dir, s), { code: 'EISDIR' });
  assert.throws(() => seal(dir, 'z'), { code: 'EISDIR' });
  console.log('vault.ts: all checks passed');
}
