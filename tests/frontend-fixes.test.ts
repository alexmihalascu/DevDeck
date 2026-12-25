import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import type { Project, PublicConfig } from '../types.ts';
import { fillTemplate, SERVICE_TEMPLATES } from '../public/src/templates.ts';
import { patchChildren, replayGate } from '../public/src/util.ts';

(globalThis as { window?: unknown }).window ??= {};
(globalThis as { document?: unknown }).document ??= { addEventListener() {} };
const { mergeConfig } = await import('../public/src/state.ts');

test('a config patch merges projects by id and leaves the rest alone', () => {
  const p = (id: string, hidden = false) => ({ id, hidden }) as Project;
  const config = { roots: ['a'], manual: ['m'], projects: [p('1'), p('2')] } as PublicConfig;
  const next = mergeConfig(config, { projects: [p('2', true), p('gone')] });
  assert.deepEqual(next.projects, [p('1'), p('2', true)]);
  assert.deepEqual(next.roots, ['a']);
  assert.deepEqual(mergeConfig(config, { roots: [] }).projects, config.projects);
});

test('terminal replies are dropped until every replayed buffer is parsed', () => {
  const pending: (() => void)[] = [];
  const sent: string[] = [];
  const gate = replayGate({ write: (_, done) => { pending.push(done!); } }, (d) => sent.push(d));
  gate.replay('a');
  gate.replay('b');
  gate.input('answer 1');
  pending.shift()!();
  gate.input('answer 2');
  pending.shift()!();
  gate.input('typed');
  assert.deepEqual(sent, ['typed']);
});

/** Just enough of a DOM element for patchChildren: children, siblings, data-key. */
class Fake {
  nodeType = 1;
  nodeName = 'DIV';
  childNodes: Fake[] = [];
  parent: Fake | null = null;
  key: string;
  attributes: { name: string; value: string }[] = [];
  constructor(key = '', ...kids: Fake[]) { this.key = key; for (const k of kids) this.appendChild(k); }
  get firstChild() { return this.childNodes[0] ?? null; }
  get nextSibling(): Fake | null { return this.parent?.childNodes[this.parent.childNodes.indexOf(this) + 1] ?? null; }
  getAttribute(n: string) { return n === 'data-key' ? this.key || null : null; }
  hasAttribute(n: string) { return this.getAttribute(n) !== null; }
  setAttribute() {}
  remove() { this.parent?.childNodes.splice(this.parent.childNodes.indexOf(this), 1); this.parent = null; }
  appendChild(n: Fake) { n.remove(); n.parent = this; this.childNodes.push(n); }
  insertBefore(n: Fake, ref: Fake) { n.remove(); n.parent = this; this.childNodes.splice(this.childNodes.indexOf(ref), 0, n); }
}

test('keyed nodes are moved, not recreated, when a list reorders', () => {
  const g = globalThis as Record<string, unknown>;
  g.HTMLTextAreaElement ??= class {};
  g.HTMLInputElement ??= class {};
  const list = new Fake('', new Fake('a'), new Fake('b'), new Fake('c'));
  const [a, b, c] = list.childNodes;
  const patch = (...keys: string[]) => patchChildren(list as unknown as Node, new Fake('', ...keys.map((k) => new Fake(k))) as unknown as Node);
  patch('c', 'a', 'b');
  assert.ok(list.childNodes[0] === c && list.childNodes[1] === a && list.childNodes[2] === b);
  patch('b', 'new', 'c');
  assert.deepEqual(list.childNodes.map((n) => n.key), ['b', 'new', 'c']);
  assert.ok(list.childNodes[0] === b && list.childNodes[2] === c);
});

test('light theme faint text reaches 4.5:1 on the backgrounds it sits on', () => {
  const root = readFileSync(new URL('../public/style.css', import.meta.url), 'utf8').match(/:root \{([\s\S]*?)\n\}/)![1];
  const lum = (name: string) => {
    const hex = root.match(new RegExp(`--${name}: #([0-9a-f]{6})`))![1];
    const [r, g, b] = [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  for (const bg of ['bg', 'sidebar', 'surface', 'hover', 'active']) {
    const ratio = (lum(bg) + 0.05) / (lum('faint') + 0.05);
    assert.ok(ratio >= 4.5, `--faint on --${bg}: ${ratio.toFixed(2)}`);
  }
});

test('database templates warn that an existing volume keeps its old password', () => {
  for (const [key, t] of Object.entries(SERVICE_TEMPLATES)) assert.match(fillTemplate(key)!.hint, new RegExp(`${t.container} volume .*old password`));
});
