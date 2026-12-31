import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULTS, baseUrl, validateConfig, requireSecureConnection, hostPermission, publicConnection, connectionFromManifest, normalize, transitions, successfulCheck, outageDuration, carryAlertState, carryBadgeState, badgeDownCount, badgeCleared, badge, monitorUrl, sourceKey } from '../src/core.js';
test('remote connections require encryption while loopback fixtures remain available', () => {
  for (const url of ['https://kuma.example.com', 'http://localhost:3001', 'http://127.0.0.1:3001', 'http://[::1]:3001']) assert.doesNotThrow(() => requireSecureConnection(url));
  for (const url of ['http://kuma.example.com', 'http://100.80.2.1:3001', 'http://localhost.example.com', 'ftp://localhost']) {
    assert.throws(() => validateConfig({ mode: 'public', url, slug: 'main' }));
  }
});
test('pasted public URLs extract slugs while preserving ports and reverse-proxy paths', () => {
  assert.deepEqual(publicConnection(' http://100.80.2.1:3001/kuma/status/main/?view=all#services '), {
    url: 'http://100.80.2.1:3001/kuma', slug: 'main', publicUrl: 'http://100.80.2.1:3001/kuma/status/main',
  });
  assert.equal(publicConnection('https://kuma.example/status/%6Dain', 'old').slug, 'main');
  for (const path of ['/status', '/status/', '/status-page']) {
    assert.equal(publicConnection(`https://kuma.example/base${path}`).url, 'https://kuma.example/base');
    assert.equal(publicConnection(`https://kuma.example/base${path}`).slug, 'default');
  }
  assert.throws(() => publicConnection('https://kuma.example/status/a%2Fb'));
  assert.throws(() => publicConnection('https://user:secret@kuma.example/status/main'));
});
test('custom-domain discovery uses only Kuma manifest paths on the permitted origin', () => {
  assert.equal(publicConnection('https://status.example').slug, '');
  const connection = connectionFromManifest('https://status.example', '/api/status-page/production/manifest.json');
  assert.equal(connection.slug, 'production');
  assert.equal(monitorUrl({ ...connection, mode: 'public' }), 'https://status.example');
  assert.equal(connectionFromManifest('https://kuma.example/base/', 'api/status-page/main/manifest.json').url, 'https://kuma.example/base');
  assert.equal(publicConnection('https://status.example', ' manual ').slug, 'manual');
  for (const href of ['https://other.example/api/status-page/main/manifest.json', '/manifest.json', 'javascript:alert(1)']) {
    assert.throws(() => connectionFromManifest('https://status.example', href));
  }
  assert.throws(() => validateConfig({ mode: 'public', ...connection, publicUrl: 'https://other.example' }));
});
test('directory URLs keep their slash through discovery and save, independently of the API base', () => {
  const directory = 'https://status.example/kuma/';
  const page = publicConnection(directory + '?view=all#top');
  assert.equal(page.publicUrl, directory);
  assert.equal(page.url, 'https://status.example/kuma');
  const connection = connectionFromManifest(page.publicUrl, 'api/status-page/main/manifest.json');
  const config = validateConfig({ mode: 'public', ...connection });
  assert.equal(config.url, 'https://status.example/kuma');
  assert.equal(monitorUrl(config), directory);
});
test('accepts private hosts and subpaths but rejects credentials and non-HTTP URLs', () => {
  assert.equal(baseUrl('http://100.80.2.1:3001/'), 'http://100.80.2.1:3001');
  assert.equal(hostPermission('http://100.80.2.1:3001/'), 'http://100.80.2.1/*');
  assert.equal(baseUrl('https://kuma.example/kuma/'), 'https://kuma.example/kuma');
  for (const url of ['javascript:alert(1)', 'https://user:secret@kuma.example', 'https://kuma.example/?token=x']) assert.throws(() => baseUrl(url));
  assert.throws(() => validateConfig({ url: 'https://kuma.example', mode: 'public', slug: '../admin' }));
});
test('normalizes out-of-order histories, excludes groups, and separates paused and maintenance states', () => {
  const monitors = [{ id: 1, name: 'API', active: true }, { id: 2, active: false }, { id: 3, maintenance: true }, { id: 4 }, { id: 5, type: 'group' }];
  const result = normalize(monitors, { 1: [{ time: '2026-01-02', status: 0 }, { time: '2026-01-01', status: 1 }], 2: [{ status: 0 }], 3: [{ status: 0 }] });
  assert.deepEqual(result.map(m => m.status), ['down', 'paused', 'maintenance', 'unknown']);
  assert.equal(badge({ monitors: result }).text, '1');
});
test('alerts only on observed transitions, suppressing first load, maintenance, repeats and snoozed alerts', () => {
  const before = [{ id: '1', status: 'up' }, { id: '2', status: 'down' }, { id: '3', status: 'maintenance' }];
  const after = [{ id: '1', status: 'down' }, { id: '2', status: 'up' }, { id: '3', status: 'up' }, { id: '4', status: 'down' }];
  assert.equal(transitions(null, after, DEFAULTS).length, 0);
  assert.deepEqual(transitions(before, after, DEFAULTS).map(m => m.id), ['1', '2']);
  assert.equal(transitions(after, after, DEFAULTS).length, 0);
  assert.equal(transitions(before, after, { ...DEFAULTS, snoozeUntil: 200 }, 100).length, 0);
  assert.deepEqual(transitions(before, after, { ...DEFAULTS, recoveries: false }).map(m => m.id), ['1']);
});
test('badge never presents failed connections as all healthy', () => {
  assert.equal(badge({ monitors: [], error: 'Offline' }).text, '?');
  assert.equal(badge({ monitors: [{ status: 'pending' }] }).text, '!');
  assert.equal(badge({ monitors: Array.from({ length: 100 }, () => ({ status: 'down' })) }).text, '99+');
});
test('pending heartbeats do not duplicate outages or hide a later recovery', () => {
  const pending = carryAlertState([{ id: '1', status: 'down' }], [{ id: '1', status: 'pending' }]);
  assert.equal(transitions(pending, [{ id: '1', status: 'down' }], DEFAULTS).length, 0);
  assert.equal(transitions(pending, [{ id: '1', status: 'up' }], DEFAULTS).length, 1);
});
test('resumed monitors alert once after unknown or pending, including older snapshots', () => {
  const paused = carryAlertState(null, [{ id: '1', status: 'paused' }]);
  const down = [{ id: '1', status: 'down' }];
  for (const status of ['unknown', 'pending']) {
    const resumed = carryAlertState(paused, [{ id: '1', status }]);
    assert.equal(resumed[0].alertStatus, status);
    assert.equal(transitions(resumed, down, DEFAULTS).length, 1);
    assert.equal(transitions([{ id: '1', status, alertStatus: 'paused' }], down, DEFAULTS).length, 1);
    assert.equal(transitions(carryAlertState(resumed, down), down, DEFAULTS).length, 0);
  }
});
test('links preserve base path and public pages cannot link into private monitor details', () => {
  const config = { url: 'https://kuma.example/base', mode: 'public', slug: 'main' };
  assert.equal(monitorUrl(config, '1'), 'https://kuma.example/base/status/main');
  assert.equal(monitorUrl({ ...config, mode: 'private' }, '1'), 'https://kuma.example/base/dashboard/1');
  assert.notEqual(sourceKey(config), sourceKey({ ...config, slug: 'second' }));
});

test('cleared badge persists for the same down count, including different monitors', () => {
  const previous = { monitors: [{ id: 'a', status: 'down' }], clearedDownCount: 1 };
  const next = carryBadgeState(previous, { monitors: [{ id: 'b', status: 'down' }, { status: 'paused' }] });
  assert.equal(badgeDownCount(next), 1);
  assert.ok(badgeCleared(next));
  assert.equal(badge(next).text, '');
  assert.match(badge(next).title, /1 down.*badge hidden/);
  // The acknowledgement survives storage serialization and does not snooze alerts.
  assert.equal(badge(JSON.parse(JSON.stringify(next))).text, '');
  assert.equal(transitions([{ id: 'b', status: 'up' }], next.monitors, DEFAULTS).length, 1);
});
test('any observed count change ends badge clearing permanently, including recovery to zero', () => {
  const snapshot = count => ({ monitors: Array.from({ length: count }, () => ({ status: 'down' })) });
  const previous = { ...snapshot(3), clearedDownCount: 3 };
  for (const count of [4, 2, 0]) {
    const changed = carryBadgeState(previous, snapshot(count));
    assert.equal(changed.clearedDownCount, undefined);
    assert.equal(badge(changed).text, count ? String(count) : '');
    assert.equal(badge(carryBadgeState(changed, snapshot(3))).text, '3');
  }
  // Counts above the display cap still invalidate the acknowledgement.
  assert.equal(badge(carryBadgeState({ ...snapshot(100), clearedDownCount: 100 }, snapshot(101))).text, '99+');
  assert.equal(badge(carryBadgeState(null, snapshot(3))).text, '3');
});
test('clearing never hides connection failures or uncertain-state warnings', () => {
  const previous = { monitors: [{ status: 'down' }], clearedDownCount: 1 };
  const offline = carryBadgeState(previous, { monitors: previous.monitors, error: 'Offline' });
  assert.equal(badge(offline).text, '?');
  assert.equal(badgeCleared(offline), false);
  assert.equal(badge(carryBadgeState(offline, { monitors: previous.monitors })).text, '');
  const pending = carryBadgeState(offline, { monitors: [{ status: 'pending' }] });
  assert.equal(badge(pending).text, '!');
  assert.equal(pending.clearedDownCount, undefined);
});

test('observed unknown or maintenance monitors alert when they become down, but new monitors do not', () => {
  for (const status of ['unknown', 'maintenance']) {
    const baseline = carryAlertState(null, [{ id: '1', status }]);
    const down = carryAlertState(baseline, [{ id: '1', status: 'down' }]);
    assert.equal(transitions(baseline, down, DEFAULTS).length, 1);
    assert.equal(transitions(down, down, DEFAULTS).length, 0);
    assert.equal(transitions(baseline, down, { ...DEFAULTS, outages: false }).length, 0);
    assert.equal(transitions(baseline, down, { ...DEFAULTS, snoozeUntil: 200 }, 100).length, 0);
  }
  const firstDown = carryAlertState([], [{ id: 'new', status: 'down' }]);
  assert.equal(transitions([], firstDown, DEFAULTS).length, 0);
  assert.equal(transitions(null, firstDown, DEFAULTS).length, 0);
  const down = [{ id: '1', status: 'down' }];
  const unknown = carryAlertState(down, [{ id: '1', status: 'unknown' }]);
  assert.equal(transitions(unknown, down, DEFAULTS).length, 0);
  assert.equal(transitions(unknown, [{ id: '1', status: 'up' }], DEFAULTS).length, 1);
  assert.equal(transitions([{ id: '1', status: 'maintenance' }], [{ id: '1', status: 'up' }], DEFAULTS).length, 0);
});

test('authenticated groups use ancestor paths without duplicating the monitor name', () => {
  const monitors = [
    { id: 1, name: 'API', path: ['Production', 'Europe', 'API'], pathName: 'Production / Europe / API' },
    { id: 2, name: 'API / v2', pathName: 'Production / Europe / API / v2' },
    { id: 3, name: 'Standalone', path: ['Standalone'], pathName: 'Standalone' },
    { id: 4, name: 'Standalone', pathName: 'Standalone' },
    { id: 5, name: 'API', group: 'Published services', path: ['Internal', 'API'] },
    { id: 6, name: 'API', group: '', pathName: 'Internal / API' },
    { id: 7, name: 'API', path: ['Operations / EU', 'API'] },
    { id: 8, name: 'Legacy', parent: null },
    { id: 9, name: 'Production', type: 'group', path: ['Production'] },
  ];
  const result = normalize(monitors, {});
  assert.deepEqual(result.map(m => m.group), ['Production / Europe', 'Production / Europe', '', '', 'Published services', '', 'Operations / EU', '']);
  assert.equal(result.length, 8);
  assert.equal(Object.hasOwn(result[0], 'path'), false);
  assert.equal(Object.hasOwn(result[0], 'pathName'), false);
});

test('monitor snooze expires at its deadline while ignore stays active', () => {
  const up = [{ id: '1', status: 'up' }];
  const down = [{ id: '1', status: 'down' }];
  assert.equal(transitions(up, down, DEFAULTS, 99, { 1: 100 }).length, 0);
  assert.equal(transitions(up, down, DEFAULTS, 100, { 1: 100 }).length, 1);
  assert.equal(transitions(up, down, DEFAULTS, 100, { 1: 'ignore' }).length, 0);
  assert.equal(badge({ monitors: [{ id: '1', status: 'unknown' }], monitorAlerts: { 1: 'ignore' } }).text, '');
});

test('overlapping snoozes remind only at the last expiry and respect alert preferences', () => {
  const monitors = [{ id: '1', status: 'down' }];
  for (const [global, individual] of [[200, 300], [300, 200], [300, 300]]) {
    const config = { ...DEFAULTS, snoozeUntil: global };
    const previous = { monitors, updatedAt: 100, monitorAlerts: { 1: individual } };
    const first = successfulCheck(previous, monitors, config, 200);
    assert.deepEqual(first.changes, []);
    const last = successfulCheck(first.snapshot, monitors, config, 300);
    assert.deepEqual(last.changes, [{ ...monitors[0], reminder: true }]);
    assert.deepEqual(successfulCheck(last.snapshot, monitors, config, 301).changes, []);
    assert.deepEqual(successfulCheck(first.snapshot, monitors, { ...config, outages: false }, 300).changes, []);
    assert.deepEqual(successfulCheck(first.snapshot, [{ id: '1', status: 'up' }], config, 300).changes, [{ id: '1', status: 'up' }]);
    assert.deepEqual(successfulCheck(null, monitors, config, 300).changes, []);
  }
});

test('uncertain samples defer snooze reminders until down is confirmed', () => {
  const sample = status => [{ id: '1', status }];
  const previous = { monitors: sample('down'), updatedAt: 100, monitorAlerts: { 1: 200 } };
  const pending = successfulCheck(previous, sample('pending'), DEFAULTS, 200);
  const unknown = successfulCheck(pending.snapshot, sample('unknown'), DEFAULTS, 300);
  assert.deepEqual([...pending.changes, ...unknown.changes], []);
  const down = successfulCheck(unknown.snapshot, sample('down'), DEFAULTS, 400);
  assert.equal(down.changes[0].reminder, true);
  assert.deepEqual(successfulCheck(down.snapshot, sample('down'), DEFAULTS, 500).changes, []);
  const up = successfulCheck(unknown.snapshot, sample('up'), DEFAULTS, 400);
  assert.deepEqual(up.changes, sample('up'));
  assert.deepEqual(successfulCheck(up.snapshot, sample('down'), DEFAULTS, 500).changes, sample('down'));
});

test('resuming directly into a down status alerts once and respects mutes', () => {
  const snapshot = active => normalize([{ id: 1, active }], { 1: [{ status: 0 }] });
  const paused = successfulCheck(null, snapshot(false), DEFAULTS, 100).snapshot;
  const down = snapshot(true);
  assert.equal(paused.monitors[0].status, 'paused');
  const resumed = successfulCheck(paused, down, DEFAULTS, 200);
  assert.deepEqual(resumed.changes, down);
  assert.deepEqual(successfulCheck(resumed.snapshot, down, DEFAULTS, 300).changes, []);
  for (const settings of [{ outages: false }, { snoozeUntil: 300 }]) {
    assert.deepEqual(successfulCheck(paused, down, { ...DEFAULTS, ...settings }, 200).changes, []);
  }
  for (const choice of ['ignore', 300]) {
    assert.deepEqual(successfulCheck({ ...paused, monitorAlerts: { 1: choice } }, down, DEFAULTS, 200).changes, []);
  }
  assert.deepEqual(successfulCheck(null, down, DEFAULTS, 200).changes, []);
});

test('outage duration uses first observation and resets for new incidents and sources', () => {
  const check = (previous, status, now) => successfulCheck(previous, [{ id: '1', status, time: '2020-01-01' }], DEFAULTS, now).snapshot;
  const first = check(null, 'down', 100);
  assert.equal(first.monitors[0].downSince, 100);
  const uncertain = check(check(first, 'pending', 200), 'unknown', 300);
  assert.equal(check(uncertain, 'down', 400).monitors[0].downSince, 100);
  for (const status of ['up', 'paused', 'maintenance']) {
    const ended = check(first, status, 200);
    assert.equal(ended.monitors[0].downSince, undefined);
    assert.equal(check(ended, 'down', 300).monitors[0].downSince, 300);
  }
  const legacy = { updatedAt: 50, monitors: [{ id: '1', status: 'down' }] };
  assert.equal(check(legacy, 'down', 200).monitors[0].downSince, 50);
  assert.equal(check(first, 'down', 90).monitors[0].downSince, 90);
  assert.equal(check(null, 'down', 500).monitors[0].downSince, 500);
});

test('outage duration formats minutes, hours and days without rounding up', () => {
  for (const [minutes, label] of [[0, '<1m'], [0.99, '<1m'], [1, '1m'], [59, '59m'], [60, '1h 0m'], [135, '2h 15m'], [1440, '1d 0h'], [3010, '2d 2h']]) {
    assert.equal(outageDuration(1000, 1000 + minutes * 60000), label);
  }
});
