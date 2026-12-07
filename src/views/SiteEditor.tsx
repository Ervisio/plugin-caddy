import { PathInput } from '@ervisio/plugin-sdk/paths';
import { useEffect, useMemo, useState } from 'react';
import bcrypt from 'bcryptjs';
import { apply } from '../api/actions';
import {
  OFF, addDirective, addSite, boundToLoopback, dropOnionLocation, emptyForm, formOf, generateSite, isOnionSite, lineMarks, logFileFor,
  onionLocation, onionLocationOf, removeSite, replaceSite, setSiteEnabled, siteOnion, withOnionBind, type SiteForm,
} from '../api/caddyfile';
import { listContainers } from '../api/docker';
import { run, errorText } from '../api/run';
import { detection, useCurrent, type Config, type SiteRef } from '../api/state';
import { resource } from '../api/store';
import { TorError, createOnion, listeningPorts, pickPort, removeOnion, tor, torReaches, type TorState } from '../api/tor';
import { t } from '../i18n';
import { Button, ConfirmDialog, Icon, IconButton, Input, Switch, toast } from '../kit';
import { go, openInCaddyfile, siteKey } from '../shell/nav';
import { displayAddress } from '../ui/format';
import { KIND_ICON } from '../ui/icons';
import type { Instance } from '../api/instances';

type Kind = Exclude<SiteForm['kind'], 'custom'>;
const KINDS: Kind[] = ['proxy', 'static', 'php', 'redirect'];

interface Suggestion {
  value: string;
  label: string;
  hint: string;
  icon: string;
}

/** Where a reverse proxy can send traffic: containers Caddy can reach, and ports open on this machine. */
const suggestions = new Map<string, ReturnType<typeof resource<Suggestion[]>>>();
function suggestionsFor(key: string, docker: boolean, networks: string[], dockerOk: boolean) {
  let r = suggestions.get(key);
  if (!r) {
    r = resource(async () => {
      const out: Suggestion[] = [];
      const seen = new Set<string>();
      const add = (s: Suggestion) => {
        if (!seen.has(s.value)) {
          seen.add(s.value);
          out.push(s);
        }
      };
      try {
        for (const c of dockerOk ? await listContainers() : []) {
          if (c.State !== 'running') continue;
          const name = c.Names[0]?.replace(/^\//, '') ?? '';
          if (docker) {
            const nets = Object.keys(c.NetworkSettings?.Networks ?? {});
            if (!nets.some((n) => networks.includes(n))) continue;
            for (const p of c.Ports.filter((p) => p.Type === 'tcp')) add({ value: `${name}:${p.PrivatePort}`, label: name, hint: t('editor.sugContainer', { port: p.PrivatePort }), icon: 'box' });
          } else {
            for (const p of c.Ports.filter((p) => p.Type === 'tcp' && p.PublicPort)) add({ value: `localhost:${p.PublicPort}`, label: name, hint: t('editor.sugPublished', { port: p.PublicPort! }), icon: 'box' });
          }
        }
      } catch {
        /* no Docker, or not allowed */
      }
      if (!docker) {
        try {
          const r = await run('ports');
          for (const l of r.stdout.split('\n')) {
            const m = l.trim().split(/\s+/)[3]?.match(/^(?:\[?([^\]]*)\]?):(\d+)$/);
            if (!m) continue;
            const port = +m[2];
            if ([22, 53, 80, 443, 2019, 25, 631].includes(port)) continue;
            add({ value: `localhost:${port}`, label: `localhost:${port}`, hint: t('editor.sugPort'), icon: 'server' });
          }
        } catch {
          /* ss missing */
        }
      }
      return out;
    });
    suggestions.set(key, r);
  }
  return r;
}

const ADDR = /^(https?:\/\/)?(\*\.)?[A-Za-z0-9.-]*[A-Za-z0-9](:\d{1,5})?$|^:\d{1,5}$/;

function problems(f: SiteForm, wantPassword: string, hadHash: boolean, newOnion: boolean): Record<string, string> {
  const e: Record<string, string> = {};
  if (newOnion) {
    /* Tor gives the address when the site is saved */
  } else if (!f.addresses.length) e.addresses = t('editor.e.addresses');
  else if (f.addresses.some((a) => !ADDR.test(a))) e.addresses = t('editor.e.address');
  if (f.kind === 'proxy' && !f.target.trim()) e.target = t('editor.e.target');
  if ((f.kind === 'static' || f.kind === 'php') && !f.root.startsWith('/')) e.root = t('editor.e.root');
  if (f.kind === 'php' && !f.target.trim()) e.target = t('editor.e.fpm');
  if (f.kind === 'redirect' && !/^(https?:\/\/|\/)/.test(f.redirectTo)) e.redirect = t('editor.e.redirect');
  if (f.options.auth) {
    if (!/^[A-Za-z0-9._-]+$/.test(f.options.auth.user)) e.user = t('editor.e.user');
    if ((!hadHash || wantPassword) && wantPassword.length < 8) e.password = t('editor.e.password');
  }
  return e;
}

/** Ports in use: listening on this machine, forwarded by Tor, or written in a site address. */
async function usedPorts(cfg: Config, st: TorState | undefined): Promise<Set<number>> {
  const used = new Set<number>();
  const ss = await run('ports').catch(() => null);
  if (ss) for (const p of listeningPorts(ss.stdout)) used.add(p);
  for (const s of st?.services ?? []) used.add(s.port);
  for (const s of cfg.sites) for (const a of s.addresses) {
    const m = a.match(/:(\d{1,5})$/);
    if (m) used.add(+m[1]);
  }
  return used;
}

/** The form of a new Tor site copied from a web site: same handler and options, its own address and log. */
function mirrorForm(m: SiteRef): SiteForm {
  const f = formOf(m);
  return { ...f, addresses: [], options: { ...f.options, logFile: '' } };
}

/**
 * The site editor. `site` = the site to edit, null for a new one; `tor` = a new site starts on Tor; `mirror` = a new
 * Tor site that copies this web site (and can announce itself on it with Onion-Location).
 */
export function SiteEditor({ site, onClose, tor: startOnTor, mirror }: { site: SiteRef | null; onClose(): void; tor?: boolean; mirror?: SiteRef }) {
  const { inst, data } = useCurrent()!;
  const cfg = data.config.use().data!;
  const presented = data.presented.use().data;
  const [form, setForm] = useState<SiteForm>(() => (site ? formOf(site) : mirror ? mirrorForm(mirror) : emptyForm()));
  const [onTor, setOnTor] = useState(!site && (!!startOnTor || !!mirror));
  const [announce, setAnnounce] = useState(!!mirror && mirror.editable && !onionLocationOf(mirror));
  const torSt = tor.use();
  const onion = site ? siteOnion(site) : null;
  const newOnion = !site && onTor;
  const [addr, setAddr] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [touched, setTouched] = useState(false);
  const det = detection.use().data;
  const sug = suggestionsFor(inst.key, inst.kind === 'docker', inst.container?.networks ?? [], inst.kind === 'docker' || !!det?.docker.direct);
  const sugs = sug.use();
  const [sugOpen, setSugOpen] = useState(false);

  useEffect(() => {
    if (form.kind === 'proxy') void sug.ensure(60_000);
  }, [form.kind]);
  useEffect(() => {
    if (newOnion || (site && !isOnionSite(site))) void tor.ensure(30_000);
  }, [newOnion]);

  const file = site?.file ?? cfg.main;
  const text = cfg.files[file] ?? '';
  const custom = site?.kind === 'custom';
  const set = (p: Partial<SiteForm>) => {
    setTouched(true);
    setForm((f) => ({ ...f, ...p }));
  };
  const setOpt = (p: Partial<SiteForm['options']>) => {
    setTouched(true);
    setForm((f) => ({ ...f, options: { ...f.options, ...p } }));
  };

  const errs = problems(form, password, !!form.options.auth?.hash, newOnion);
  const torBlock = newOnion ? torBlocker(inst, torSt.data) : null;
  const block = useMemo(() => {
    if (!newOnion) return generateSite(form, site ?? undefined);
    return withOnionBind(generateSite({ ...form, addresses: ['http://<…>.onion:<port>'] }));
  }, [form, site, newOnion]);
  const original = site ? text.split('\n').slice(site.start, site.end + 1).map((l) => (l.startsWith(OFF) ? l.slice(OFF.length) : l)).join('\n') : '';
  const marks = useMemo(() => lineMarks(original, block), [original, block]);
  const changed = !site || marks.some(Boolean) || original.split('\n').length !== block.split('\n').length;

  const name = site?.addresses[0]?.replace(/^https?:\/\//, '').replace(/:\d+$/, '');
  const cert = name ? presented?.[name] : undefined;
  const certDays = cert ? Math.floor((cert.notAfter - Date.now()) / 86400e3) : null;

  const commit = async (next: string | Record<string, string>, what: 'save' | 'off' | 'on' | 'delete'): Promise<boolean> => {
    setBusy(what);
    setError('');
    try {
      const r = await apply(inst, cfg, typeof next === 'string' ? { [file]: next } : next);
      if (r.ok) {
        toast.ok(t(`editor.done.${what}`), r.notRunning ? t('editor.notRunning') : t('shell.reloadedText'));
        onClose();
        return true;
      }
      setError(t(`editor.fail.${r.stage}`, { output: r.output }));
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
    }
    return false;
  };

  /** Deleting a Tor site also removes its onion service and the Onion-Location lines that point to it. */
  const remove = async () => {
    const next: Record<string, string> = { [file]: removeSite(text, site!) };
    if (onion) {
      for (const [p, body] of Object.entries(cfg.files)) {
        const cur = next[p] ?? body;
        const dropped = dropOnionLocation(cur, onion.host);
        if (dropped !== cur) next[p] = dropped;
      }
    }
    if (!(await commit(next, 'delete')) || !onion) return;
    try {
      if (await removeOnion(onion.port)) toast.ok(t('tor.removed'), t('tor.removedText'));
    } catch (e) {
      toast.err(t('tor.removeFailed'), e instanceof TorError ? t(`tor.fail.${e.stage}`, { output: e.output }) : errorText(e));
    }
  };

  /** A new Tor site: Tor creates the onion service and its address first, then Caddy gets the site. */
  const saveOnion = async (f: SiteForm) => {
    setBusy('save');
    setError('');
    let port = 0;
    try {
      port = pickPort(await usedPorts(cfg, torSt.data));
      const { host } = await createOnion(port);
      f = { ...f, addresses: [`http://${host}:${port}`] };
      if (f.options.accessLog && !f.options.logFile) f = { ...f, options: { ...f.options, logFile: logFileFor([host]) } };
      const next: Record<string, string> = {};
      if (mirror && announce) next[mirror.file] = addDirective(cfg.files[mirror.file] ?? '', mirror, onionLocation(host));
      next[cfg.main] = addSite(next[cfg.main] ?? cfg.files[cfg.main] ?? '', withOnionBind(generateSite(f)));
      const r = await apply(inst, cfg, next);
      if (r.ok) {
        toast.ok(t('tor.created'), `http://${host}`);
        go('sites', { site: siteKey({ file: cfg.main, addresses: f.addresses }) });
        return;
      }
      setError(t(`editor.fail.${r.stage}`, { output: r.output }));
      await removeOnion(port).catch(() => {});
    } catch (e) {
      setError(e instanceof TorError ? t(`tor.fail.${e.stage}`, { output: e.output }) : errorText(e));
      if (port && !(e instanceof TorError)) await removeOnion(port).catch(() => {});
    } finally {
      setBusy(null);
    }
  };

  const save = async () => {
    if (Object.keys(errs).length) {
      setTouched(true);
      return;
    }
    if (torBlock) return;
    let f = form;
    if (f.options.auth && password) {
      setBusy('save');
      const hash = await bcrypt.hash(password, 12);
      f = { ...f, options: { ...f.options, auth: { user: f.options.auth.user, hash } } };
    }
    if (newOnion) return saveOnion(f);
    if (f.options.accessLog && !f.options.logFile) f = { ...f, options: { ...f.options, logFile: logFileFor(f.addresses) } };
    const b = generateSite(f, site ?? undefined);
    await commit(site ? replaceSite(text, site, b) : addSite(text, b), 'save');
  };

  const addAddress = () => {
    const v = addr.trim().replace(/,$/, '');
    if (v && !form.addresses.includes(v)) set({ addresses: [...form.addresses, v] });
    setAddr('');
  };

  const show = (k: string) => (touched || k === 'addresses' ? errs[k] : undefined);

  return (
    <aside className="cd-ed" aria-label={site ? t('editor.aria', { name: site.addresses[0] }) : t('editor.newTitle')}>
      <div className="cd-edh">
        <span className={`cd-lk2${cert && certDays !== null && certDays < 14 && !cert.local ? ' is-warn' : ''}`}><Icon name={onion || newOnion ? 'onion' : site ? 'lock' : 'plus'} /></span>
        <div>
          <b>{site ? displayAddress(site.addresses[0]) : newOnion ? t('tor.newTitle') : t('editor.newTitle')}</b>
          <span>{site ? t('editor.where', { kind: t(`kind.${site.kind}`), file: file.split('/').pop()!, line: site.start + 1 }) : newOnion ? t('tor.newText') : t('editor.newText')}</span>
        </div>
        <IconButton icon="close" label={t('common.close')} onClick={onClose} />
      </div>

      {cert && certDays !== null && certDays < 14 && !cert.local && (
        <div className="cd-note is-warn"><Icon name="clock" size={17} /><span>{t('editor.certSoon', { issuer: cert.issuer, n: certDays })}</span></div>
      )}
      {site?.disabled && <div className="cd-note"><Icon name="eyeoff" size={17} /><span>{t('editor.isOff')}</span></div>}
      {custom && (
        <div className="cd-note is-info"><Icon name="info" size={17} /><span>{t('editor.custom')}</span></div>
      )}
      {site && !site.editable && (
        <div className="cd-note is-info"><Icon name="info" size={17} /><span>{t('editor.oneLine')}</span></div>
      )}

      {!custom && (
        <div className="cd-ktabs" role="radiogroup" aria-label={t('editor.kind')}>
          {KINDS.map((k) => (
            <button key={k} type="button" role="radio" aria-checked={form.kind === k} className={form.kind === k ? 'is-on' : ''} onClick={() => set({ kind: k, target: k === form.kind ? form.target : k === 'php' ? 'unix//run/php-fpm/php-fpm.sock' : k === 'proxy' ? '' : form.target })}>
              <Icon name={KIND_ICON[k]} size={18} />
              {t(`kind.${k}`)}
            </button>
          ))}
        </div>
      )}

      {!site && (
        <div className="cd-net" role="radiogroup" aria-label={t('tor.network')}>
          <button type="button" role="radio" aria-checked={!onTor} className={!onTor ? 'is-on' : ''} onClick={() => setOnTor(false)}>
            <Icon name="globe" size={16} />
            <span><b>{t('tor.web')}</b><small>{t('tor.webSub')}</small></span>
          </button>
          <button type="button" role="radio" aria-checked={onTor} className={onTor ? 'is-on' : ''} onClick={() => setOnTor(true)}>
            <Icon name="onion" size={16} />
            <span><b>{t('tor.tor')}</b><small>{t('tor.torSub')}</small></span>
          </button>
        </div>
      )}

      {newOnion ? (
        <TorPanel inst={inst} st={torSt.data} loading={torSt.loading && !torSt.data} error={torSt.error?.message} onRetry={() => void tor.refresh()} mirror={mirror} announce={announce} onAnnounce={setAnnounce} />
      ) : onion ? (
        <OnionAddress host={onion.host} port={onion.port} exposed={!boundToLoopback(site!)} />
      ) : (
      <div className="cd-fl">
        <label htmlFor="cd-addr">{t('editor.addresses')}</label>
        <div className={`cd-tags${show('addresses') ? ' is-bad' : ''}`}>
          {form.addresses.map((a) => (
            <span key={a} className="cd-tag">
              {a}
              <button type="button" aria-label={t('editor.removeAddr', { name: a })} onClick={() => set({ addresses: form.addresses.filter((x) => x !== a) })}><Icon name="close" size={13} /></button>
            </span>
          ))}
          <input
            id="cd-addr"
            value={addr}
            placeholder={form.addresses.length ? t('editor.addAnother') : 'app.example.com'}
            onChange={(e) => setAddr(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ',' || e.key === ' ') {
                e.preventDefault();
                addAddress();
              } else if (e.key === 'Backspace' && !addr && form.addresses.length) set({ addresses: form.addresses.slice(0, -1) });
            }}
            onBlur={addAddress}
          />
        </div>
        <span className={`cd-hint${show('addresses') ? ' is-bad' : ''}`}>{show('addresses') && form.addresses.length ? errs.addresses : t('editor.addressesHint')}</span>
      </div>
      )}

      {form.kind === 'proxy' && (
        <div className="cd-fl cd-combo">
          <Input
            label={t('editor.target')}
            icon={inst.kind === 'docker' ? 'box' : 'server'}
            mono
            value={form.target}
            placeholder={inst.kind === 'docker' ? 'app:8080' : 'localhost:8080'}
            error={show('target')}
            hint={!show('target') ? t(inst.kind === 'docker' ? 'editor.targetHintDocker' : 'editor.targetHint') : undefined}
            onChange={(e) => set({ target: e.target.value })}
            onFocus={() => setSugOpen(true)}
            onBlur={() => setTimeout(() => setSugOpen(false), 150)}
            aria-autocomplete="list"
          />
          {sugOpen && !!sugs.data?.length && (
            <div className="cd-sug" role="listbox">
              {sugs.data
                .filter((s) => !form.target || s.value.includes(form.target) || s.label.includes(form.target))
                .slice(0, 8)
                .map((s) => (
                  <button key={s.value} type="button" role="option" aria-selected={s.value === form.target} onMouseDown={(e) => e.preventDefault()} onClick={() => { set({ target: s.value }); setSugOpen(false); }}>
                    <Icon name={s.icon} size={15} />
                    <b>{s.label}</b>
                    <span>{s.hint}</span>
                  </button>
                ))}
            </div>
          )}
        </div>
      )}
      {(form.kind === 'static' || form.kind === 'php') && (
        inst.kind==='docker'?<Input label={t('editor.root')} icon="folder" mono value={form.root} error={show('root')} hint={!show('root') ? t('editor.rootHint') : undefined} onChange={(e) => set({ root: e.target.value })} />:<PathInput label={t('editor.root')} icon="folder" mono mode="folder" value={form.root} error={show('root')} hint={!show('root') ? t('editor.rootHint') : undefined} onPathChange={root=>set({root})} />
      )}
      {form.kind === 'php' && (
        <Input label={t('editor.fpm')} mono value={form.target} error={show('target')} hint={!show('target') ? t('editor.fpmHint') : undefined} onChange={(e) => set({ target: e.target.value })} />
      )}
      {form.kind === 'static' && <Switch checked={form.browse} onChange={(v) => set({ browse: v })} label={t('editor.browse')} />}
      {form.kind === 'redirect' && (
        <>
          <Input label={t('editor.redirectTo')} icon="globe" mono value={form.redirectTo} placeholder="https://example.com{uri}" error={show('redirect')} hint={!show('redirect') ? t('editor.redirectHint') : undefined} onChange={(e) => set({ redirectTo: e.target.value })} />
          <Switch checked={form.permanent} onChange={(v) => set({ permanent: v })} label={t('editor.permanent')} />
        </>
      )}

      <div className="cd-opts">
        <Opt on={form.options.compress} title={t('editor.o.compress')} sub={t('editor.o.compressSub')} onChange={(v) => setOpt({ compress: v })} />
        <Opt on={form.options.securityHeaders} title={t('editor.o.headers')} sub={t('editor.o.headersSub')} onChange={(v) => setOpt({ securityHeaders: v })} />
        <Opt
          on={form.options.accessLog}
          title={t('editor.o.log')}
          sub={newOnion ? t('tor.logSub') : form.options.logFile || logFileFor(form.addresses)}
          onChange={(v) => setOpt({ accessLog: v, logFile: v && !newOnion ? form.options.logFile || logFileFor(form.addresses) : '' })}
        />
        <Opt on={!!form.options.auth} title={t('editor.o.auth')} sub={t('editor.o.authSub')} onChange={(v) => setOpt({ auth: v ? site?.options.auth ?? { user: 'admin', hash: '' } : null })} />
      </div>
      {form.options.auth && (
        <div className="cd-row2">
          <Input label={t('editor.user')} value={form.options.auth.user} error={show('user')} onChange={(e) => setOpt({ auth: { ...form.options.auth!, user: e.target.value } })} />
          <Input
            label={t('editor.password')}
            type="password"
            autoComplete="new-password"
            value={password}
            placeholder={site?.options.auth?.hash ? t('editor.passwordKeep') : ''}
            error={show('password')}
            onChange={(e) => {
              setTouched(true);
              setPassword(e.target.value);
            }}
          />
        </div>
      )}

      <div className="cd-gen">
        <div className="cd-genh">
          <Icon name="code" size={14} />
          {t('editor.preview')}
          <span>{site ? (changed ? t('editor.previewChanged') : t('editor.previewSame')) : newOnion ? t('tor.previewNew') : t('editor.previewNew')}</span>
        </div>
        <pre>
          {block.split('\n').map((l, i) => (
            <span key={i} className={site ? (marks[i] === 'add' ? 'is-add' : marks[i] === 'chg' ? 'is-chg' : '') : 'is-add'}>{l || ' '}{'\n'}</span>
          ))}
        </pre>
        {site && (
          <button type="button" className="cd-linkbtn" onClick={() => openInCaddyfile(file, site.start + 1)}>{t('editor.openInFile')}</button>
        )}
      </div>

      {error && <div className="cd-note is-err" role="alert"><Icon name="alert" size={17} /><span className="cd-pre">{error}</span></div>}

      <div className="cd-eda">
        {site && (
          <>
            <Button variant="ghost" icon={site.disabled ? 'eye' : 'eyeoff'} loading={busy === 'off' || busy === 'on'} disabled={!!busy} onClick={() => void commit(setSiteEnabled(text, site, site.disabled), site.disabled ? 'on' : 'off')}>
              {site.disabled ? t('editor.turnOn') : t('editor.turnOff')}
            </Button>
            <Button variant="ghost" className="cd-danger" icon="trash" disabled={!!busy} onClick={() => setConfirmDelete(true)}>{t('editor.delete')}</Button>
            {!onion && !isOnionSite(site) && site.kind !== 'custom' && !site.disabled && torSt.data?.installed && torReaches(inst) && (
              <Button variant="ghost" icon="onion" disabled={!!busy} title={t('tor.mirrorHint')} onClick={() => go('sites', { site: `tor:${siteKey(site)}` })}>{t('tor.mirror')}</Button>
            )}
          </>
        )}
        <span className="cd-sp" />
        <Button onClick={onClose} disabled={!!busy}>{t('common.cancel')}</Button>
        <Button variant="primary" icon={newOnion ? 'onion' : 'check'} loading={busy === 'save'} disabled={!!busy || !!torBlock || (!!site && !changed && !password) || (!!site && !site.editable)} onClick={() => void save()}>
          {newOnion ? t('tor.create') : t('editor.save')}
        </Button>
      </div>

      {site && (
        <ConfirmDialog
          open={confirmDelete}
          onClose={() => setConfirmDelete(false)}
          onConfirm={() => remove()}
          title={t('editor.deleteTitle', { name: displayAddress(site.addresses[0]) })}
          description={onion ? t('tor.deleteText') : t('editor.deleteText')}
          confirmLabel={t('editor.delete')}
          danger
          icon="trash"
        />
      )}
    </aside>
  );
}

function Opt({ on, title, sub, onChange }: { on: boolean; title: string; sub: string; onChange(v: boolean): void }) {
  return (
    <label className="cd-op">
      <Switch checked={on} onChange={onChange} aria-label={title} />
      <span>
        <b>{title}</b>
        <small>{sub}</small>
      </span>
    </label>
  );
}

/** Why a new Tor site cannot be created now (null = it can). */
function torBlocker(inst: Instance, st: TorState | undefined): string | null {
  if (!torReaches(inst)) return 'docker';
  if (!st) return 'loading';
  if (!st.installed) return 'missing';
  return null;
}

function TorPanel({ inst, st, loading, error, onRetry, mirror, announce, onAnnounce }: {
  inst: Instance;
  st: TorState | undefined;
  loading: boolean;
  error?: string;
  onRetry(): void;
  mirror?: SiteRef;
  announce: boolean;
  onAnnounce(v: boolean): void;
}) {
  const block = torBlocker(inst, st);
  return (
    <div className="cd-tor">
      {block === 'docker' ? (
        <div className="cd-note is-warn"><Icon name="alert" size={17} /><span>{t('tor.docker')}</span></div>
      ) : loading ? (
        <div className="cd-note"><Icon name="onion" size={17} /><span>{t('tor.checking')}</span></div>
      ) : error && !st ? (
        <div className="cd-note is-err"><Icon name="alert" size={17} /><span>{error} <button type="button" className="cd-linkbtn" onClick={onRetry}>{t('common.retry')}</button></span></div>
      ) : block === 'missing' ? (
        <div className="cd-note is-warn">
          <Icon name="alert" size={17} />
          <span>
            <b>{t('tor.missing')}</b> {t('tor.missingText')} <code>sudo apt install tor</code> · <code>sudo pacman -S tor</code> · <code>sudo dnf install tor</code>
            {' '}<button type="button" className="cd-linkbtn" onClick={onRetry}>{t('tor.checkAgain')}</button>
          </span>
        </div>
      ) : st ? (
        <div className="cd-note is-info">
          <Icon name="onion" size={17} />
          <span>
            {t('tor.how')}
            {!st.service.active && <> {t('tor.willStart')}</>}
            {!st.included && <> {t('tor.willInclude')}</>}
          </span>
        </div>
      ) : null}
      {mirror && (
        <div className="cd-note">
          <Icon name="copy" size={17} />
          <span>{t('tor.mirrorOf', { name: mirror.addresses[0] })}{mirror.extra.length ? ` ${t('tor.mirrorExtra')}` : ''}</span>
        </div>
      )}
      {mirror && mirror.editable && !onionLocationOf(mirror) && (
        <label className="cd-op">
          <Switch checked={announce} onChange={onAnnounce} aria-label={t('tor.announce', { name: mirror.addresses[0] })} />
          <span>
            <b>{t('tor.announce', { name: mirror.addresses[0] })}</b>
            <small>{t('tor.announceSub')}</small>
          </span>
        </label>
      )}
    </div>
  );
}

function OnionAddress({ host, port, exposed }: { host: string; port: number; exposed: boolean }) {
  const url = `http://${host}`;
  return (
    <div className="cd-fl">
      <label>{t('tor.address')}</label>
      <div className="cd-onion">
        <Icon name="onion" size={16} />
        <code>{url}</code>
        <IconButton icon="copy" label={t('common.copy')} onClick={() => void navigator.clipboard?.writeText(url).then(() => toast.ok(t('tor.copied')))} />
      </div>
      <span className="cd-hint">{t('tor.addressHint', { port })}</span>
      {exposed && <div className="cd-note is-warn"><Icon name="alert" size={17} /><span>{t('tor.exposed')}</span></div>}
    </div>
  );
}
