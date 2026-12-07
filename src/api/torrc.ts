/**
 * The plain-text parts of the Tor integration (no SDK): the plugin's own torrc file, the include line in
 * /etc/tor/torrc, free ports and Tor's error output. See tor.ts for how they are used.
 */

export const TORRC = '/etc/tor/torrc';
export const OWN = '/etc/tor/ervisio-caddy.torrc';
export const INCLUDE = `%include ${OWN}`;
/** Folder of a service's keys: HS_DIR + id. Tor creates it (0700, owned by Tor's user) when it loads the config. */
export const HS_DIR = '/var/lib/tor/ervisio-caddy-';

export interface OnionService {
  /** [a-z0-9]{1,32}: the folder is HS_DIR + id ('' for a service the plugin did not create). */
  id: string;
  dir: string;
  /** The port of the .onion address (80). */
  virtualPort: number;
  /** Where Tor sends the traffic: 127.0.0.1:<port>, where Caddy listens. */
  port: number;
}

/* ---------- the plugin's torrc ---------- */

const HEADER = [
  '# Onion services of the Caddy plugin for Ervisio. Change them from Caddy › Sites: Ervisio rewrites this file.',
  '# Each one sends port 80 of its .onion address to Caddy, which listens on 127.0.0.1 only.',
];

/** The services of the plugin's file (HiddenServiceDir lines with the HiddenServicePort lines after them). */
export function parseOwn(text: string): OnionService[] {
  const out: OnionService[] = [];
  let cur: OnionService | null = null;
  for (const raw of text.replace(/\r\n?/g, '\n').split('\n')) {
    const l = raw.trim();
    if (!l || l.startsWith('#')) continue;
    const [key, ...rest] = l.split(/\s+/);
    if (/^HiddenServiceDir$/i.test(key)) {
      const dir = rest.join(' ').replace(/\/+$/, '');
      // A service someone added by hand keeps its folder (and id ''), so that rewriting the file keeps it too.
      const id = dir.startsWith(HS_DIR) ? dir.slice(HS_DIR.length) : '';
      cur = dir ? { id: /^[a-z0-9]{1,32}$/.test(id) ? id : '', dir, virtualPort: 0, port: 0 } : null;
      if (cur) out.push(cur);
    } else if (/^HiddenServicePort$/i.test(key) && cur && !cur.port) {
      const m = rest.join(' ').match(/^(\d{1,5})(?:\s+(?:127\.0\.0\.1|localhost):(\d{1,5}))?$/);
      if (m) {
        cur.virtualPort = +m[1];
        cur.port = +(m[2] ?? m[1]);
      }
    }
  }
  return out.filter((s) => s.port > 0);
}

export function renderOwn(services: OnionService[]): string {
  const body = services.map((s) => `HiddenServiceDir ${s.dir}\nHiddenServicePort ${s.virtualPort} 127.0.0.1:${s.port}`);
  return [...HEADER, ...body.flatMap((b) => ['', b])].join('\n') + '\n';
}

export const hasInclude = (torrc: string): boolean =>
  torrc.split('\n').some((l) => l.trim().replace(/\s+/g, ' ') === INCLUDE);

/** torrc with the `%include` line of the plugin's file at the end. */
export function withInclude(torrc: string): string {
  if (hasInclude(torrc)) return torrc;
  const t = torrc.replace(/\s+$/, '');
  return `${t}${t ? '\n\n' : ''}# Onion services of the Caddy plugin for Ervisio\n${INCLUDE}\n`;
}

/* ---------- ports ---------- */

/** Ports that something listens on, from `ss -ltnH`. */
export function listeningPorts(ss: string): Set<number> {
  const out = new Set<number>();
  for (const l of ss.split('\n')) {
    const m = l.trim().split(/\s+/)[3]?.match(/:(\d+)$/);
    if (m) out.add(+m[1]);
  }
  return out;
}

/** The first free port from 18080 on (Caddy will listen there on 127.0.0.1). */
export function pickPort(used: Set<number>, from = 18080): number {
  let p = from;
  while (used.has(p) && p < 65535) p++;
  return p;
}

/** Tor's `[warn]`/`[err]` lines, without the notices. */
export function torOutput(out: string): string {
  const lines = out.split('\n').map((l) => l.trim()).filter(Boolean);
  const bad = lines.filter((l) => /\[(warn|err)\]/i.test(l)).map((l) => l.replace(/^.*?\[(warn|err)\]\s*/i, ''));
  return (bad.length ? bad : lines.slice(-3)).slice(-4).join('\n').slice(0, 800);
}
