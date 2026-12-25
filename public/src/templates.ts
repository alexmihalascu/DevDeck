// Database services run in Docker: each template fills the "Add service" form. Ports bind to 127.0.0.1 only; data lives in a named volume.
export interface ServiceTemplate { label: string; name: string; container: string; port: number; cmd: (pw: string) => string; url: (pw: string) => string }

export const SERVICE_TEMPLATES: Record<string, ServiceTemplate> = {
  postgres: {
    label: 'PostgreSQL 16', name: 'PostgreSQL', container: 'devdeck-postgres', port: 5432,
    cmd: (pw) => `docker run --rm --name devdeck-postgres -e POSTGRES_PASSWORD=${pw} -p 127.0.0.1:5432:5432 -v devdeck-postgres:/var/lib/postgresql/data postgres:16`,
    url: (pw) => `postgresql://postgres:${pw}@localhost:5432/postgres`,
  },
  redis: {
    label: 'Redis 7', name: 'Redis', container: 'devdeck-redis', port: 6379,
    cmd: (pw) => `docker run --rm --name devdeck-redis -p 127.0.0.1:6379:6379 -v devdeck-redis:/data redis:7 redis-server --appendonly yes --requirepass ${pw}`,
    url: (pw) => `redis://:${pw}@localhost:6379`,
  },
  mariadb: {
    label: 'MariaDB 11 (port 3307, XAMPP keeps 3306)', name: 'MariaDB', container: 'devdeck-mariadb', port: 3307,
    cmd: (pw) => `docker run --rm --name devdeck-mariadb -e MARIADB_ROOT_PASSWORD=${pw} -p 127.0.0.1:3307:3306 -v devdeck-mariadb:/var/lib/mysql mariadb:11`,
    url: (pw) => `mysql://root:${pw}@localhost:3307`,
  },
  mongo: {
    label: 'MongoDB 7', name: 'MongoDB', container: 'devdeck-mongo', port: 27017,
    cmd: (pw) => `docker run --rm --name devdeck-mongo -e MONGO_INITDB_ROOT_USERNAME=root -e MONGO_INITDB_ROOT_PASSWORD=${pw} -p 127.0.0.1:27017:27017 -v devdeck-mongo:/data/db mongo:7`,
    url: (pw) => `mongodb://root:${pw}@localhost:27017`,
  },
};

/** Letters and digits only, so the password is safe in a PowerShell or sh command line. 32 symbols divide 256 evenly: no bias. */
export const newPassword = () => Array.from(crypto.getRandomValues(new Uint8Array(18)), (b) => 'abcdefghijkmnpqrstuvwxyz23456789'[b % 32]).join('');

/** The form values for a template. */
export function fillTemplate(key: string, pw = newPassword()) {
  const t = SERVICE_TEMPLATES[key];
  if (!t) return null;
  return { name: t.name, cmd: t.cmd(pw), stopCmd: `docker stop ${t.container}`, port: String(t.port), hint: `Connection: ${t.url(pw)}. If the ${t.container} volume already exists, it keeps its old password, not this one.` };
}
