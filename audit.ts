// Who did what: one row per action that changes something, kept in SQLite (newest KEEP rows).
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { restrict } from './platform.ts';

const KEEP = 2000;

export interface AuditRow { id: number; at: number; user: string; ip: string; action: string; detail: string }

export function createAudit({ file }: { file: string }) {
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, user TEXT NOT NULL, ip TEXT NOT NULL, action TEXT NOT NULL, detail TEXT NOT NULL DEFAULT ''
    );
  `);
  restrict(file);
  const trim = db.prepare('DELETE FROM audit WHERE id <= (SELECT MAX(id) FROM audit) - ?');
  return {
    record(user: string, ip: string, action: string, detail = '') {
      db.prepare('INSERT INTO audit (at, user, ip, action, detail) VALUES (?, ?, ?, ?, ?)').run(Date.now(), user.slice(0, 60), ip, action, detail.slice(0, 300));
      trim.run(KEEP);
    },
    list: (n = 200) => db.prepare('SELECT * FROM audit ORDER BY id DESC LIMIT ?').all(n) as unknown as AuditRow[],
  };
}

/** A short, secret-free description of a request body: only these keys are ever copied into the log. */
const SHOW = ['projectId', 'id', 'name', 'path', 'file', 'db', 'action', 'username', 'enabled', 'script'];
export const describe = (body: Record<string, unknown>) => SHOW.filter((k) => typeof body[k] !== 'object' && body[k] != null && body[k] !== '')
  .map((k) => `${k}=${String(body[k]).slice(0, 80)}`).join(' ');

if (process.argv[1]?.endsWith('audit.ts') && process.argv.includes('--test')) {
  assert.equal(describe({ projectId: 'p1', password: 'secret', name: 'x', nested: { a: 1 } }), 'projectId=p1 name=x');
  const a = createAudit({ file: ':memory:' });
  for (let i = 0; i < KEEP + 5; i++) a.record('u', '::1', 'POST /x', String(i));
  const rows = a.list(KEEP + 50);
  assert.equal(rows.length, KEEP);
  assert.equal(rows[0].detail, String(KEEP + 4));
  console.log('audit.ts: all checks passed');
}
