import test from 'node:test';
import assert from 'node:assert/strict';
import { background } from './helpers/background.js';
import { badge, sourceKey } from '../src/core.js';

const config = { mode: 'public', url: 'https://kuma.example', slug: 'main', interval: 2, outages: true, recoveries: true, snoozeUntil: 0 };

test('background wake restores a missing polling alarm without needing lifecycle events', async () => {
  for (const firefox of [true, false]) {
    const app = await background({ config }, { firefox });
    assert.deepEqual(app.created, [{ name: 'refresh', periodInMinutes: 2, delayInMinutes: 2 }]);
  }
});
test('background wake preserves existing alarm deadlines and skips unconfigured instances', async () => {
  const existing = await background({ config }, { alarm: { name: 'refresh', scheduledTime: 123 } });
  assert.equal(existing.created.length, 0);
  assert.equal((await background()).created.length, 0);
});
test('background wake does not restore private polling after authentication consent was revoked', async () => {
  const privateConfig = { ...config, mode: 'private' };
  assert.equal((await background({ config: privateConfig }, { consent: false })).created.length, 0);
  assert.equal((await background({ config: privateConfig }, { consent: true })).created.length, 1);
});

test('startup and updates restore the error badge without restarting revoked account checks', async () => {
  const snapshot = { monitors: [{ id: '1', status: 'down' }], error: 'Authentication consent was removed. Reconnect in Settings or use a public status page.' };
  for (const event of ['onStartup', 'onInstalled']) {
    const app = await background({ config: { ...config, mode: 'private' }, snapshot }, { consent: false });
    let text;
    app.api.action.setBadgeText = async badge => { text = badge.text; };
    await app.api.runtime[event].listeners[0]();
    assert.equal(text, '?');
    assert.equal(app.created.length, 0);
    assert.deepEqual(app.data.snapshot, snapshot);
  }
});
test('a missed consent removal event leaves cached monitors and a visible error on wake', async () => {
  const monitors = [{ id: '1', status: 'up' }];
  const app = await background({ config: { ...config, mode: 'private' }, snapshot: { monitors, error: null }, token: 'fixture' },
    { consent: false, alarm: { name: 'refresh' } });
  assert.equal(await app.api.alarms.get('refresh'), undefined);
  assert.deepEqual(app.data.snapshot.monitors, monitors);
  assert.match(app.data.snapshot.error, /consent was removed/);
  assert.equal(app.data.token, undefined);
});
test('startup still checks public pages and accounts with consent', async () => {
  for (const mode of ['public', 'private']) {
    const app = await background({ config: { ...config, mode } }, { consent: mode === 'private' });
    await app.api.runtime.onStartup.listeners[0]();
    assert.ok(await app.api.alarms.get('refresh'));
    assert.equal(app.data.snapshot.error, null);
  }
});

test('saving the same source preserves alert history through pending and reports recovery once', async () => {
  const app = await background({ config, snapshot: { monitors: [{ id: '1', name: 'API', status: 'down' }] } });
  app.setCollect(async () => ({ monitors: [{ id: '1', name: 'API', status: 'pending' }] }));
  await app.send({ type: 'refresh' });
  const save = await app.send({ type: 'save', config });
  assert.equal(save.ok, true);
  assert.equal(app.data.snapshot.monitors[0].alertStatus, 'down');
  app.setCollect(async () => ({ monitors: [{ id: '1', name: 'API', status: 'up' }] }));
  await app.send({ type: 'refresh' });
  assert.equal(app.notifications.length, 1);
  assert.equal(app.notifications[0].title, '1 recovered');
  await app.send({ type: 'refresh' });
  assert.equal(app.notifications.length, 1);
});
test('saving settings reports observed changes using the saved alert preferences', async () => {
  for (const [before, after, title] of [['up', 'down', '1 monitor down'], ['down', 'up', '1 recovered']]) {
    const app = await background({ config, snapshot: { monitors: [{ id: '1', status: before }] } });
    app.setCollect(async () => ({ monitors: [{ id: '1', status: after }] }));
    assert.equal((await app.send({ type: 'save', config })).ok, true);
    assert.equal(app.notifications[0].title, title);
    await app.send({ type: 'save', config });
    assert.equal(app.notifications.length, 1);
  }
  const muted = await background({ config, snapshot: { monitors: [{ id: '1', status: 'up' }] } });
  muted.setCollect(async () => ({ monitors: [{ id: '1', status: 'down' }] }));
  await muted.send({ type: 'save', config: { ...config, outages: false } });
  assert.equal(muted.notifications.length, 0);
});
test('new sources establish alert baselines, and notification failures do not fail settings saves', async () => {
  for (const initial of [{}, { config, snapshot: { monitors: [{ id: '1', status: 'down', alertStatus: 'down' }] } }]) {
    const app = await background(initial);
    app.setCollect(async () => ({ monitors: [{ id: '1', status: 'up' }] }));
    await app.send({ type: 'save', config: { ...config, slug: 'another' } });
    assert.equal(app.notifications.length, 0);
    assert.equal(app.data.snapshot.monitors[0].alertStatus, 'up');
  }
  const app = await background({ config, snapshot: { monitors: [{ id: '1', status: 'up' }] } });
  app.setCollect(async () => ({ monitors: [{ id: '1', status: 'down' }] }));
  app.api.notifications.create = async () => { throw new Error('OS unavailable'); };
  assert.equal((await app.send({ type: 'save', config })).ok, true);
  assert.equal(app.data.snapshot.monitors[0].status, 'down');
});

test('successful host switches release the old permission only after the new connection is saved', async () => {
  const app = await background({ config });
  const next = { ...config, url: 'https://new-kuma.example' };
  const remove = app.api.permissions.remove;
  app.api.permissions.remove = async value => {
    assert.equal(app.data.config.url, next.url);
    return remove(value);
  };
  assert.equal((await app.send({ type: 'save', config: next })).ok, true);
  assert.deepEqual(app.removed[0].origins, ['https://kuma.example/*']);
  app.api.permissions.remove = remove;
  assert.equal((await app.send({ type: 'disconnect' })).ok, true);
  assert.deepEqual(app.removed[1].origins, ['https://new-kuma.example/*']);
  assert.deepEqual(app.data, {});
});
test('failed switches retain working host access; same host patterns and first connections are not revoked', async () => {
  const failed = await background({ config });
  failed.setCollect(async () => { throw new Error('Login failed'); });
  assert.equal((await failed.send({ type: 'save', config: { ...config, url: 'https://new-kuma.example' } })).ok, false);
  assert.equal(failed.removed.length, 0);
  assert.equal(failed.data.config.url, config.url);
  for (const url of [config.url, 'https://kuma.example:8443/base']) {
    const sameHost = await background({ config });
    assert.equal((await sameHost.send({ type: 'save', config: { ...config, url, slug: 'different' } })).ok, true);
    assert.equal(sameHost.removed.length, 0);
  }
  const first = await background();
  assert.equal((await first.send({ type: 'save', config })).ok, true);
  assert.equal(first.removed.length, 0);
});

test('permission cleanup failures do not report a successful host switch as a failed login', async () => {
  const app = await background({ config });
  app.api.permissions.remove = async () => { throw new Error('Permission cleanup unavailable'); };
  app.setCollect(async () => ({ monitors: [{ id: 'new', status: 'up' }] }));
  const next = { ...config, url: 'https://new-kuma.example' };
  const response = await app.send({ type: 'save', config: next });
  assert.equal(response.ok, true);
  assert.equal(app.data.config.url, next.url);
  assert.equal(app.data.snapshot.monitors[0].id, 'new');
});

test('saving stale Options settings preserves active snooze and suppresses transitions during save', async () => {
  const app = await background({ config, snapshot: { monitors: [{ id: '1', status: 'up' }] } });
  await app.send({ type: 'snooze', enabled: true });
  const until = app.data.config.snoozeUntil;
  assert.ok(until > Date.now());
  app.setCollect(async () => ({ monitors: [{ id: '1', status: 'down' }] }));
  assert.equal((await app.send({ type: 'save', config: { ...config, snoozeUntil: 0, interval: 5 } })).ok, true);
  assert.equal(app.data.config.snoozeUntil, until);
  assert.equal(app.data.config.interval, 5);
  assert.equal(app.notifications.length, 0);
  assert.equal(app.data.snapshot.monitors[0].alertStatus, 'down');
});
test('saving stale Options settings cannot reinstate a resumed or disconnected snooze', async () => {
  const stale = { ...config, snoozeUntil: Date.now() + 3600000 };
  const app = await background({ config: stale, snapshot: { monitors: [{ id: '1', status: 'up' }] } });
  await app.send({ type: 'snooze', enabled: false });
  app.setCollect(async () => ({ monitors: [{ id: '1', status: 'down' }] }));
  assert.equal((await app.send({ type: 'save', config: stale })).ok, true);
  assert.equal(app.data.config.snoozeUntil, 0);
  assert.equal(app.notifications.length, 1);
  await app.send({ type: 'disconnect' });
  assert.equal((await app.send({ type: 'save', config: stale })).ok, true);
  assert.equal(app.data.config.snoozeUntil, 0);
});

test('global snooze hides the badge immediately and through refresh until resume or expiry', async () => {
  const monitors = [{ id: '1', status: 'down' }];
  const app = await background({ config, snapshot: { monitors } });
  let text = '1';
  app.api.action.setBadgeText = async badge => { text = badge.text; };
  app.setCollect(async () => ({ monitors: [...monitors, { id: '2', status: 'down' }] }));
  await app.send({ type: 'snooze', enabled: true });
  assert.equal(text, '');
  await app.send({ type: 'refresh' });
  assert.equal(text, '');
  await app.send({ type: 'snooze', enabled: false });
  assert.equal(text, '2');
  await app.send({ type: 'snooze', enabled: true });
  app.data.config.snoozeUntil = Date.now();
  await app.send({ type: 'refresh' });
  assert.equal(text, '2');
});

test('snooze accepts only supported durations and resume clears the deadline', async () => {
  const app = await background({ config });
  for (const hours of [1, 4, 8]) {
    const start = Date.now();
    assert.ok((await app.send({ type: 'snooze', enabled: true, hours })).ok);
    const base = app.data.config.snoozeUntil - hours * 3600000;
    assert.ok(start <= base && base <= Date.now());
  }
  assert.equal((await app.send({ type: 'snooze', enabled: true, hours: 2 })).ok, false);
  await app.send({ type: 'snooze', enabled: false });
  assert.equal(app.data.config.snoozeUntil, 0);
});

test('monitor alert choices affect only that monitor and reset on source changes', async () => {
  const monitors = status => ['1', '2'].map(id => ({ id, name: 'Server ' + id, status }));
  const app = await background({ config, snapshot: { monitors: monitors('up') } });
  const choose = action => app.send({ type: 'monitor-alerts', id: '1', action, source: sourceKey(config) });
  for (const hours of [1, 4, 6]) {
    const start = Date.now();
    assert.ok((await choose(hours)).ok);
    const base = app.data.snapshot.monitorAlerts['1'] - hours * 3600000;
    assert.ok(start <= base && base <= Date.now());
  }
  assert.equal((await choose(8)).ok, false);
  app.setCollect(async () => ({ monitors: monitors('down') }));
  await app.send({ type: 'refresh' });
  assert.equal(app.notifications[0].message, 'Server 2: down');
  assert.equal(badge(app.data.snapshot).text, '1');
  await choose('resume');
  assert.equal(badge(app.data.snapshot).text, '2');
  await choose('ignore');
  assert.equal(badge(app.data.snapshot).text, '1');
  app.setCollect(async () => ({ monitors: monitors('up') }));
  await app.send({ type: 'save', config });
  assert.equal(app.notifications[1].message, 'Server 2: recovered');
  await choose('resume');
  assert.equal(app.data.snapshot.monitorAlerts['1'], undefined);
  await choose('ignore');
  await app.send({ type: 'save', config: { ...config, slug: 'other' } });
  assert.equal(app.data.snapshot.monitorAlerts, undefined);
  assert.equal((await choose('ignore')).ok, false);
});

test('snooze reminders wait for a successful check and fire once across restarts', async () => {
  const monitors = [{ id: '1', name: 'API', status: 'down' }];
  const app = await background({ config, snapshot: { monitors: [{ ...monitors[0], status: 'up' }] } });
  await app.send({ type: 'snooze', enabled: true, hours: 4 });
  app.setCollect(async () => ({ monitors }));
  await app.send({ type: 'refresh' });
  assert.equal(app.notifications.length, 0);
  app.data.snapshot.updatedAt = 100;
  app.data.config.snoozeUntil = 200;
  app.setCollect(async () => { throw new Error('Offline'); });
  await app.send({ type: 'refresh' });
  assert.equal(app.notifications.length, 0);
  const reopened = await background(app.data);
  reopened.setCollect(async () => ({ monitors }));
  await reopened.send({ type: 'refresh' });
  await reopened.send({ type: 'refresh' });
  assert.equal(reopened.notifications.length, 1);
  assert.equal(reopened.notifications[0].message, 'API: still down after snooze');
});

test('per-monitor expiry survives failures and combines with new outages on save', async () => {
  const monitors = ['API', 'Web', 'Mail'].map((name, i) => ({ id: String(i), name, status: 'down' }));
  const snapshot = { updatedAt: 100, monitors: [monitors[0], { ...monitors[1], status: 'up' }, monitors[2]],
    monitorAlerts: { 0: 200, 2: 'ignore' } };
  const app = await background({ config, snapshot });
  app.setCollect(async () => { throw new Error('Offline'); });
  await app.send({ type: 'refresh' });
  app.setCollect(async () => ({ monitors }));
  await app.send({ type: 'save', config });
  await app.send({ type: 'refresh' });
  assert.equal(app.notifications.length, 1);
  assert.equal(app.notifications[0].message, 'API: still down after snooze\nWeb: down');
  assert.deepEqual(app.data.snapshot.monitorAlerts, { 2: 'ignore' });
});

async function failChecks(app, count) {
  app.setCollect(async () => { throw new Error('Fixture offline'); });
  for (let i = 0; i < count; i++) assert.ok((await app.send({ type: 'refresh' })).ok);
}

test('connection alerts persist across restarts, fire once after three failures and reset on success', async () => {
  const snapshot = { updatedAt: 100, monitors: [{ id: '1', status: 'down' }], clearedDownCount: 1 };
  const app = await background({ config, snapshot });
  await failChecks(app, 2);
  assert.equal(app.notifications.length, 0);
  const reopened = await background(app.data);
  await failChecks(reopened, 2);
  assert.equal(reopened.notifications.length, 1);
  assert.equal(reopened.notifications[0].id, 'kuma-connection');
  assert.match(reopened.notifications[0].message, /3 consecutive checks/);
  assert.deepEqual(reopened.data.snapshot.monitors, snapshot.monitors);
  assert.equal(reopened.data.snapshot.updatedAt, 100);
  assert.equal(badge(reopened.data.snapshot).text, '?');
  let opened = false;
  reopened.api.runtime.openOptionsPage = async () => { opened = true; };
  await reopened.api.notifications.onClicked.listeners[0]('kuma-connection');
  assert.ok(opened);
  const again = await background(reopened.data);
  await failChecks(again, 1);
  assert.equal(again.notifications.length, 0);
  again.setCollect(async () => ({ monitors: snapshot.monitors }));
  await again.send({ type: 'refresh' });
  assert.equal(badge(again.data.snapshot).text, '');
  await failChecks(again, 3);
  assert.equal(again.notifications.length, 1);
});

test('connection alerts honor global snooze, permissions, consent and their own preference', async () => {
  for (const settings of [{ outages: false }, { connectionAlerts: false }]) {
    const app = await background({ config: { ...config, ...settings } });
    await failChecks(app, 4);
    assert.equal(app.notifications.length, 0);
  }
  const revoked = await background({ config: { ...config, mode: 'private' } }, { consent: false });
  await failChecks(revoked, 4);
  assert.equal(revoked.notifications.length, 0);
  assert.equal(revoked.data.snapshot.failedChecks, undefined);
  const app = await background({ config: { ...config, connectionAlerts: true, outages: false, recoveries: false } });
  await app.send({ type: 'snooze', enabled: true });
  await failChecks(app, 3);
  assert.equal(app.notifications.length, 0);
  await app.send({ type: 'snooze', enabled: false });
  app.api.permissions.contains = async () => false;
  await failChecks(app, 1);
  assert.equal(app.notifications.length, 0);
  app.api.permissions.contains = async () => true;
  await failChecks(app, 1);
  assert.equal(app.notifications.length, 1);
});

test('connection failures are scoped to the saved source and notification errors preserve the check error', async () => {
  const app = await background({ config });
  await failChecks(app, 2);
  app.setCollect(async () => ({ monitors: [] }));
  await app.send({ type: 'save', config: { ...config, slug: 'other' } });
  await failChecks(app, 2);
  assert.equal(app.notifications.length, 0);
  app.api.notifications.create = async () => { throw new Error('OS unavailable'); };
  await failChecks(app, 1);
  assert.equal(app.data.snapshot.error, 'Fixture offline');
  assert.equal(app.data.snapshot.failedChecks, 3);
});

test('outage start survives a failed check and same-source save but not a source switch', async () => {
  const monitors = [{ id: '1', status: 'down', downSince: 100 }];
  const app = await background({ config, snapshot: { monitors, updatedAt: 200 } });
  await failChecks(app, 1);
  assert.equal(app.data.snapshot.updatedAt, 200);
  assert.equal(app.data.snapshot.monitors[0].downSince, 100);
  app.setCollect(async () => ({ monitors: [{ id: '1', status: 'down' }] }));
  await app.send({ type: 'save', config });
  assert.equal(app.data.snapshot.monitors[0].downSince, 100);
  await app.send({ type: 'save', config: { ...config, slug: 'other' } });
  assert.equal(app.data.snapshot.monitors[0].downSince, app.data.snapshot.updatedAt);
});
