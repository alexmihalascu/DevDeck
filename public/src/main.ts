// Entry point: boot, live messages from the server, and every click/keyboard action.
import type { History, Project, PublicConfig, ServerMsg } from '../../types.ts';
import { $, dataOf, esc, fmtDur, toast } from './util.ts';
import { api, connect, send } from './net.ts';
import { state, persist, emptyState, SERVICES, PROJECT_FILTERS, toggleFavorite, serviceUrl, mergeConfig, type ProjectFilter } from './state.ts';
import { render, drawStats } from './render.ts';
import { addTerm, removeTerm, focusTerm, queueFit, runScript, openShell } from './terminals.ts';
import { chartHover, pushStats } from './charts.ts';
import { loadDb, loadDeploys, loadRequirements } from './views/pages.ts';
import {
  applyTheme, nextTheme, crashed, toggleNotify, renderNotify, openImport, openServiceDialog, applyServiceTemplate, openLog, loadLog, stopLogFollow,
  loadGit, gitSelect, gitRun, gitCommit, drawGit, loadEnv, saveEnv, cancelEnv, drawEnv, openSettings, loadSettings, drawSettings,
  openPalette, filterPalette, paletteKey, runPalette, ask, initAsk, settingsGo, settingsSearchKey,
} from './views/panels.ts';

// ---------- live updates ----------
let seenInit = false;
let configFetch: Promise<void> | null = null;
let configStale = false;
/** Fetch the config again. A burst of calls ends in one more request, and edits still being saved stay on top. */
const loadConfig = (): Promise<void> => {
  configStale = true;
  return configFetch ??= (async () => {
    while (configStale) {
      configStale = false;
      try {
        const fresh = await api<PublicConfig>('GET', '/api/config');
        state.config = configQueue.reduce(mergeConfig, fresh);
        render();
        if ($<HTMLDialogElement>('#settings').open) drawSettings();
      } catch {}
    }
    configFetch = null;
  })();
};
function onMessage(msg: ServerMsg) {
  switch (msg.t) {
    case 'error': toast(msg.message, true); return;
    case 'output': state.terms.get(msg.id)?.term.write(msg.data); return;
    case 'stats':
      Object.assign(state, { stats: msg.stats, machine: msg.machine });
      pushStats(msg.at);
      return drawStats();
    case 'config': loadConfig(); return;
    case 'deploy': loadDeploys(msg.projectId, true); return;
    case 'init': {
      // On a reconnect keep the xterm instances and just replay the server's buffer into them.
      const ids = new Set(msg.terms.map((t) => t.id));
      for (const id of [...state.terms.keys()]) if (!ids.has(id)) removeTerm(id);
      for (const t of msg.terms) {
        const cur = state.terms.get(t.id);
        if (cur) { cur.meta = t; cur.term.reset(); cur.replay(t.buf); } else addTerm(t, t.buf);
      }
      if (seenInit) { loadConfig(); api<History>('GET', '/api/stats/history').then((h) => { state.history = h; }).catch(() => {}); }
      seenInit = true;
      Object.assign(state, { health: msg.health, git: msg.git, docker: msg.docker, stats: msg.stats, machine: msg.machine });
      break;
    }
    case 'docker': state.docker = msg.docker; break;
    case 'git': {
      state.git = msg.git;
      const v = state.gitView;
      if (v && state.active[v.projectId] === 'git' && !v.busy) loadGit(v.projectId, { keep: true });
      break;
    }
    case 'health':
      if (!!msg.health[3306] !== !!state.health[3306]) setTimeout(() => loadDb(true), 1500);
      state.health = msg.health;
      break;
    case 'term': {
      const t = state.terms.get(msg.term.id);
      const was = t?.meta.status;
      if (t) t.meta = msg.term; else addTerm(msg.term, '');
      const m = msg.term;
      if (was === 'running' && m.status === 'exited' && m.code && !m.killed) crashed(m);
      if (state.pendingFocus === `${m.appId}\n${m.script ?? ''}`) { state.pendingFocus = null; return focusTerm(m); }
      break;
    }
    case 'closed': removeTerm(msg.id); break;
  }
  render();
}

// ---------- clicks ----------
type Handler = (btn: HTMLElement, ids: { pid?: string; aid?: string; tid?: string; sid?: string }) => unknown;
const go = (pid: string, page: string) => { state.active[pid] = page; persist(); render(); };
const configQueue: Partial<PublicConfig>[] = [];
let configSaving = false;
const saveConfig = (patch: Partial<PublicConfig>) => {
  // Apply optimistically and serialize requests so a quick second edit cannot overwrite the first.
  // Only what changed is sent, so a stale tab cannot revert the rest.
  state.config = mergeConfig(state.config, patch);
  render();
  configQueue.push(patch);
  return (async () => {
    if (configSaving) return;
    configSaving = true;
    try {
      while (configQueue.length) {
        try {
          const saved = await api<PublicConfig>('PUT', '/api/config', configQueue[0]);
          configQueue.shift();
          state.config = configQueue.reduce(mergeConfig, saved);
          render();
        } catch (err) {
          configQueue.length = 0;
          toast((err as Error).message, true);
          await loadConfig();
          return;
        }
      }
    } finally { configSaving = false; }
  })();
};
const saveProject = (id: string | null | undefined, change: (p: Project) => Project) => {
  const p = state.config.projects.find((x) => x.id === id);
  return p && saveConfig({ projects: [change(p)] });
};
const form = (sel: string) => $<HTMLFormElement>(sel);
const field = (f: HTMLFormElement, name: string) => f.elements.namedItem(name) as HTMLInputElement;
async function dbAction(label: string, url: string, body: unknown, done?: (r: any) => void) {
  state.dbBusy = label;
  render();
  try { const result = await api('POST', url, body); done?.(result); } catch (err) { toast((err as Error).message, true); }
  state.dbBusy = '';
  await loadDb(true);
  render();
}

const actions: Record<string, Handler> = {
  home: () => { state.selected = null; persist(); render(); },
  nav: () => document.body.classList.toggle('nav-open'),
  select: (_, { pid }) => { state.selected = pid!; persist(); render(); },
  favorite: (_, { pid }) => { toggleFavorite(pid!); render(); },
  'project-filter': (b) => {
    const filter = b.dataset.filter as ProjectFilter;
    if (PROJECT_FILTERS.includes(filter)) { state.projectFilter = filter; persist(); render(); }
  },
  page: (b, { pid }) => go(pid!, b.dataset.page!),
  'env-tab': (_, { pid }) => go(pid!, 'env'),
  focus: (_, { tid }) => { const t = state.terms.get(tid!); if (t) focusTerm(t.meta); },
  run: (b, { aid }) => runScript(aid!, b.dataset.script!),
  shell: (_, { aid }) => openShell(aid!),
  install: (_, { aid }) => { send({ t: 'install', appId: aid! }); toast('Installing dependencies. Output is in the new tab.'); },
  kill: (_, { tid }) => send({ t: 'kill', id: tid! }),
  restart: (_, { tid }) => send({ t: 'restart', id: tid! }),
  close: (_, { tid }) => send({ t: 'close', id: tid! }),
  'start-all': (_, { pid }) => send({ t: 'startAll', projectId: pid! }),
  'stop-all': (_, { pid }) => send({ t: 'stopAll', projectId: pid! }),
  'free-port': (b, { tid }) => { send({ t: 'killPid', pid: Number(b.dataset.pidKill) }); setTimeout(() => send({ t: 'restart', id: tid! }), 1200); },
  auto: (b, { pid, aid }) => saveProject(pid, (p) => ({ ...p, apps: p.apps.map((a) => a.id !== aid ? a : { ...a, autostart: a.autostart === b.dataset.script ? null : b.dataset.script! }) })),
  hide: (_, { pid }) => saveProject(pid, (p) => ({ ...p, hidden: !p.hidden })),
  open: (b) => api('POST', '/api/open', { path: b.dataset.path, with: b.dataset.with }),
  'open-wt': (_, { pid }) => api('POST', '/api/open-wt', { projectId: pid }),
  view: (b) => { state.view = b.dataset.view as 'tabs' | 'grid'; persist(); render(); },
  'toggle-hidden': () => { state.showHidden = !state.showHidden; render(); },
  rescan: async () => { state.config = await api('POST', '/api/scan'); render(); },
  theme: () => { nextTheme(); render(); },
  notify: () => toggleNotify(),
  palette: () => openPalette(),
  import: (b) => openImport(b.dataset.kind as 'project' | 'root'),
  'remove-folder': (b) => saveConfig(b.dataset.kind === 'root' ? { roots: state.config.roots.filter((r) => r !== b.dataset.path) } : { manual: state.config.manual.filter((r) => r !== b.dataset.path) }),
  browse: async (b) => {
    (b as HTMLButtonElement).disabled = true;
    try {
      const { path } = await api('POST', '/api/pick-folder');
      if (path) { $<HTMLInputElement>('#import-path').value = path; form('#import-form').requestSubmit(); }
    } finally { (b as HTMLButtonElement).disabled = false; }
  },
  'close-dialog': () => $<HTMLDialogElement>('#import-dialog').close(),
  // requirements
  'req-refresh': () => loadRequirements(state.selected!, true),
  'deploy-refresh': () => loadDeploys(state.selected!, true),
  'deploy-start': async () => {
    const pid = state.selected!;
    if (!await ask({ title: 'Deploy now?', text: 'Pulls the latest code, installs dependencies if they changed, then restarts what was running. The database is backed up first.', ok: 'Deploy' })) return;
    await api('POST', '/api/deploy/start', { projectId: pid });
    await loadDeploys(pid, true);
  },
  'deploy-rollback': async (b) => {
    const pid = state.selected!;
    const id = Number(b.dataset.did);
    if (!await ask({ title: 'Roll back?', text: `Moves the branch back to the commit before this deploy, then restarts. Uncommitted changes block it, so nothing is lost. ${b.title}.`, ok: 'Roll back', danger: true })) return;
    await api('POST', '/api/deploy/rollback', { id });
    await loadDeploys(pid, true);
  },
  'deploy-cancel': async (b) => {
    const pid = state.selected!;
    const id = Number(b.dataset.did);
    if (!await ask({ title: 'Cancel this deploy?', text: 'Stops the running install or build, or the health check. A git step or database backup under way finishes first. An app that was already restarted keeps running.', ok: 'Cancel deploy', danger: true })) return;
    (b as HTMLButtonElement).disabled = true; // one request per click; the reload below draws the real state
    try { await api('POST', '/api/deploy/cancel', { id }); }
    finally { await loadDeploys(pid, true); }
  },
  'deploy-hook': async () => {
    const h = await api<{ secret: string; urls: string[] }>('POST', '/api/deploy/hook', { projectId: state.selected });
    await ask({ title: 'Deploy on every push', ok: 'Done', text: `GitHub: Settings, Webhooks, Add webhook. Content type application/json, event "Just the push event".\nPayload URL (reachable from the sender, e.g. over a tunnel): ${h.urls[0] || '(no network address found)'}\nSecret: ${h.secret}` });
  },
  'clone-project': async () => {
    const r = await ask({ title: 'Clone a project', text: 'Clones the repository into the data/apps folder of Devdeck, installs its dependencies and adds it here.', ok: 'Clone', fields: [{ name: 'url', label: 'Repository address', type: 'text', placeholder: 'https://github.com/user/repo.git' }] });
    if (!r?.url) return;
    toast('Cloning...');
    const { projectId } = await api<{ projectId: string | null }>('POST', '/api/deploy/clone', { url: r.url });
    await loadConfig();
    if (projectId) { state.selected = projectId; persist(); render(); }
  },
  'deploy-build': async () => {
    const pid = state.selected!;
    const r = await ask({ title: 'Build step', text: 'An npm script (for example build) that a deploy runs after the code changed, before restarting. Leave empty for none.', ok: 'Save', fields: [{ name: 'script', label: 'Script name', type: 'text', placeholder: 'build', value: state.config.deploy.build[pid] }] });
    if (!r) return;
    state.config = await api('POST', '/api/deploy/build', { projectId: pid, script: r.script });
    render();
  },
  'deploy-notify': async () => {
    const set = state.config.deploy.notify;
    const r = await ask({ title: 'Deploy notifications', text: `Devdeck posts a short message to this address when a deploy ends. Slack and Discord webhook URLs work as they are.${set ? ' An address is saved and is not shown again: leave the field empty to keep it.' : ''}`, ok: 'Save', fields: [
      { name: 'url', label: 'Webhook URL', type: 'text', placeholder: 'https://hooks.slack.com/...' },
      ...(set ? [{ name: 'clear', label: 'Turn notifications off and forget the address', type: 'checkbox' as const }] : []),
    ] });
    if (!r || (!r.url && !r.clear)) return;
    state.config = await api('POST', '/api/deploy/notify', { url: r.clear ? '' : r.url });
    drawSettings();
  },
  'token-create': async () => {
    const r = await ask({ title: 'New API token', text: 'Name it after what will use it, for example github-actions.', ok: 'Create', fields: [{ name: 'name', label: 'Name', type: 'text', placeholder: 'github-actions' }] });
    if (!r?.name) return;
    const { token } = await api<{ token: string }>('POST', '/api/tokens/create', { name: r.name });
    await loadSettings();
    await ask({ title: 'Copy the token now', ok: 'Done', text: `It is shown only once.\n${token}\n\nStart a deploy from a script:\ncurl -X POST -H "Authorization: Bearer ${token}" -H "Content-Type: application/json" -d '{"projectId":"<project id>"}' ${location.origin}/api/deploy/start` });
  },
  'token-delete': async (b) => {
    const { tid, name } = b.dataset;
    if (!await ask({ title: 'Delete this token?', text: `Scripts using "${name}" stop working right away.`, ok: 'Delete', danger: true })) return;
    await api('POST', '/api/tokens/delete', { id: Number(tid) });
    await loadSettings();
  },
  'req-skip': async (b, { pid }) => {
    const skip = b.dataset.skip === '1';
    await api('POST', '/api/requirements/skip', { projectId: pid, reqId: b.dataset.req, skip });
    state.config = await api('GET', '/api/config');
    await loadRequirements(pid!, true);
    toast(skip ? 'Check skipped. Restore it any time from the Requirements list.' : 'Check restored.');
  },
  'project-remove': async (b, { pid }) => {
    const p = state.config.projects.find((x) => x.id === pid);
    if (!p) return;
    const inSettings = b.closest('#settings');
    if (!confirm(`Remove "${p.name}" from Devdeck?\n\nNo files are deleted from disk. Its running terminals are stopped.\nYou can bring it back from Settings > Projects.`)) return;
    await api('POST', '/api/projects/remove', { id: pid });
    state.config = await api('GET', '/api/config');
    if (state.selected === pid) { state.selected = null; persist(); }
    render();
    if (inSettings) drawSettings();
    toast(`"${p.name}" removed from the list. Files on disk are untouched; restore it in Settings.`);
  },
  'project-restore': async (b) => {
    await api('POST', '/api/projects/restore', { path: b.dataset.path });
    state.config = await api('GET', '/api/config');
    render();
    drawSettings();
    toast('Project restored.');
  },
  'req-fix': async (b) => {
    const pid = state.selected!;
    const { kind, arg } = b.dataset;
    if (kind === 'install') { send({ t: 'install', appId: arg! }); toast('Installing dependencies. Output is in the new tab.'); }
    else if (kind === 'service') { send({ t: 'startService', serviceId: arg! }); toast('Starting service...'); setTimeout(() => loadRequirements(pid, true), 4000); }
    else { toast((await api('POST', '/api/requirements/fix', { projectId: pid, kind, arg })).message); state.config = await api('GET', '/api/config'); }
    loadRequirements(pid, true);
  },
  // services
  'start-service': (_, { sid }) => send({ t: 'startService', serviceId: sid! }),
  'stop-service': (_, { sid }) => send({ t: 'stopService', serviceId: sid! }),
  'restart-service': (_, { sid }) => send({ t: 'restartService', serviceId: sid! }),
  'service-autostart': async (_, { sid }) => {
    const svc = state.config.services.find((s) => s.id === sid);
    if (!svc) return;
    state.config = await api('POST', '/api/services', { ...svc, autostart: !svc.autostart });
    render();
  },
  'copy-service': async (_, { sid }) => {
    const svc = state.config.services.find((s) => s.id === sid);
    if (!svc) return;
    const endpoint = serviceUrl(svc, location.href) || (svc.port ? `${location.hostname}:${svc.port}` : '');
    if (!endpoint) return;
    if (!navigator.clipboard) { prompt('Service address (Ctrl+C to copy)', endpoint); return; }
    await navigator.clipboard.writeText(endpoint);
    toast('Service address copied.');
  },
  'edit-service': (_, { sid }) => openServiceDialog(state.config.services.find((x) => x.id === sid)),
  'remove-service': async (_, { sid }) => {
    const svc = state.config.services.find((x) => x.id === sid);
    if (svc && await ask({ title: `Remove ${svc.name}?`, text: 'A running instance is stopped. The command and log paths are forgotten.', ok: 'Remove', danger: true })) {
      state.config = await api('POST', '/api/services/remove', { id: sid });
      render();
    }
  },
  'detect-xampp': async () => { state.config = await api('POST', '/api/services/detect-xampp', {}); render(); },
  'close-service': () => $<HTMLDialogElement>('#service-dialog').close(),
  log: (b) => openLog(b.dataset.file!),
  'log-refresh': () => loadLog(),
  'close-log': () => $<HTMLDialogElement>('#log-dialog').close(),
  docker: (b) => send({ t: 'docker', action: b.dataset.action as 'start' | 'stop' | 'restart', id: dataOf(b, 'cid')! }),
  'docker-logs': (b) => {
    const c = state.docker.containers.find((x) => x.ID === dataOf(b, 'cid'));
    if (c) openLog({ docker: c.ID, title: c.Names, sub: c.Image });
  },
  // databases
  'db-refresh': () => loadDb(true),
  'db-folder': () => api('POST', '/api/db/open-folder'),
  'db-backup': (b) => dbAction(`Backing up ${b.dataset.db}`, '/api/db/backup', { name: b.dataset.db }, (r) => toast(`Saved ${r.file}`)),
  'db-restore': async (b) => {
    const { db, file } = b.dataset;
    if (await ask({ title: `Restore ${db}?`, text: `From ${file}. The current database is backed up automatically first, so this can be undone.`, ok: 'Restore', danger: true })) {
      return dbAction(`Restoring ${db}`, '/api/db/restore', { file }, (r) => toast(r.safety ? `Restored. Previous state saved as ${r.safety}` : 'Restored.'));
    }
  },
  'db-delete': async (b) => {
    const { file } = b.dataset;
    if (await ask({ title: 'Delete this backup?', text: `${file} is removed from disk. This cannot be undone.`, ok: 'Delete', danger: true })) return dbAction('Deleting', '/api/db/delete-backup', { file });
  },
  'db-creds': async () => {
    const user = state.config.mysql?.user || 'root';
    const set = !!state.config.mysql?.hasPassword;
    const r = await ask({ title: 'MySQL credentials', text: 'Used for listing, backups and restores. Stored in data/, never sent to the browser.', ok: 'Save', fields: [
      { name: 'user', label: 'User', value: user },
      { name: 'password', label: 'Password', type: 'password', hint: set ? 'A password is saved. Leave empty to keep it.' : "Leave empty for XAMPP's default root account." },
      ...(set ? [{ name: 'clear', label: 'Remove the saved password', type: 'checkbox' as const }] : []),
    ] });
    if (!r) return;
    if (set && !r.password && !r.clear) {
      // The server replaces both at once, so keeping the password means sending nothing.
      if ((r.user.trim() || 'root') !== user) toast('To change the user, type the password too, or tick "Remove the saved password".', true);
      return;
    }
    await api('POST', '/api/db/credentials', { user: r.user, password: r.clear ? '' : r.password });
    state.config.mysql = { user: r.user.trim() || 'root', hasPassword: !r.clear && !!r.password };
    toast('MySQL credentials saved.');
    loadDb(true);
  },
  'backup-schedule-save': async () => {
    const f = form('#backup-form');
    await api('POST', '/api/db/schedule', { enabled: field(f, 'enabled').checked, everyHours: field(f, 'everyHours').value, keep: field(f, 'keep').value, beforePull: field(f, 'beforePull').checked });
    toast('Backup schedule saved.');
    loadDb(true);
  },
  // git
  'git-file': (b) => gitSelect({ file: b.dataset.file }),
  'git-commit-show': (b) => gitSelect({ commit: b.dataset.hash }),
  'git-refresh': () => loadGit(state.gitView!.projectId, { keep: true }),
  'git-remote': (b) => gitRun('/api/git/remote', { action: b.dataset.action }),
  'git-commit': () => gitCommit(),
  // env
  'env-file': (b) => { state.envView!.file = b.dataset.file!; state.envView!.editing = false; loadEnv(); },
  'env-reveal': () => { state.envView!.reveal = !state.envView!.reveal; drawEnv(); },
  'env-edit': () => { state.envView!.editing = true; drawEnv(); $('#env-text').focus(); },
  'env-cancel': () => cancelEnv(),
  'env-save': () => saveEnv(),
  // settings + accounts
  settings: () => openSettings(),
  'settings-go': (b) => settingsGo(b.dataset.section as Parameters<typeof settingsGo>[0], b.dataset.row),
  'set-theme': (b) => { applyTheme(b.dataset.theme as Parameters<typeof applyTheme>[0]); render(); drawSettings(); },
  copy: async (b) => {
    try { await navigator.clipboard.writeText(b.dataset.text!); toast('Copied.'); }
    catch { toast('Copying needs localhost or https. Select the address and copy it by hand.', true); }
  },
  'session-revoke-others': async () => {
    const others = state.settings.sessions.filter((x) => !x.current);
    if (!await ask({ title: `Sign out ${others.length} other device${others.length > 1 ? 's' : ''}?`, text: 'They have to sign in again. This device stays signed in.', ok: 'Sign out', danger: true })) return;
    for (const x of others) await api('POST', '/api/sessions/revoke', { id: x.id });
    await loadSettings();
  },
  'close-settings': () => $<HTMLDialogElement>('#settings').close(),
  logout: async () => { await api('POST', '/api/logout'); location.href = '/login.html'; },
  'resume-toggle': async () => { state.config = await api('POST', '/api/resume', { enabled: !state.config.resumeRunning }); render(); drawSettings(); },
  'remote-shell-toggle': async () => { state.config = await api('POST', '/api/remote-shell', { enabled: !state.config.allowRemoteShell }); render(); drawSettings(); },
  'autostart-toggle': async () => { await api('POST', '/api/autostart', { enabled: !state.me.autostart }); await loadSettings(); },
  shortcut: async () => toast(`Shortcut created: ${(await api('POST', '/api/shortcut')).path}`),
  'user-create': async () => {
    const f = form('#user-form');
    await api('POST', '/api/users/create', { username: field(f, 'username').value, password: field(f, 'password').value });
    f.reset();
    await loadSettings();
  },
  'user-delete': async (b) => {
    const { uid, name } = b.dataset;
    if (!await ask({ title: `Delete ${name}?`, text: 'The account is removed and every device it signed in on is signed out.', ok: 'Delete account', danger: true })) return;
    await api('POST', '/api/users/delete', { id: uid });
    await loadSettings();
  },
  'user-password': async (b) => {
    const { uid, name } = b.dataset;
    const own = Number(uid) === state.me.userId;
    const r = await ask({ title: `New password for ${name}`, text: 'Every device signed in with this account is signed out.', ok: 'Change password', fields: [
      ...(own ? [{ name: 'current', label: 'Current password', type: 'password' as const }] : []),
      { name: 'password', label: 'New password', type: 'password', min: 8, hint: 'At least 8 characters.' },
    ] });
    if (!r) return;
    await api('POST', '/api/users/password', { id: uid, password: r.password, current: r.current });
    toast('Password changed.');
    if (own) location.href = '/login.html'; else await loadSettings();
  },
  'mfa-start': async (b) => {
    const { uid, name } = b.dataset;
    const r = await api('POST', '/api/users/mfa/start', { id: uid });
    state.settings.mfa = { uid: uid!, name: name!, ...r };
    drawSettings();
    $('#mfa-code').focus();
  },
  'mfa-confirm': async () => {
    await api('POST', '/api/users/mfa/confirm', { id: state.settings.mfa!.uid, code: $<HTMLInputElement>('#mfa-code').value });
    state.settings.mfa = null;
    toast('Two-factor authentication is on.');
    await loadSettings();
  },
  'mfa-cancel': () => { state.settings.mfa = null; drawSettings(); },
  'mfa-disable': async (b) => {
    const { uid, name } = b.dataset;
    const r = await ask(state.me.local
      ? { title: `Turn off two-factor for ${name}?`, text: 'Signing in will only need the password.', ok: 'Turn off', danger: true }
      : { title: 'Turn off two-factor', text: 'Enter a current code from your authenticator app.', ok: 'Turn off', danger: true, fields: [{ name: 'code', label: 'Code', numeric: true, placeholder: '123456' }] });
    if (!r) return;
    await api('POST', '/api/users/mfa/disable', { id: uid, code: r.code || '' });
    await loadSettings();
  },
  'session-revoke': async (b) => { const { sid, current } = b.dataset; await api('POST', '/api/sessions/revoke', { id: sid }); if (current) location.href = '/login.html'; else await loadSettings(); },
};

document.addEventListener('click', async (e) => {
  const target = e.target as HTMLElement;
  const btn = target.closest<HTMLElement>('[data-act]');
  if (!btn || target.closest('a') || target.matches('input[type=checkbox]')) return;
  e.stopPropagation();
  const ids = { pid: dataOf(btn, 'pid'), aid: dataOf(btn, 'aid'), tid: dataOf(btn, 'tid'), sid: dataOf(btn, 'sid') };
  // On phones the sidebar is a drawer: picking something in it closes it.
  if (btn.closest('.sidebar') && ['home', 'select', 'focus', 'import', 'settings', 'edit-service'].includes(btn.dataset.act!)) document.body.classList.remove('nav-open');
  try { await actions[btn.dataset.act!]?.(btn, ids); } catch (err) { toast((err as Error).message, true); }
});

// Checkboxes: project settings ("start with Devdeck", "needs MySQL") and git file selection.
document.addEventListener('change', async (e) => {
  const el = e.target as HTMLInputElement;
  if (el.dataset.projAuto !== undefined) {
    const script = (el as unknown as HTMLSelectElement).value || null;
    await saveProject(state.selected, (p) => ({ ...p, apps: p.apps.map((a) => a.id === el.dataset.projAuto ? { ...a, autostart: script } : a) }));
    return;
  }
  if (el.dataset.projSetting || el.dataset.projService) {
    const p = state.config.projects.find((x) => x.id === state.selected);
    if (!p) return;
    const svc = el.dataset.projService;
    const patch = el.dataset.projSetting ? { [el.dataset.projSetting]: el.checked }
      : { services: el.checked ? [...new Set([...(p.services || []), svc!])] : (p.services || []).filter((id) => id !== svc) };
    await saveProject(p.id, (x) => ({ ...x, ...patch }));
    loadRequirements(p.id, true);
    return;
  }
  const v = state.gitView;
  if (!v?.data) return;
  if (el.id === 'git-all') v.unchecked = el.checked ? new Set() : new Set(v.data.files.map((f) => f.path));
  else if (el.dataset.check) {
    v.unchecked ??= new Set();
    if (el.checked) v.unchecked.delete(el.dataset.check); else v.unchecked.add(el.dataset.check);
  } else return;
  v.checked = new Set(v.data.files.map((f) => f.path).filter((p) => !v.unchecked!.has(p)));
  drawGit();
});

document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); openPalette(); }
  if (e.key === 'Escape') document.body.classList.remove('nav-open');
  // "/" jumps to the settings search.
  if (e.key === '/' && $<HTMLDialogElement>('#settings').open && !(e.target as HTMLElement).matches('input, textarea')) { e.preventDefault(); $('#settings-search').focus(); }
  // Rows, tabs and cards that are divs act like buttons from the keyboard too.
  const el = e.target as HTMLElement;
  if ((e.key === 'Enter' || e.key === ' ') && el.matches?.('[data-act][tabindex]:not(button, a, input)')) { e.preventDefault(); el.click(); }
  if ((e.target as HTMLElement).id === 'git-msg' && e.ctrlKey && e.key === 'Enter') gitCommit();
});

// ---------- forms and dialogs ----------
form('#import-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = new FormData(e.target as HTMLFormElement);
  const kind = String(f.get('kind'));
  const path = String(f.get('path')).trim().replace(/^"|"$/g, '');
  try {
    state.config = await api('POST', '/api/folders', { path, kind });
    $<HTMLDialogElement>('#import-dialog').close();
    const norm = (s: string) => s.replaceAll('/', '\\').replace(/\\+$/, '').toLowerCase();
    state.selected = kind === 'project' ? state.config.projects.find((p) => norm(p.path) === norm(path))?.id ?? state.selected : null;
    persist();
    render();
  } catch (err) { $('#import-error').textContent = (err as Error).message; }
});
$('#svc-template').addEventListener('change', (e) => applyServiceTemplate((e.target as HTMLSelectElement).value));
let serviceSaving = false;
form('#service-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (serviceSaving) return; // a second click (or Enter) would create the service twice
  const f = e.target as HTMLFormElement;
  const submit = f.querySelector<HTMLButtonElement>('[type=submit]')!;
  serviceSaving = submit.disabled = true;
  try {
    state.config = await api('POST', '/api/services', { ...Object.fromEntries(new FormData(f)), autostart: field(f, 'autostart').checked });
    $<HTMLDialogElement>('#service-dialog').close();
    state.selected = SERVICES;
    persist();
    render();
  } catch (err) { $('#service-error').textContent = (err as Error).message; }
  finally { serviceSaving = submit.disabled = false; }
});
$('#log-dialog').addEventListener('close', stopLogFollow);
initAsk();
$('#palette-input').addEventListener('input', filterPalette);
$('#settings-search').addEventListener('input', () => drawSettings());
$('#settings-search').addEventListener('keydown', settingsSearchKey);
$('#palette-input').addEventListener('keydown', paletteKey);
$('#palette-list').addEventListener('click', (e) => {
  const el = (e.target as HTMLElement).closest<HTMLElement>('[data-index]');
  if (el) runPalette(Number(el.dataset.index));
});
$('#palette').addEventListener('click', (e) => { if ((e.target as HTMLElement).id === 'palette') $<HTMLDialogElement>('#palette').close(); });
$('#search').addEventListener('input', (e) => { state.query = (e.target as HTMLInputElement).value; render(); });
$('#page').addEventListener('pointermove', chartHover);
$('#page').addEventListener('pointerleave', chartHover);
new ResizeObserver(queueFit).observe($('#stage'));
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => applyTheme());

// Live uptime counters, without re-rendering anything.
setInterval(() => {
  const now = Date.now();
  for (const el of document.querySelectorAll<HTMLElement>('[data-since]')) el.textContent = fmtDur(now - Number(el.dataset.since));
}, 1000);

// ---------- boot ----------
// Load the mono font before xterm measures cell size, otherwise columns come out wrong.
await document.fonts.load('13px "Geist Mono Variable"').catch(() => {});
applyTheme();
renderNotify();
async function boot() {
  try {
    state.me = await api('GET', '/api/me');
    document.body.classList.toggle('remote', !state.me.local);
    $('#logout-btn').hidden = !state.me.user;
    state.config = await api('GET', '/api/config');
  } catch (err) {
    if ((err as { status?: number }).status === 401) return; // already redirecting to login
    const page = $('#page');
    page.classList.add('visible');
    delete page.dataset.view;
    page.innerHTML = `<div class="page-inner">${emptyState('ph-plugs', "Can't reach Devdeck", esc((err as Error).message), '<button class="btn btn-primary" id="boot-retry"><i class="ph ph-arrow-clockwise"></i>Retry</button>')}</div>`;
    $('#boot-retry').onclick = boot;
    return;
  }
  state.history = await api<History>('GET', '/api/stats/history').catch(() => state.history);
  render();
  connect(onMessage);
}
await boot();

// The mobile menu is modal: while it is open the page behind it can't be tabbed into. Only on narrow screens.
const narrow = matchMedia('(max-width: 760px)');
const syncInert = () => { $('.main').inert = narrow.matches && document.body.classList.contains('nav-open'); };
new MutationObserver(syncInert).observe(document.body, { attributes: true, attributeFilter: ['class'] });
narrow.addEventListener('change', syncInert);
syncInert();
