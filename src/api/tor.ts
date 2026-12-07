/**
 * Sites on the Tor network. Tor runs on this machine (tor.service) and publishes one onion service per site; Caddy
 * serves the site on 127.0.0.1 only, so the site cannot be reached, or linked to this server, from its public IP.
 *
 *   visitor ──Tor──▶ <56 chars>.onion:80 ──tor.service──▶ 127.0.0.1:<port> ──Caddy──▶ the site
 *
 * The plugin keeps its onion services in a file of its own, /etc/tor/ervisio-caddy.torrc, which /etc/tor/torrc
 * includes (one `%include` line, added the first time). Each service has its own folder in /var/lib/tor, where Tor
 * keeps the service's keys and writes its address (`hostname`). Tor never deletes that folder: the keys, and with
 * them the address, survive when a site is deleted.
 *
 *   const st = await detectTor();
 *   const { host } = await createOnion(pickPort(used));   // writes the files, checks them, (re)loads Tor
 *   await removeOnion(port);
 */
import { getSdk } from '../sdk';
import { ONION_HOST } from './caddyfile';
import type { Instance } from './instances';
import { classify, run } from './run';
import { resource } from './store';
import { HS_DIR, OWN, TORRC, hasInclude, parseOwn, renderOwn, torOutput, withInclude, type OnionService } from './torrc';

export * from './torrc';

export interface TorState {
  installed: boolean;
  version: string;
  service: { loaded: boolean; active: boolean; enabled: boolean };
  /** /etc/tor/torrc, or null when it does not exist. */
  torrc: string | null;
  /** torrc already includes the plugin's file. */
  included: boolean;
  /** The plugin's file, or null when it does not exist. */
  own: string | null;
  services: OnionService[];
}

export type TorFailure = 'missing' | 'write' | 'verify' | 'start' | 'hostname';

export class TorError extends Error {
  stage: TorFailure;
  output: string;
  constructor(stage: TorFailure, output = '') {
    super(output || stage);
    this.name = 'TorError';
    this.stage = stage;
    this.output = output;
  }
}

const newId = () => {
  const a = new Uint8Array(8);
  crypto.getRandomValues(a);
  return [...a].map((b) => 'abcdefghijklmnopqrstuvwxyz0123456789'[b % 36]).join('');
};

/* ---------- reading ---------- */

async function readOrNull(path: string): Promise<string | null> {
  try {
    return await getSdk().files.read(path);
  } catch (e) {
    if (classify(e).kind === 'missing' || /no such file|not found/i.test(String((e as Error)?.message))) return null;
    throw e;
  }
}

const prop = (out: string, name: string) => out.match(new RegExp(`^${name}=(.*)$`, 'm'))?.[1].trim() ?? '';

export async function detectTor(): Promise<TorState> {
  let version = '';
  let installed = false;
  try {
    const r = await run('tor-version');
    installed = r.exitCode === 0;
    version = r.stdout.match(/Tor version ([0-9][0-9.]*[0-9])/)?.[1] ?? '';
  } catch {
    installed = false;
  }
  const service = { loaded: false, active: false, enabled: false };
  try {
    const out = (await run('tor-show')).stdout;
    service.loaded = prop(out, 'LoadState') === 'loaded';
    service.active = prop(out, 'ActiveState') === 'active';
    service.enabled = prop(out, 'UnitFileState') === 'enabled';
  } catch {
    /* no systemd unit */
  }
  if (!installed) return { installed, version, service, torrc: null, included: false, own: null, services: [] };
  const [torrc, own] = await Promise.all([readOrNull(TORRC), readOrNull(OWN)]);
  return { installed, version, service, torrc, included: !!torrc && hasInclude(torrc), own, services: own ? parseOwn(own) : [] };
}

/** Tor on this machine, shared by every Caddy. */
export const tor = resource(detectTor);

/** Tor runs on the host: it reaches Caddy on 127.0.0.1 only when Caddy is the system service or uses the host network. */
export const torReaches = (inst: Instance): boolean => inst.kind === 'system' || !!inst.container?.networks.includes('host');

/* ---------- changing ---------- */

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Writes the plugin's file (and the include, the first time), checks the whole config and reloads Tor. `start`: start
 * (and enable) Tor when it is not running; otherwise a stopped Tor stays stopped and reads the file when it starts.
 */
async function writeAndLoad(st: TorState, services: OnionService[], start: boolean): Promise<void> {
  const files = getSdk().files;
  const restore = async () => {
    if (st.own !== null) await files.write(OWN, st.own).catch(() => {});
    else await files.remove(OWN).catch(() => {});
    if (!st.included) {
      if (st.torrc !== null) await files.write(TORRC, st.torrc).catch(() => {});
      else await files.remove(TORRC).catch(() => {});
    }
  };
  try {
    await files.write(OWN, renderOwn(services));
    if (!st.included) await files.write(TORRC, withInclude(st.torrc ?? ''));
  } catch (e) {
    await restore();
    throw new TorError('write', classify(e).message);
  }
  // Any failure from here on (also a refused unlock) puts the old files back.
  let v;
  try {
    v = await run('tor-verify');
  } catch (e) {
    await restore();
    throw e;
  }
  if (v.exitCode !== 0) {
    await restore();
    throw new TorError('verify', torOutput(v.stdout + '\n' + v.stderr));
  }
  if (!st.service.active && !start) return;
  let r;
  try {
    r = st.service.active ? await run('tor-service', ['reload']) : await run('tor-enable');
  } catch (e) {
    await restore();
    throw e;
  }
  if (r.exitCode !== 0) {
    await restore();
    if (st.service.active) await run('tor-service', ['reload']).catch(() => {});
    throw new TorError('start', (r.stderr || r.stdout).trim().slice(0, 600));
  }
}

/** Reads the .onion address Tor wrote for a service, waiting for Tor to create it (up to ~20 s). */
export async function onionHostname(svc: OnionService, tries = 20): Promise<string> {
  for (let i = 0; i < tries; i++) {
    const r = await run('onion-hostname', [`${svc.dir}/hostname`]).catch(() => null);
    const host = r?.exitCode === 0 ? r.stdout.trim() : '';
    if (ONION_HOST.test(host)) return host;
    await sleep(1000);
  }
  throw new TorError('hostname');
}

/** Adds an onion service that sends port 80 to 127.0.0.1:<port> and returns its address. */
export async function createOnion(port: number): Promise<{ service: OnionService; host: string }> {
  const st = await detectTor();
  if (!st.installed) throw new TorError('missing');
  const service: OnionService = { id: newId(), dir: '', virtualPort: 80, port };
  service.dir = HS_DIR + service.id;
  await writeAndLoad(st, [...st.services.filter((s) => s.port !== port), service], true);
  try {
    const host = await onionHostname(service);
    return { service, host };
  } catch (e) {
    await writeAndLoad(await detectTor(), st.services, false).catch(() => {});
    throw e;
  } finally {
    void tor.refresh();
  }
}

/** Removes the onion service that forwards to `port` (its keys stay in /var/lib/tor). */
export async function removeOnion(port: number): Promise<boolean> {
  const st = await detectTor();
  if (!st.services.some((s) => s.port === port)) return false;
  try {
    await writeAndLoad(st, st.services.filter((s) => s.port !== port), false);
    return true;
  } finally {
    void tor.refresh();
  }
}
