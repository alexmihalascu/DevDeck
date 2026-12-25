import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findExe } from './platform.ts';
import type { GitCommit, GitFile, GitStatus } from './types.ts';

const fail = (message: string, status = 400) => Object.assign(new Error(message), { status });

// Windows looks in the child's cwd before PATH, so a git.exe inside a project folder would win.
// Resolve the real binary from PATH once instead.
export { findExe };
const GIT = findExe('git');

// Every git call goes through execFile (no shell), so paths and messages are never parsed as commands.
const git = (cwd: string, args: string[], { allowFail = false, timeout = 30_000 } = {}) => new Promise<string>((resolve, reject) => {
  // Falling back to a bare name would search the project's cwd on Windows.
  if (!GIT) return reject(fail('Git executable not found on PATH.', 404));
  execFile(GIT, ['--literal-pathspecs', '-c', 'core.quotepath=false', '-c', 'color.ui=false', ...args],
    { cwd, timeout, maxBuffer: 32 * 1024 * 1024, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } },
    (err, stdout, stderr) => {
      if (err && !allowFail) return reject(fail((stderr || err.message).trim()));
      resolve(stdout);
    });
});

// Same git invocation as above, but with stdin for --pathspec-from-file=- (avoids Windows' ~32k argv limit).
const gitInput = (cwd: string, args: string[], input: string) => new Promise<string>((resolve, reject) => {
  if (!GIT) return reject(fail('Git executable not found on PATH.', 404));
  const p = spawn(GIT, ['--literal-pathspecs', '-c', 'core.quotepath=false', '-c', 'color.ui=false', ...args],
    { cwd, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  let out = '', err = '';
  p.stdout.on('data', (d: Buffer) => { out += d; });
  p.stderr.on('data', (d: Buffer) => { err += d; });
  p.on('error', reject);
  p.on('close', (code) => code === 0 ? resolve(out) : reject(fail((err || `git exited with ${code}`).trim())));
  // git may exit before reading everything (index.lock): an unhandled EPIPE would kill the server, 'close' reports git's own error.
  p.stdin.on('error', () => {});
  p.stdin.end(input);
});

export const isRepo = (dir: string) => fs.existsSync(path.join(dir, '.git'));

// "## main...origin/main [ahead 1, behind 2]" + "XY path" entries (-z: NUL separated, renames carry the old path next)
export function parseStatus(out: string): GitStatus {
  const parts = out.split('\0');
  const head = parts[0].startsWith('## ') ? (parts.shift() as string).slice(3) : '';
  const m = head.match(/^(?:No commits yet on |Initial commit on )?(.+?)(?:\.\.\.(\S+))?(?: \[(.*)\])?$/) || [];
  const files: GitFile[] = [];
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i];
    if (e.length < 4) continue;
    const x = e[0], y = e[1];
    const f: GitFile = { path: e.slice(3), x, y, staged: x !== ' ' && x !== '?', untracked: x === '?' };
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') f.from = parts[++i];
    files.push(f);
  }
  return {
    branch: head === 'HEAD (no branch)' ? null : m[1] || null, upstream: m[2] || null,
    ahead: Number(m[3]?.match(/ahead (\d+)/)?.[1] || 0),
    behind: Number(m[3]?.match(/behind (\d+)/)?.[1] || 0),
    files,
  };
}

// Polled in the background: never take the optional index lock, the user's own git commands would fail on it.
export const status = async (dir: string) => parseStatus(await git(dir, ['--no-optional-locks', 'status', '--porcelain=v1', '-b', '-z', '-uall']));

const SEP = '\x1f', END = '\x1e';
export async function log(dir: string, n = 60): Promise<GitCommit[]> {
  const out = await git(dir, ['log', `-n${n}`, `--pretty=format:%H${SEP}%h${SEP}%an${SEP}%at${SEP}%D${SEP}%s${END}`], { allowFail: true });
  return out.split(END).map((l) => l.trim()).filter(Boolean).map((l) => {
    const [hash, short, author, at, refs, subject] = l.split(SEP);
    return { hash, short, author, at: Number(at) * 1000, refs, subject };
  });
}

export async function diff(dir: string, file: string, untracked: boolean): Promise<string> {
  if (untracked) {
    // Exit code 1 means "files differ", which is the expected result here.
    return git(dir, ['diff', '--no-index', '--', process.platform === 'win32' ? 'NUL' : '/dev/null', file], { allowFail: true });
  }
  const out = await git(dir, ['diff', 'HEAD', '--', file], { allowFail: true });
  return out || git(dir, ['diff', '--cached', '--', file], { allowFail: true });
}

export const show = (dir: string, hash: string) => {
  if (!/^[0-9a-f]{7,40}$/i.test(hash)) throw fail('Bad commit hash');
  return git(dir, ['show', '--stat', '--patch', '--format=commit %H%nAuthor: %an <%ae>%nDate:   %ad%n%n%B', hash]);
};

export async function commit(dir: string, message: string, files: string[]) {
  if (!String(message || '').trim()) throw fail('Write a commit message first.');
  if (!files.length) throw fail('Select at least one file.');
  const changed = new Map((await status(dir)).files.map((f) => [f.path, f]));
  const selected = [...new Set(files)].map((file) => {
    const entry = changed.get(file);
    if (!entry) throw fail('A selected file is no longer changed. Refresh.');
    return entry;
  });
  // A rename must remove its old path in the same commit. Unselected staged
  // changes stay in the index and are excluded by --only.
  const paths = [...new Set(selected.flatMap((f) => f.from && (f.x === 'R' || f.y === 'R') ? [f.path, f.from] : [f.path]))];
  const nul = (list: string[]) => list.join('\0') + '\0';
  await gitInput(dir, ['add', '-A', '--pathspec-from-file=-', '--pathspec-file-nul'], nul(selected.map((f) => f.path)));
  // The commit message goes through a temp file too, so a huge message cannot hit argv limits either.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'devdeck-commit-'));
  const msgFile = path.join(tmp, 'message.txt');
  try {
    fs.writeFileSync(msgFile, message, { mode: 0o600 });
    return await gitInput(dir, ['commit', '--only', '-F', msgFile, '--pathspec-from-file=-', '--pathspec-file-nul'], nul(paths));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

const REMOTE = { fetch: ['fetch', '--prune'], pull: ['pull', '--ff-only'], push: ['push'] } as const;
export const remote = (dir: string, action: string) => {
  if (!Object.hasOwn(REMOTE, action)) throw fail('Unknown action');
  return git(dir, [...REMOTE[action as keyof typeof REMOTE]], { timeout: 120_000 }).then((out) => out || `${action}: done`);
};

// Only well-formed remote addresses: never an option (leading "-"), a git "ext::" command or a local path.
const CLONE_URL = /^(?:https?:\/\/|ssh:\/\/|git:\/\/|[\w.-]+@[\w.-]+:)[^\s'"`$;|&<>]+$/;
export const cloneUrlOk = (url: string) => CLONE_URL.test(url);
/** Folder name for a clone: the last part of the address, safe on every OS. */
export const repoDirName = (url: string) => (url.replace(/\/+$/, '').split(/[\/:]/).pop() || 'repo').replace(/\.git$/i, '').replace(/[^\w.-]/g, '_').replace(/^\.+/, '') || 'repo';
/** git clone into dest (its parent must exist). `local` lets tests clone from a folder. */
export function clone(url: string, dest: string, { local = false } = {}) {
  if (!local && !cloneUrlOk(url)) throw fail('Use an https://, ssh:// or git@host:path address.');
  return git(path.dirname(dest), ['-c', 'protocol.ext.allow=never', 'clone', '--', url, dest], { timeout: 600_000 });
}

export const head = async (dir: string) => (await git(dir, ['rev-parse', 'HEAD'], { allowFail: true })).trim() || null;
export const changedBetween = async (dir: string, from: string, to: string) => (await git(dir, ['diff', '--name-only', from, to], { allowFail: true })).split('\n').map((l) => l.trim()).filter(Boolean);
/** The checked-out branch, null when HEAD is detached. */
export const branch = async (dir: string) => (await git(dir, ['symbolic-ref', '--short', '-q', 'HEAD'], { allowFail: true })).trim() || null;
export const hasCommit = async (dir: string, hash: string) => (await git(dir, ['rev-parse', '-q', '--verify', `${hash}^{commit}`], { allowFail: true })).trim() !== '';
/** Put tracked files back to their committed (index) content. */
export const restore = (dir: string, files: string[]) => git(dir, ['checkout', '--', ...files]);
/** Roll the branch back to a commit. Only with a clean working tree: nothing uncommitted is ever thrown away.
 * Only on a branch whose commits are all upstream (reset would lose unpushed ones), and on `expected` when given. */
export async function resetTo(dir: string, hash: string, expected?: string | null) {
  if (!/^[0-9a-f]{7,40}$/i.test(hash)) throw fail('Bad commit hash');
  if ((await status(dir)).files.length) throw fail('The working tree has uncommitted changes. Commit or stash them first.');
  if (expected && await branch(dir) !== expected) throw fail(`That deploy ran on branch "${expected}". Check it out first.`);
  const ahead = (await git(dir, ['rev-list', '--count', '@{u}..HEAD'], { allowFail: true })).trim();
  if (!ahead) throw fail('This branch has no upstream, so a rollback could lose commits. Set one and push first.');
  if (ahead !== '0') throw fail(`This branch has ${ahead} unpushed commit(s) that a rollback would destroy. Push them first.`);
  return git(dir, ['reset', '--hard', hash]);
}

if (process.argv[1]?.endsWith('git.ts') && process.argv.includes('--test')) {
  const s = parseStatus('## main...origin/main [ahead 2, behind 1]\0 M src/a b.ts\0R  new.ts\0old.ts\0?? notes.md\0');
  assert.equal(s.branch, 'main');
  assert.equal(s.upstream, 'origin/main');
  assert.equal(s.ahead, 2);
  assert.equal(s.behind, 1);
  assert.deepEqual(s.files.map((f) => f.path), ['src/a b.ts', 'new.ts', 'notes.md']);
  assert.equal(s.files[1].from, 'old.ts');
  assert.equal(s.files[2].untracked, true);
  assert.equal(s.files[0].staged, false);
  const fresh = parseStatus('## No commits yet on main\0?? a.txt\0');
  assert.equal(fresh.branch, 'main');
  assert.equal(fresh.ahead, 0);
  console.log('git.ts: all checks passed');
}
