import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadConfig, loadFamily } from '../src/config.js';

const EXAMPLE_FAMILY = join(dirname(fileURLToPath(import.meta.url)), '..', 'config', 'family.example.json');

const BASE = {
  // A fresh clone has only family.example.json; family.json is gitignored and created by the
  // operator. Pointing the tests at the example keeps them runnable immediately after cloning.
  HRV_FAMILY_FILE: EXAMPLE_FAMILY,
  CF_ACCESS_TEAM_DOMAIN: 'acme',
  CF_ACCESS_AUD: 'a'.repeat(64),
  HRV_DB_PATH: '/var/lib/hrv/hrv.db',
  HRV_PORT: '8110'
};

const quiet = { warn: () => {} };

test('every required variable is named individually when missing', () => {
  // HRV_FAMILY_FILE is in BASE for test convenience but is not required — it defaults to
  // config/family.json — so it must not be expected in the startup error.
  const required = Object.keys(BASE).filter((k) => k !== 'HRV_FAMILY_FILE');
  assert.throws(() => loadConfig({}, quiet), (err) => {
    for (const k of required) assert.match(err.message, new RegExp(k));
    return true;
  });
  assert.throws(() => loadConfig({ ...BASE, CF_ACCESS_AUD: '   ' }, quiet), /CF_ACCESS_AUD/);
});

test('a good environment loads, and defaults to loopback outside a container', () => {
  const cfg = loadConfig({ ...BASE, HRV_FORCE_CONTAINER: 'no' }, quiet);
  assert.equal(cfg.bind, '127.0.0.1');
  assert.equal(cfg.port, 8110);
  assert.equal(cfg.environment, 'production');
  assert.ok(cfg.family.length >= 1, 'the allowlist should load');
});

test('in a container it binds 0.0.0.0, because loopback there is unreachable from the published port', () => {
  // The bug this encodes: binding 127.0.0.1 INSIDE a container makes the app unreachable, because
  // Docker publishes by DNAT to the container's bridge address and never touches its loopback.
  // The first real deployment came up healthy in its own logs and refused every connection.
  const warnings = [];
  const cfg = loadConfig({ ...BASE, HRV_FORCE_CONTAINER: 'yes' }, { warn: (m) => warnings.push(m) });
  assert.equal(cfg.bind, '0.0.0.0');
  // And it must say where the isolation actually lives now, since the process cannot enforce it.
  assert.match(warnings.join(' '), /127\.0\.0\.1:<port>:<port>/);

  // An explicit loopback request in a container is corrected, loudly, rather than honoured into
  // a deployment that cannot serve anything.
  const w2 = [];
  const forced = loadConfig({ ...BASE, HRV_FORCE_CONTAINER: 'yes', HRV_BIND: '127.0.0.1' }, { warn: (m) => w2.push(m) });
  assert.equal(forced.bind, '0.0.0.0');
  assert.match(w2.join(' '), /unreachable from the published port/);
});

test('outside a container, binding off loopback is still refused', () => {
  // If this ever starts passing without the override, the family's medical record is published to
  // every device on the network. A host firewall will not stop it, and neither will
  // anything else — loopback-only IS the isolation.
  const bare = { ...BASE, HRV_FORCE_CONTAINER: 'no' };
  assert.throws(() => loadConfig({ ...bare, HRV_BIND: '0.0.0.0' }, quiet), /Refusing to bind 0\.0\.0\.0/);
  assert.throws(() => loadConfig({ ...bare, HRV_BIND: '10.1.2.3' }, quiet), /Refusing to bind/);
});

test('the override works but says so out loud', () => {
  const warnings = [];
  const cfg = loadConfig(
    { ...BASE, HRV_FORCE_CONTAINER: 'no', HRV_BIND: '0.0.0.0', HRV_I_ACCEPT_NON_LOOPBACK_BIND: 'yes' },
    { warn: (m) => warnings.push(m) }
  );
  assert.equal(cfg.bind, '0.0.0.0');
  assert.match(warnings.join(' '), /NOT loopback/);
});

test('a nonsense port is rejected at startup rather than at listen time', () => {
  for (const p of ['0', '-1', '70000', 'eight', '']) {
    assert.throws(() => loadConfig({ ...BASE, HRV_PORT: p }, quiet), /HRV_PORT|Missing required/);
  }
});

test('the shipped example allowlist parses, so a fresh clone starts', () => {
  const members = loadFamily(EXAMPLE_FAMILY);
  assert.ok(members.length >= 1);
  for (const m of members) assert.ok(m.email || m.sub, 'every entry needs an email or a sub');
});

test('an empty or unreadable allowlist fails loudly rather than admitting nobody in silence', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hrv-cfg-'));
  const empty = join(dir, 'empty.json');
  writeFileSync(empty, JSON.stringify({ members: [] }));
  assert.throws(() => loadFamily(empty), /no members/);

  const bad = join(dir, 'bad.json');
  writeFileSync(bad, JSON.stringify({ members: [{ display_name: 'nobody' }] }));
  assert.throws(() => loadFamily(bad), /needs an email or a sub/);

  assert.throws(() => loadFamily(join(dir, 'nope.json')), /cannot read the family allowlist/);
});
