import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SERVICE_TEMPLATES, fillTemplate, newPassword } from '../public/src/templates.ts';

test('every database template is a safe, self-consistent docker command', () => {
  for (const [key, t] of Object.entries(SERVICE_TEMPLATES)) {
    const pw = newPassword();
    assert.match(pw, /^[a-km-z2-9]{18}$/, 'letters and digits only: safe in PowerShell and sh');
    const f = fillTemplate(key, pw)!;
    assert.ok(f.cmd.startsWith(`docker run --rm --name ${t.container} `), key);
    assert.equal(f.stopCmd, `docker stop ${t.container}`);
    assert.ok(f.cmd.includes(`-p 127.0.0.1:${t.port}:`), `${key}: published on localhost only, on the port the form shows`);
    assert.ok(f.cmd.includes(` -v ${t.container}:`), `${key}: data in a named volume`);
    assert.ok(f.cmd.includes(pw) && f.hint.includes(pw));
    assert.ok(!/[;&|<>`$'"()]/.test(f.cmd), 'no shell metacharacters');
  }
  assert.equal(fillTemplate('nope'), null);
  assert.notEqual(newPassword(), newPassword());
  assert.deepEqual(new Set(Object.values(SERVICE_TEMPLATES).map((t) => t.port)).size, Object.keys(SERVICE_TEMPLATES).length, 'no two templates share a port');
});
