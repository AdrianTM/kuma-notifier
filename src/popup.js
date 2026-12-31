import { api } from './browser.js';
import { monitorUrl, countedMonitors, badgeDownCount, badgeCleared, sourceKey, outageDuration } from './core.js';
const $ = id => document.getElementById(id);
let config, snapshot;
const priority = { down: 0, pending: 1, unknown: 2, maintenance: 3, up: 4, paused: 5 };
function element(tag, className, text) { const node = document.createElement(tag); node.className = className; if (text != null) node.textContent = text; return node; }
function alertState(id) {
  const value = snapshot.monitorAlerts?.[id];
  return value === 'ignore' ? 'ignored' : value > Date.now() ? 'snoozed' : '';
}
function alertMenu(monitor) {
  const menu = element('select', 'monitor-alerts');
  const state = alertState(monitor.id);
  const label = state === 'ignored' ? 'Ignored' : state === 'snoozed' ? 'Snoozed' : 'Alerts';
  menu.setAttribute('aria-label', `Alerts for ${monitor.name}`);
  menu.title = state === 'snoozed' ? `Snoozed until ${new Date(snapshot.monitorAlerts[monitor.id]).toLocaleString()}` : `${label} · ${monitor.name}`;
  const placeholder = new Option(label, '', true, true);
  placeholder.disabled = placeholder.hidden = true;
  menu.add(placeholder);
  if (state) menu.add(new Option('Resume', 'resume'));
  if (state !== 'ignored') menu.add(new Option('Ignore', 'ignore'));
  for (const hours of [1, 4, 6]) menu.add(new Option(`Snooze ${hours}h`, hours));
  const source = sourceKey(config);
  menu.addEventListener('change', () => {
    const action = Number(menu.value) || menu.value;
    menu.value = '';
    send({ type: 'monitor-alerts', id: monitor.id, action, source });
  });
  return menu;
}
function render() {
  $('welcome').hidden = Boolean(config);
  $('connected').hidden = !config;
  const snoozed = config?.snoozeUntil > Date.now();
  $('snooze').hidden = !config || snoozed;
  $('resume').hidden = !snoozed;
  if (snoozed) $('resume').title = `Snoozed until ${new Date(config.snoozeUntil).toLocaleString()}`;
  if (!config) return;
  $('instance').textContent = new URL(config.url).host;
  const monitors = snapshot?.monitors || [];
  const counted = countedMonitors(snapshot);
  const cleared = badgeCleared(snapshot);
  $('badge-controls').hidden = snoozed || Boolean(snapshot?.error) || !badgeDownCount(snapshot);
  $('clear-badge').textContent = cleared ? 'Show badge' : 'Clear badge';
  $('badge-hint').textContent = cleared ? 'Hidden until down count changes' : 'Until down count changes';
  $('summary').replaceChildren(...['down', 'up', 'other'].map(status => {
    const count = counted.filter(m => status === 'other' ? !['up', 'down'].includes(m.status) : m.status === status).length;
    const tile = element('div', `stat ${status}`); tile.append(element('b', '', count), document.createTextNode(status === 'other' ? 'Other states' : status === 'up' ? 'Up' : 'Down')); return tile;
  }));
  const stale = snapshot?.updatedAt && Date.now() - snapshot.updatedAt > (config.interval * 2 + 1) * 60000;
  $('connection').textContent = snapshot?.error ? `${snapshot.error} Showing last known results.` : stale ? 'Updates are overdue. These results may be stale.' : '';
  $('connection').hidden = !snapshot?.error && !stale;
  const query = $('search').value.toLowerCase();
  const filter = $('filter').value;
  const visible = monitors.filter(m => {
    if (!`${m.name} ${m.group}`.toLowerCase().includes(query)) return false;
    if (filter === 'all') return true;
    if (filter === 'ignored' || filter === 'snoozed') return alertState(m.id) === filter;
    if (alertState(m.id) === 'ignored') return false;
    return filter === 'problems' ? ['down', 'pending', 'unknown'].includes(m.status) : m.status === filter;
  }).sort((a, b) => priority[a.status] - priority[b.status] || a.name.localeCompare(b.name));
  $('monitors').replaceChildren(...visible.map(m => {
    const link = element('a', 'monitor'); link.href = monitorUrl(config, m.id); link.target = '_blank'; link.rel = 'noopener noreferrer';
    const info = element('span', 'monitor-info');
    const details = [m.group, m.ping != null ? `${m.ping} ms` : '', m.uptime != null ? `${(m.uptime * 100).toFixed(2)}% · 24h` : ''].filter(Boolean).join(' · ');
    info.append(element('span', 'monitor-name', m.name), element('span', 'monitor-detail', m.status === 'down' && m.message ? m.message : details || 'No recent metrics'));
    link.title = [m.name, m.message, m.time ? `Last heartbeat: ${m.time} UTC` : ''].filter(Boolean).join('\n');
    const status = element('span', 'status', m.status);
    if (m.status === 'down' && Number.isFinite(m.downSince) && snapshot.updatedAt) {
      status.classList.add('outage');
      status.textContent = `Down for ${outageDuration(m.downSince, snapshot.updatedAt)}`;
      link.title += `\nFirst observed down: ${new Date(m.downSince).toLocaleString()}\nLast checked: ${new Date(snapshot.updatedAt).toLocaleString()}`;
    }
    link.append(element('span', `dot ${m.status}`), info, status);
    const row = element('li', 'monitor-row');
    row.append(link, alertMenu(m));
    return row;
  }));
  $('empty').hidden = visible.length > 0;
  $('empty').textContent = monitors.length ? 'No monitors match.' : 'No monitors returned by this connection.';
  $('updated').textContent = snapshot?.updatedAt ? `Updated ${new Date(snapshot.updatedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : 'Waiting for first update';
}
async function load() { ({ config, snapshot } = await api.storage.local.get(['config', 'snapshot'])); render(); }
async function send(message) {
  $('error').hidden = true;
  try { const response = await api.runtime.sendMessage(message); if (!response.ok) throw new Error(response.error); await load(); }
  catch (error) { $('error').textContent = error.message; $('error').hidden = false; }
}
for (const id of ['settings', 'connect']) $(id).addEventListener('click', () => api.runtime.openOptionsPage());
$('search').addEventListener('input', render); $('filter').addEventListener('change', render);
$('dashboard').addEventListener('click', () => api.tabs.create({ url: monitorUrl(config) }));
$('snooze').addEventListener('change', event => {
  const hours = Number(event.target.value);
  event.target.value = '';
  send({ type: 'snooze', enabled: true, hours });
});
$('resume').addEventListener('click', () => send({ type: 'snooze', enabled: false }));
$('clear-badge').addEventListener('click', async () => {
  $('clear-badge').disabled = true;
  await send({ type: badgeCleared(snapshot) ? 'restore-badge' : 'clear-badge', count: badgeDownCount(snapshot), source: sourceKey(config) });
  $('clear-badge').disabled = false;
});
$('refresh').addEventListener('click', async () => { $('refresh').disabled = true; $('refresh').textContent = 'Refreshing…'; await send({ type: 'refresh' }); $('refresh').disabled = false; $('refresh').textContent = 'Refresh'; });
api.storage.onChanged.addListener((_, area) => { if (area === 'local') load(); });
load();
