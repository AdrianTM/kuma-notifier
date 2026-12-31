export const DEFAULTS = { mode: 'private', url: '', slug: '', interval: 1, outages: true, recoveries: true, connectionAlerts: true, snoozeUntil: 0 };
export function withDefaults(input) {
  const config = { ...DEFAULTS, ...input };
  // Existing profiles inherit their outage preference until they save this setting.
  config.connectionAlerts = input?.connectionAlerts ?? config.outages;
  return config;
}
function pageAddress(input) {
  const url = new URL(input.trim());
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Use an HTTP or HTTPS URL without embedded credentials.');
  if (url.search || url.hash) throw new Error('Use the instance base URL without a query or fragment.');
  return url.pathname === '/' ? url.origin : url.href;
}
export function baseUrl(input) {
  return pageAddress(input).replace(/\/+$/, '');
}
export function requireSecureConnection(input) {
  const url = new URL(input);
  const loopback = url.hostname === 'localhost' || url.hostname === '[::1]' || /^127\./.test(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw new Error('Use HTTPS for remote Kuma servers. HTTP is supported only on localhost for local testing.');
  }
}
export function publicConnection(input, fallbackSlug = '') {
  const page = new URL(input.trim());
  // Copied page URLs can include tracking parameters or an anchor.
  page.search = ''; page.hash = '';
  const address = pageAddress(page.href);
  const path = page.pathname.replace(/\/+$/, '');
  const publicUrl = `${page.origin}${path}`;
  const match = path.match(/^(.*)\/status(?:\/([^/]+))?$/);
  if (match) {
    const slug = match[2] ? decodeURIComponent(match[2]) : 'default';
    if (!/^[a-zA-Z0-9_-]+$/.test(slug)) throw new Error('This URL does not contain a valid status-page slug.');
    return { url: `${page.origin}${match[1]}`, slug, publicUrl };
  }
  if (path.endsWith('/status-page')) return { url: `${page.origin}${path.slice(0, -12)}`, slug: 'default', publicUrl };
  // A directory slash determines how relative manifest links resolve.
  return { url: publicUrl, slug: fallbackSlug.trim(), publicUrl: address };
}
export function connectionFromManifest(pageUrl, href) {
  const page = new URL(pageUrl);
  const manifest = new URL(href, pageUrl);
  const match = manifest.pathname.match(/^(.*)\/api\/status-page\/([a-zA-Z0-9_-]+)\/manifest\.json$/);
  if (manifest.origin !== page.origin || manifest.username || manifest.password || !match) throw new Error('No Kuma status-page information found.');
  return { url: `${manifest.origin}${match[1]}`, slug: match[2], publicUrl: pageAddress(pageUrl) };
}
export function validateConfig(input) {
  const config = withDefaults(input);
  config.url = baseUrl(input.url);
  requireSecureConnection(config.url);
  if (!['private', 'public'].includes(config.mode)) throw new Error('Choose a connection method.');
  if (![1, 2, 5, 10].includes(Number(config.interval))) throw new Error('Choose a valid refresh interval.');
  config.interval = Number(config.interval);
  config.slug = String(config.slug || '').trim();
  if (config.mode === 'public' && !/^[a-zA-Z0-9_-]+$/.test(config.slug)) throw new Error('Enter the status-page slug, for example main.');
  if (config.mode === 'public' && config.publicUrl) {
    config.publicUrl = pageAddress(config.publicUrl);
    if (new URL(config.publicUrl).origin !== new URL(config.url).origin) throw new Error('The status page and instance must use the same host.');
  } else delete config.publicUrl;
  return config;
}
export function sourceKey(config) { return JSON.stringify([config.mode, config.url, config.mode === 'public' ? config.slug : '']); }
export function hostPermission(input) {
  const url = new URL(input);
  // WebExtension match patterns grant a host across ports; explicit ports are
  // not portable between browsers. Keep the connection URL's port separately.
  return `${url.protocol}//${url.hostname}/*`;
}
export function statusOf(monitor, beat) {
  if (monitor.active === false || monitor.active === 0) return 'paused';
  if (monitor.maintenance) return 'maintenance';
  return ({ 0: 'down', 1: 'up', 2: 'pending', 3: 'maintenance' })[beat?.status] || 'unknown';
}
export function newest(beats = []) {
  return beats.reduce((latest, beat) => !latest || String(beat.time) >= String(latest.time) ? beat : latest, null);
}
function groupOf(monitor) {
  // Public pages provide their own group label. Authenticated monitor paths
  // include the monitor itself as the last component; keep only its ancestors.
  if (typeof monitor.group === 'string') return monitor.group;
  if (Array.isArray(monitor.path) && monitor.path.every(part => typeof part === 'string')) return monitor.path.slice(0, -1).join(' / ');
  const suffix = ` / ${monitor.name}`;
  return typeof monitor.pathName === 'string' && monitor.pathName.endsWith(suffix)
    ? monitor.pathName.slice(0, -suffix.length) : '';
}
export function normalize(monitors, heartbeats, uptime = {}) {
  return Object.values(monitors).filter(m => m.type !== 'group').map(m => {
    const beat = newest(heartbeats[m.id]);
    return { id: String(m.id), name: String(m.name || `Monitor ${m.id}`), group: groupOf(m),
      status: statusOf(m, beat), ping: typeof beat?.ping === 'number' ? beat.ping : null,
      message: String(beat?.msg || ''), time: beat?.time || null,
      uptime: typeof uptime[`${m.id}_24`] === 'number' ? uptime[`${m.id}_24`] : null };
  });
}
function alertBaseline(monitor) {
  // Older snapshots can still carry "paused" after a monitor has resumed.
  return monitor?.alertStatus === 'paused' ? monitor.status : monitor?.alertStatus || monitor?.status;
}
export function transitions(previous, current, config, now = Date.now(), monitorAlerts = {}, reminders = new Set()) {
  if (!previous || config.snoozeUntil > now) return [];
  const old = new Map(previous.map(m => [m.id, m]));
  const changes = [];
  for (const m of current) {
    const choice = monitorAlerts[m.id];
    if (choice === 'ignore' || choice > now) continue;
    const before = alertBaseline(old.get(m.id));
    if (m.status === 'down' && config.outages) {
      if (['up', 'pending', 'unknown', 'maintenance', 'paused'].includes(before)) changes.push(m);
      else if (before === 'down' && reminders.has(m.id)) {
        changes.push({ ...m, reminder: true });
      }
    } else if (m.status === 'up' && before === 'down' && config.recoveries) changes.push(m);
  }
  return changes;
}
export function successfulCheck(previous, monitors, config, now = Date.now()) {
  const current = carryAlertState(previous?.monitors, monitors, now, previous?.updatedAt);
  const reminders = new Set();
  if (config.outages && !(config.snoozeUntil > now)) {
    for (const m of previous?.monitors || []) {
      const choice = previous.monitorAlerts?.[m.id];
      if (choice === 'ignore' || choice > now || alertBaseline(m) !== 'down') continue;
      if (m.reminderPending || config.snoozeUntil > previous.updatedAt || choice > previous.updatedAt) reminders.add(m.id);
    }
    // An uncertain poll cannot confirm whether the outage outlasted the snooze.
    for (const m of current) {
      if (reminders.has(m.id) && ['pending', 'unknown'].includes(m.status)) m.reminderPending = true;
    }
  }
  const changes = transitions(previous?.monitors, monitors, config, now, previous?.monitorAlerts, reminders);
  const snapshot = carryBadgeState(previous, { monitors: current, updatedAt: now, error: null });
  return { snapshot, changes };
}
export function carryAlertState(previous, current, now = Date.now(), lastCheck = now) {
  const old = new Map((previous || []).map(m => [m.id, m]));
  return current.map(m => {
    const prior = old.get(m.id);
    const before = alertBaseline(prior);
    const preserve = before && before !== 'paused' && ['pending', 'unknown'].includes(m.status);
    const next = { ...m, alertStatus: preserve ? before : m.status };
    if (next.alertStatus === 'down') {
      // Kuma's latest heartbeat time changes throughout an outage.
      const start = before === 'down' ? prior.downSince ?? lastCheck : now;
      next.downSince = Number.isFinite(start) && start <= now ? start : now;
    }
    return next;
  });
}
export function outageDuration(start, end) {
  const minutes = Math.floor(Math.max(0, end - start) / 60000);
  if (minutes < 1) return '<1m';
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${minutes % 60}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}
export function countedMonitors(snapshot) {
  return (snapshot?.monitors || []).filter(m => snapshot.monitorAlerts?.[m.id] !== 'ignore');
}
export function badgeDownCount(snapshot, now = Date.now()) {
  return countedMonitors(snapshot).filter(m => m.status === 'down' && !(snapshot.monitorAlerts?.[m.id] > now)).length;
}
export function badgeCleared(snapshot) {
  return !snapshot?.error && snapshot?.clearedDownCount > 0 && snapshot.clearedDownCount === badgeDownCount(snapshot);
}
export function carryBadgeState(previous, current) {
  const next = { ...current };
  const choices = current.monitorAlerts ?? previous?.monitorAlerts;
  if (choices) {
    next.monitorAlerts = Object.fromEntries(Object.entries(choices).filter(([, value]) => value === 'ignore' || value > (next.updatedAt || 0)));
  }
  delete next.clearedDownCount;
  // Failed checks do not establish a new count; keep the acknowledgement but
  // always let the connection-error badge show until checks succeed again.
  if (previous?.clearedDownCount > 0 && (next.error || previous.clearedDownCount === badgeDownCount(next))) {
    next.clearedDownCount = previous.clearedDownCount;
  }
  return next;
}
export function badge(snapshot, config, now = Date.now()) {
  if (!snapshot) return { text: '', color: '#64748b', title: 'Kuma Notifier — connect an instance' };
  if (snapshot.error) return { text: '?', color: '#b45309', title: 'Kuma Notifier — connection unavailable; cached results may be stale' };
  const down = config?.snoozeUntil > now ? 0 : badgeDownCount(snapshot, now);
  const cleared = badgeCleared(snapshot);
  const counted = countedMonitors(snapshot);
  const totalDown = counted.filter(m => m.status === 'down').length;
  const uncertain = !totalDown && counted.some(m => ['unknown', 'pending'].includes(m.status));
  return { text: down ? (cleared ? '' : down > 99 ? '99+' : String(down)) : uncertain ? '!' : '',
    color: down ? '#dc2626' : uncertain ? '#b45309' : '#16a34a',
    title: `Kuma Notifier — ${totalDown} down · ${counted.length} monitors${down < totalDown ? ' · alerts snoozed' : ''}${cleared ? ' · badge hidden until count changes' : ''}` };
}
export function monitorUrl(config, id) {
  return config.mode === 'public' ? config.publicUrl || `${config.url}/status/${encodeURIComponent(config.slug)}` : `${config.url}/dashboard${id ? `/${encodeURIComponent(id)}` : ''}`;
}
