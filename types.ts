// Shapes shared by the server and the browser. Type-only: imported with `import type`, erased at runtime.

export type PackageManager = 'npm' | 'pnpm' | 'yarn' | 'bun' | 'composer';
export type InstallState = 'ok' | 'missing' | 'stale';

export interface App {
  id: string;
  name: string;
  path: string;
  pm: PackageManager;
  kind?: 'php';
  scripts: string[];
  cmds: Record<string, string>;
  stack: string[];
  version: string | null;
  install?: InstallState;
  autostart: string | null;
}

export interface Project {
  id: string;
  name: string;
  path: string;
  branch: string | null;
  icon: string | null;
  envFiles: string[];
  db: string | null;
  apps: App[];
  url?: string;
  hidden?: boolean;
  services?: string[];
  bootStart?: boolean;
  /** Manual folder that is currently unreachable; its settings are kept until it returns. */
  missing?: boolean;
  /** Requirement ids (Requirement.id, full) the user chose to ignore. */
  skippedReqs?: string[];
}

export interface Service {
  id: string;
  name: string;
  cmd: string;
  stopCmd: string;
  cwd: string;
  port: number | null;
  url: string;
  logs: string[];
  autostart: boolean;
}

export interface BackupSchedule {
  enabled: boolean;
  everyHours: number;
  keep: number;
  beforePull: boolean;
  lastRun?: number;
  lastResult?: string[];
}

export interface Config {
  roots: string[];
  manual: string[];
  /** Absolute project folders the user removed; scans skip them. */
  excluded: string[];
  projects: Project[];
  services: Service[];
  mysql: { user: string; password: string };
  backup?: BackupSchedule;
  /** Bring back, after a restart, the scripts that were running (and not stopped by hand). */
  resumeRunning?: boolean;
  /** Let sessions from other PCs open shells, type into them, edit services and use phpMyAdmin. Off unless the host PC turns it on. */
  allowRemoteShell?: boolean;
  /** Auto-detected services the user removed; startup must not re-add them. */
  removedServices?: string[];
  /** HTTPS: paths to a PEM certificate and key, set by hand in config.json. Without it Devdeck speaks plain HTTP. */
  tls?: { cert: string; key: string };
  resume?: { appId: string; script: string }[];
  /** Push webhook: one HMAC secret per project id (GitHub style), and an optional URL told how every deploy ended. */
  deploy?: { secrets: Record<string, string>; notifyUrl?: string; build?: Record<string, string> };
}

export interface Deployment {
  id: number;
  project: string;
  trigger: 'manual' | 'webhook' | 'rollback';
  from: string | null;
  to: string | null;
  status: 'running' | 'ok' | 'failed';
  log: string;
  started: number;
  ended: number | null;
  /** Cancel was asked for and the deploy is still winding down. */
  stopping?: boolean;
}

/** What the browser gets: no secrets. */
export interface PublicConfig extends Omit<Config, 'mysql' | 'deploy'> {
  /** Projects with a webhook secret, and whether a notification URL is set. The secrets themselves never leave the host PC. */
  deploy: { hooks: string[]; notify: boolean; build: Record<string, string> };
  mysql: { user: string; hasPassword: boolean };
}

export interface TermMeta {
  id: string;
  projectId: string;
  title: string;
  status: 'running' | 'exited';
  code: number | null;
  port: number | null;
  killed: boolean;
  appId?: string;
  serviceId?: string;
  script?: string | null;
  startedAt?: number;
  endedAt?: number | null;
  conflict?: number | null;
}

export interface PortOwner { pid: number; name?: string | null; startedAt?: number | null; foreign?: boolean /** a service owns this port in config, but another program listens on it */ }
/** port -> process listening on it, or false */
export type Health = Record<string, PortOwner | false>;
export interface Stat { cpu: number | null; mem: number }
/** 't<termId>' | 'p<port>' -> usage */
export type Stats = Record<string, Stat>;
/** Whole PC: CPU % and memory in bytes. */
export interface Machine { cpu: number | null; memUsed: number; memTotal: number; uptime: number }
/** One sample every 5 s, kept for an hour. */
export interface Sample { at: number; cpu: number | null; mem: number }
export interface History { machine: (Sample & { memTotal: number })[]; series: Record<string, Sample[]>; labels: Record<string, string> }

export interface GitSummary { branch: string | null; upstream: string | null; ahead: number; behind: number; changed: number }

export interface DockerContainer { ID: string; Names: string; Image: string; State: string; Status: string; Ports: string; Compose: string | null }
export interface DockerState { available: boolean; running: boolean; containers: DockerContainer[] }

export interface Me {
  local: boolean;
  user: string | null;
  userId: number | null;
  hasUsers: boolean;
  /** The server speaks HTTPS (config.json "tls"). */
  https?: boolean;
  mfa: boolean | null;
  urls: string[];
  hostname: string;
  autostart: boolean | null;
}

export interface UserRow { id: number; username: string; totp_enabled: boolean; created_at: number; last_login: number | null }
export interface SessionRow { id: string; created_at: number; last_seen: number; ip: string | null; agent: string | null; username?: string; current?: boolean }

export interface GitFile { path: string; x: string; y: string; staged: boolean; untracked: boolean; from?: string }
export interface GitCommit { hash: string; short: string; author: string; at: number; refs: string; subject: string }
export interface GitStatus { branch: string | null; upstream: string | null; ahead: number; behind: number; files: GitFile[] }

export interface Requirement {
  id: string;
  label: string;
  status: 'ok' | 'warn' | 'fail' | 'unknown';
  detail: string;
  /** User chose to ignore it: status is 'unknown', it counts as neither fail nor warn. */
  skipped?: boolean;
  fix?: { kind: 'install' | 'service' | 'env' | 'db'; arg: string; label: string };
}

export interface DbInfo { name: string; size: number; tables: number; system: boolean }
export interface BackupFile { file: string; name: string; stamp: string; preRestore: boolean; kind: string; size: number; at: number }

/** Server -> browser over the WebSocket. */
export type ServerMsg =
  | { t: 'error'; message: string }
  | { t: 'init'; terms: (TermMeta & { buf: string })[]; health: Health; git: Record<string, GitSummary>; docker: DockerState; stats: Stats; machine: Machine | null }
  | { t: 'output'; id: string; data: string }
  | { t: 'term'; term: TermMeta }
  | { t: 'closed'; id: string }
  | { t: 'health'; health: Health }
  | { t: 'git'; git: Record<string, GitSummary> }
  | { t: 'docker'; docker: DockerState }
  | { t: 'stats'; stats: Stats; machine: Machine; at: number }
  | { t: 'config' }
  | { t: 'deploy'; projectId: string };

/** Browser -> server over the WebSocket. */
export type ClientMsg =
  | { t: 'spawn'; appId: string; script: string | null }
  | { t: 'input'; id: string; data: string }
  | { t: 'resize'; id: string; cols: number; rows: number }
  | { t: 'kill' | 'restart' | 'close'; id: string }
  | { t: 'startAll' | 'stopAll'; projectId: string }
  | { t: 'startService' | 'stopService' | 'restartService'; serviceId: string }
  | { t: 'install'; appId: string }
  | { t: 'killPid'; pid: number }
  | { t: 'docker'; action: 'start' | 'stop' | 'restart'; id: string };
