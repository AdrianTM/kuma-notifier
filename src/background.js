import { api, authenticationConsentGranted, requireAuthenticationConsent } from './browser.js';
import { validateConfig, sourceKey, hostPermission, transitions, carryAlertState, carryBadgeState, downCount, badge, monitorUrl } from './core.js';
import { privateSnapshot, publicSnapshot } from './kuma.js';

let queue = Promise.resolve();
function serialize(task) {
  const result = queue.then(task);
  queue = result.catch(() => {});
  return result;
}
async function paint(snapshot) {
  const info = badge(snapshot);
  await Promise.all([api.action.setBadgeText({ text: info.text }), api.action.setBadgeBackgroundColor({ color: info.color }), api.action.setTitle({ title: info.title })]);
}
async function schedule(config) {
  await api.alarms.create('refresh', { periodInMinutes: config.interval, delayInMinutes: config.interval });
}
async function collect(config, token, credentials) {
  validateConfig(config);
  if (config.mode === 'private') await requireAuthenticationConsent();
  return config.mode === 'public' ? publicSnapshot(config) : privateSnapshot(config, credentials || { token });
}
async function notify(changes) {
  if (!changes.length || !await api.permissions.contains({ permissions: ['notifications'] })) return;
  const down = changes.filter(m => m.status === 'down').length;
  const up = changes.length - down;
  await api.notifications.create('kuma-status', {
    type: 'basic', iconUrl: api.runtime.getURL('icons/icon-128.png'),
    title: [down && `${down} monitor${down === 1 ? '' : 's'} down`, up && `${up} recovered`].filter(Boolean).join(' · '),
    message: changes.slice(0, 5).map(m => `${m.name}: ${m.status === 'up' ? 'recovered' : 'down'}`).join('\n') + (changes.length > 5 ? `\n…and ${changes.length - 5} more` : ''),
  });
}
async function refresh() {
  const { config, token, snapshot } = await api.storage.local.get(['config', 'token', 'snapshot']);
  if (!config?.url) return;
  try {
    const result = await collect(config, token);
    const next = carryBadgeState(snapshot, { monitors: carryAlertState(snapshot?.monitors, result.monitors), updatedAt: Date.now(), error: null });
    const changes = transitions(snapshot?.monitors, next.monitors, config, next.updatedAt, next.monitorAlerts);
    await api.storage.local.set({ snapshot: next });
    await paint(next);
    // Notification permission or OS errors must not turn a successful refresh into a connection failure.
    await notify(changes).catch(() => {});
    return next;
  } catch (error) {
    const next = carryBadgeState(snapshot, { monitors: snapshot?.monitors || [], updatedAt: snapshot?.updatedAt || null, error: error.message });
    await api.storage.local.set({ snapshot: next });
    await paint(next);
    return next;
  }
}
async function handle(message) {
  if (message.type === 'refresh') return refresh();
  if (message.type === 'save') {
    const config = validateConfig(message.config);
    const origin = hostPermission(config.url);
    if (!await api.permissions.contains({ origins: [origin] })) throw new Error('Grant access to this Kuma host before connecting.');
    const previous = await api.storage.local.get(['config', 'token', 'snapshot']);
    // Snooze belongs to the popup, not the potentially stale Options form.
    config.snoozeUntil = previous.config?.snoozeUntil || 0;
    const same = previous.config && sourceKey(previous.config) === sourceKey(config);
    const credentials = message.credentials?.username && message.credentials?.password ? message.credentials : undefined;
    const result = await collect(config, same ? previous.token : undefined, credentials);
    const before = same ? previous.snapshot?.monitors : null;
    const monitors = carryAlertState(before, result.monitors);
    const snapshot = carryBadgeState(same ? previous.snapshot : null, { monitors, updatedAt: Date.now(), error: null });
    const changes = transitions(before, monitors, config, snapshot.updatedAt, snapshot.monitorAlerts);
    await api.storage.local.set({ config, snapshot, token: config.mode === 'private' ? result.token || null : null });
    await schedule(config);
    await paint(snapshot);
    await notify(changes).catch(() => {});
    if (previous.config?.url) {
      const oldOrigin = hostPermission(previous.config.url);
      // The new connection is already saved. Permission cleanup must not make
      // Options report a failed login or keep its password fields populated.
      if (oldOrigin !== origin) await api.permissions.remove({ origins: [oldOrigin] }).catch(() => {});
    }
    return snapshot;
  }
  if (message.type === 'clear-badge' || message.type === 'restore-badge') {
    const { config, snapshot } = await api.storage.local.get(['config', 'snapshot']);
    if (!config || !snapshot) return;
    const next = { ...snapshot };
    if (message.type === 'clear-badge') {
      if (snapshot.error || !downCount(snapshot)) throw new Error('There is no current down-count badge to clear.');
      if (message.count !== downCount(snapshot) || message.source !== sourceKey(config)) throw new Error('The connection or down count changed. Review the latest results and try again.');
      next.clearedDownCount = downCount(snapshot);
    } else delete next.clearedDownCount;
    await api.storage.local.set({ snapshot: next });
    await paint(next);
  }
  if (message.type === 'monitor-alerts') {
    const { config, snapshot } = await api.storage.local.get(['config', 'snapshot']);
    const { id, action } = message;
    if (!config || sourceKey(config) !== message.source || !snapshot?.monitors.some(m => m.id === id)) {
      throw new Error('The monitor or connection changed. Try again.');
    }
    const monitorAlerts = { ...snapshot.monitorAlerts };
    if (action === 'resume') delete monitorAlerts[id];
    else if (action === 'ignore') monitorAlerts[id] = 'ignore';
    else if ([1, 4, 6].includes(action)) monitorAlerts[id] = Date.now() + action * 3600000;
    else throw new Error('Invalid monitor alert option.');
    const next = carryBadgeState(snapshot, { ...snapshot, monitorAlerts });
    await api.storage.local.set({ snapshot: next });
    await paint(next);
  }
  if (message.type === 'snooze') {
    const { config } = await api.storage.local.get('config');
    if (!config) return;
    const { hours = 1 } = message;
    if (![1, 4, 8].includes(hours)) throw new Error('Invalid snooze duration.');
    config.snoozeUntil = message.enabled ? Date.now() + hours * 3600000 : 0;
    await api.storage.local.set({ config });
  }
  if (message.type === 'disconnect') {
    const { config } = await api.storage.local.get('config');
    await api.alarms.clear('refresh');
    await api.storage.local.remove(['config', 'snapshot', 'token']);
    await paint(null);
    if (config?.url) await api.permissions.remove({ origins: [hostPermission(config.url)] });
  }
}
api.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== api.runtime.id) return false;
  serialize(() => handle(message)).then(value => respond({ ok: true, value }), error => respond({ ok: false, error: error.message }));
  return true;
});
api.alarms.onAlarm.addListener(alarm => { if (alarm.name === 'refresh') serialize(refresh); });
async function stopAccountPolling() {
  await api.storage.local.remove('token');
  await api.alarms.clear('refresh');
  const { snapshot } = await api.storage.local.get('snapshot');
  const error = 'Authentication consent was removed. Reconnect in Settings or use a public status page.';
  const next = { ...snapshot, monitors: snapshot?.monitors || [], error };
  if (snapshot?.error !== error) await api.storage.local.set({ snapshot: next });
  await paint(next);
}
async function canPoll(config) {
  if (config.mode !== 'private' || await authenticationConsentGranted()) return true;
  await stopAccountPolling();
  return false;
}
async function start() {
  const { config } = await api.storage.local.get('config');
  if (!config?.url) return paint(null);
  if (!await canPoll(config)) return;
  await schedule(config);
  await refresh();
}
api.runtime.onInstalled.addListener(() => serialize(start));
api.runtime.onStartup.addListener(() => serialize(start));
async function notificationClicked(id) {
  if (id !== 'kuma-status') return;
  const { config } = await api.storage.local.get('config');
  if (config) await api.tabs.create({ url: monitorUrl(config) });
}
function registerNotificationClick() {
  const event = api.notifications?.onClicked;
  if (event && !event.hasListener(notificationClicked)) event.addListener(notificationClicked);
}
registerNotificationClick();
api.permissions.onAdded.addListener(registerNotificationClick);
api.permissions.onRemoved.addListener(permissions => {
  if (permissions.data_collection?.includes('authenticationInfo')) serialize(async () => {
    const { config } = await api.storage.local.get('config');
    if (config?.mode === 'private') await stopAccountPolling();
  });
});
// Event pages/workers can restart without onStartup or onInstalled, and alarms
// may have been cleared while the extension was disabled. Do not move an
// existing alarm's deadline on every worker wake.
async function ensurePolling() {
  const { config } = await api.storage.local.get('config');
  if (!config?.url || !await canPoll(config) || await api.alarms.get('refresh')) return;
  await schedule(config);
}
serialize(ensurePolling).catch(error => console.error('Could not restore monitoring alarm:', error.message));
