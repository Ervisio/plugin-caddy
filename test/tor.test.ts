import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  addDirective, addSite, boundToLoopback, dropOnionLocation, emptyForm, formOf, generateSite, isOnionSite, onionLocation,
  onionLocationOf, onionOf, parse, publicNames, removeSite, setSiteEnabled, siteOnion, withOnionBind,
} from '../src/api/caddyfile.ts';
import { HS_DIR, INCLUDE, hasInclude, listeningPorts, parseOwn, pickPort, renderOwn, torOutput, withInclude } from '../src/api/torrc.ts';

const HOST = 'abcdefghijklmnopqrstuvwxyz234567abcdefghijklmnopqrstuvwx.onion';

test('onion addresses', () => {
  assert.deepEqual(onionOf(`http://${HOST}:18080`), { host: HOST, port: 18080 });
  assert.equal(onionOf(`https://${HOST}:18080`), null);
  assert.equal(onionOf(`http://${HOST}`), null);
  assert.equal(onionOf('http://short.onion:80'), null);
  assert.ok(isOnionSite({ addresses: [`${HOST}`] }));
  assert.ok(!isOnionSite({ addresses: ['example.com'] }));
  assert.deepEqual(publicNames([HOST, `http://${HOST}:18080`, 'example.com']), ['example.com']);
});

test('a new Tor site: generated, parsed back, bound to loopback', () => {
  const f = emptyForm();
  f.addresses = [`http://${HOST}:18080`];
  f.target = 'localhost:3000';
  const block = withOnionBind(generateSite(f));
  assert.equal(block.split('\n')[0], `http://${HOST}:18080 {`);
  assert.equal(block.split('\n')[1], '\tbind 127.0.0.1');
  const text = addSite('a.com {\n\treverse_proxy x:1\n}\n', block);
  const s = parse(text).sites[1];
  assert.deepEqual(siteOnion(s), { host: HOST, port: 18080 });
  assert.equal(s.kind, 'proxy');
  assert.equal(s.target, 'localhost:3000');
  assert.ok(boundToLoopback(s));
  // editing it keeps the bind line
  const again = parse(generateSite(formOf(s), s)).sites[0];
  assert.ok(boundToLoopback(again));
  // turned off and on, it stays the same
  const off = setSiteEnabled(text, s, false);
  assert.equal(setSiteEnabled(off, parse(off).sites[1], true), text);
});

test('bind check', () => {
  const site = (extra: string[]) => ({ extra });
  assert.ok(!boundToLoopback(site([])));
  assert.ok(boundToLoopback(site(['bind 127.0.0.1 ::1'])));
  assert.ok(!boundToLoopback(site(['bind 0.0.0.0'])));
  assert.ok(!boundToLoopback(site(['bind 127.0.0.1 203.0.113.4'])));
});

test('Onion-Location on the web site', () => {
  const text = 'a.com {\n\treverse_proxy x:1\n}\n\nb.com {\n\troot * /srv\n\tfile_server\n}\n';
  const a = parse(text).sites[0];
  const out = addDirective(text, a, onionLocation(HOST));
  assert.equal(out, `a.com {\n\treverse_proxy x:1\n\theader Onion-Location http://${HOST}{uri}\n}\n\nb.com {\n\troot * /srv\n\tfile_server\n}\n`);
  const a2 = parse(out).sites[0];
  assert.equal(onionLocationOf(a2), `header Onion-Location http://${HOST}{uri}`);
  assert.equal(parse(out).sites.length, 2);
  assert.equal(dropOnionLocation(out, HOST), text);
  // a site that is off gets the line commented out too
  const off = setSiteEnabled(text, a, false);
  const offSite = parse(off).sites[0];
  const out2 = addDirective(off, offSite, onionLocation(HOST));
  assert.ok(parse(out2).sites[0].disabled);
  assert.equal(onionLocationOf(parse(out2).sites[0]), `header Onion-Location http://${HOST}{uri}`);
  assert.equal(dropOnionLocation(out2, HOST), off);
  // removing the Tor site and the announcement
  const both = addSite(out, withOnionBind(generateSite({ ...emptyForm(), addresses: [`http://${HOST}:18080`], target: 'x:1' })));
  const tor = parse(both).sites[2];
  assert.equal(dropOnionLocation(removeSite(both, tor), HOST).trimEnd(), text.trimEnd());
});

test('the plugin torrc', () => {
  const svc = [
    { id: 'k3j9a2', dir: `${HS_DIR}k3j9a2`, virtualPort: 80, port: 18080 },
    { id: 'zz', dir: `${HS_DIR}zz`, virtualPort: 80, port: 18081 },
  ];
  const text = renderOwn(svc);
  assert.match(text, /^# Onion services/);
  assert.match(text, new RegExp(`HiddenServiceDir ${HS_DIR}k3j9a2\\nHiddenServicePort 80 127.0.0.1:18080`));
  assert.deepEqual(parseOwn(text), svc);
  assert.deepEqual(parseOwn(renderOwn([])), []);
  // a service added by hand is kept
  const hand = parseOwn(`${text}\nHiddenServiceDir /var/lib/tor/mine/\nHiddenServicePort 80 127.0.0.1:9999\n`);
  assert.equal(hand.length, 3);
  assert.deepEqual(hand[2], { id: '', dir: '/var/lib/tor/mine', virtualPort: 80, port: 9999 });
  assert.deepEqual(parseOwn(renderOwn(hand)), hand);
});

test('torrc include', () => {
  const torrc = '## Tor config\nSocksPort 9050\n';
  const inc = withInclude(torrc);
  assert.ok(hasInclude(inc));
  assert.ok(!hasInclude(torrc));
  assert.ok(inc.startsWith(torrc.trimEnd()));
  assert.ok(inc.endsWith(`${INCLUDE}\n`));
  assert.equal(withInclude(inc), inc);
  assert.equal(withInclude(''), `# Onion services of the Caddy plugin for Ervisio\n${INCLUDE}\n`);
});

test('ports', () => {
  const ss = 'LISTEN 0 4096 127.0.0.1:18080 0.0.0.0:*\nLISTEN 0 4096 [::]:443 [::]:*\nLISTEN 0 128 0.0.0.0:22 0.0.0.0:*\n';
  const used = listeningPorts(ss);
  assert.deepEqual([...used].sort((a, b) => a - b), [22, 443, 18080]);
  assert.equal(pickPort(used), 18081);
  assert.equal(pickPort(new Set()), 18080);
});

test('tor output', () => {
  const out = 'Dec 07 10:00:00.000 [notice] Tor 0.4.8 opening log file.\nDec 07 10:00:00.000 [warn] Failed to parse/validate config: Unknown option \'HiddenServicePrt\'.\n';
  assert.equal(torOutput(out), "Failed to parse/validate config: Unknown option 'HiddenServicePrt'.");
});
