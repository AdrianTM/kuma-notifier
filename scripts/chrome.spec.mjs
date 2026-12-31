// Run via npm run smoke:chrome. Each test loads the unmodified MV3 build in a fresh profile.
import { test as base, expect, chromium } from '@playwright/test';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';

const test = base.extend({
  extension: async ({}, use) => {
    if (!process.env.KUMA_SMOKE_XVFB) throw new Error('Run npm run smoke:chrome to isolate the permission prompt.');
    const path = resolve('dist/chrome');
    const context = await chromium.launchPersistentContext('', {
      channel: 'chromium', headless: false,
      args: [`--disable-extensions-except=${path}`, `--load-extension=${path}`],
    });
    try {
      const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker', { timeout: 10000 });
      expect(worker.url()).toMatch(/^chrome-extension:\/\/[a-p]{32}\/background\.js$/);
      const page = context.pages()[0];
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      const open = name => page.goto(new URL(name + '.html', worker.url()).href);
      await open('popup');
      await expect(page.locator('#welcome')).toBeVisible();
      await open('options');
      expect(await page.evaluate(() => chrome.permissions.getAll())).toMatchObject({ origins: [] });
      await use({ page, open });
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  },
});

async function connect(page, url, count) {
  await page.locator('#url').fill(url);
  await page.locator('#save').click();
  await expect(page.locator('#result')).toHaveText('Connecting…');
  // Chrome's native permission prompt defaults to Cancel. Allow time for the
  // accept button to become enabled, then target only this window on Xvfb.
  const window = execFileSync('xdotool', ['search', '--onlyvisible', '--name', '^Kuma Notifier settings - '], { encoding: 'utf8' }).trim();
  expect(window).toMatch(/^\d+$/);
  execFileSync('xdotool', ['sleep', '1', 'key', '--window', window, 'Tab', 'Return']);
  await expect(page.locator('#result')).toHaveText(`Connected. ${count} monitors loaded.`, { timeout: 30000 });
  expect(await page.evaluate(() => chrome.permissions.contains({
    origins: ['http://127.0.0.1/*'], permissions: ['notifications'],
  }))).toBe(true);
  expect(await page.evaluate(() => chrome.alarms.get('refresh'))).toMatchObject({ periodInMinutes: 1 });
}

async function disconnect({ page, open }) {
  if (!page.url().endsWith('/options.html')) await open('options');
  await page.locator('#disconnect').click();
  await expect(page.locator('#result')).toHaveText(/Disconnected/);
  await expect(page.locator('#username')).toHaveValue('');
  await expect(page.locator('#password')).toHaveValue('');
  expect(await page.evaluate(() => chrome.storage.local.get())).toEqual({});
  expect(await page.evaluate(() => chrome.alarms.get('refresh'))).toBeUndefined();
  expect(await page.evaluate(() => chrome.permissions.getAll())).toMatchObject({ origins: [] });
  await open('popup');
  await expect(page.locator('#welcome')).toBeVisible();
}

async function refresh(page) {
  await page.locator('#refresh').click();
  await expect(page.locator('#refresh')).toBeEnabled();
  await expect(page.locator('#error')).toBeHidden();
}

test('public page discovery, outage, badge, filters, snooze, offline cache and recovery', async ({ extension }) => {
  const { page, open } = extension;
  const monitors = [{ id: 1, name: 'API server' }, { id: 2, name: 'Website' }];
  const statuses = [1, 1];
  let offline = false;
  const server = createServer((req, res) => {
    if (offline) return res.writeHead(503).end();
    if (req.url === '/kuma/') {
      return res.writeHead(200, { 'Content-Type': 'text/html' }).end('<link rel="manifest" href="api/status-page/main/manifest.json">');
    }
    const group = { publicGroupList: [{ name: 'Production', monitorList: monitors }] };
    const history = { heartbeatList: Object.fromEntries(monitors.map(({ id }, i) => [id, [{ status: statuses[i], ping: 8 }]])) };
    const paths = { '/kuma/api/status-page/main': group, '/kuma/api/status-page/heartbeat/main': history };
    if (!paths[req.url]) return res.writeHead(404).end();
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(paths[req.url]));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const url = `http://127.0.0.1:${server.address().port}/kuma/`;
    await page.locator('#mode').selectOption('public');
    await page.locator('#url').fill('http://kuma.example/status/main');
    await page.locator('#save').click();
    await expect(page.locator('#result')).toContainText('Use HTTPS');
    await connect(page, url, 2);
    const data = await page.evaluate(() => chrome.storage.local.get());
    expect(data.config).toMatchObject({ slug: 'main', publicUrl: url, url: url.slice(0, -1) });
    expect(data.token).toBeNull();
    await open('popup');
    const names = page.locator('.monitor-name');
    const badge = () => page.evaluate(() => chrome.action.getBadgeText({}));
    await expect(names).toHaveText(['API server', 'Website']);
    await page.locator('#search').fill('web');
    await expect(names).toHaveText(['Website']);
    await page.locator('#search').fill('');

    statuses[0] = 0;
    await refresh(page);
    await expect.poll(badge).toBe('1');
    await expect(page.locator('.status.outage')).toHaveText(/^Down for /);
    await page.locator('#filter').selectOption('problems');
    await expect(names).toHaveText(['API server']);
    await page.locator('#clear-badge').click();
    await expect.poll(badge).toBe('');
    await page.reload();
    await expect(page.locator('#clear-badge')).toHaveText('Show badge');
    await page.locator('#clear-badge').click();
    await expect.poll(badge).toBe('1');
    await page.locator('#clear-badge').click();
    await expect.poll(badge).toBe('');
    statuses[1] = 0;
    await refresh(page);
    await expect.poll(badge).toBe('2');

    const alerts = page.getByLabel('Alerts for API server');
    await alerts.selectOption('ignore');
    await expect.poll(badge).toBe('1');
    await page.locator('#filter').selectOption('ignored');
    await expect(names).toHaveText(['API server']);
    await alerts.selectOption('6');
    await expect.poll(badge).toBe('1');
    await page.locator('#filter').selectOption('snoozed');
    await expect(names).toHaveText(['API server']);
    await alerts.selectOption('resume');
    await expect(names).toHaveCount(0);
    await page.locator('#filter').selectOption('all');
    for (const hours of [1, 4, 8]) {
      await page.locator('#snooze').selectOption(String(hours));
      await expect(page.locator('#resume')).toBeVisible();
      await expect.poll(badge).toBe('');
      await expect(page.locator('#badge-controls')).toBeHidden();
      const until = await page.evaluate(async () => (await chrome.storage.local.get('config')).config.snoozeUntil);
      expect(Math.abs(until - Date.now() - hours * 3600000)).toBeLessThan(5000);
      await page.locator('#resume').click();
      await expect(page.locator('#snooze')).toBeVisible();
      await expect.poll(badge).toBe('2');
    }

    offline = true;
    await refresh(page);
    await expect.poll(badge).toBe('?');
    await expect(page.locator('#connection')).toContainText('last known results');
    await expect(names).toHaveCount(2);
    offline = false;
    statuses.fill(1);
    await refresh(page);
    await expect.poll(badge).toBe('');
    await expect(page.locator('.stat.up b')).toHaveText('2');
    await expect(page.locator('.status.outage')).toHaveCount(0);
    await expect(page.locator('#connection')).toBeHidden();
    await disconnect(extension);
  } finally {
    server.close();
    server.closeAllConnections();
  }
});

test('account login, service worker restart, token refresh and failed replacement', async ({ extension }) => {
  const { page, open } = extension;
  const fixture = spawn(process.execPath, ['scripts/mock-kuma.mjs'], { stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    const lines = createInterface({ input: fixture.stdout });
    const [url] = await once(lines, 'line');
    await page.locator('#username').fill('demo');
    await page.locator('#password').fill('fixture-password');
    await connect(page, url, 1);
    const data = await page.evaluate(() => chrome.storage.local.get());
    expect(data.token).toBe('fixture-token');
    expect(JSON.stringify(data)).not.toMatch(/fixture-password|must-not-be-stored/);
    await expect(page.locator('#password')).toHaveValue('');
    await open('popup');
    await page.locator('#search').fill('Production');
    await expect(page.locator('.monitor-name')).toHaveText('Private service');

    // A cold worker must recreate a missing polling alarm and reuse the saved token.
    const session = await page.context().newCDPSession(page);
    const { targetInfos } = await session.send('Target.getTargets');
    const worker = targetInfos.find(t => t.type === 'service_worker' && t.url === new URL('background.js', page.url()).href);
    expect(worker).toBeDefined();
    expect(await page.evaluate(() => chrome.alarms.clear('refresh'))).toBe(true);
    await session.send('Target.closeTarget', { targetId: worker.targetId });
    const background = () => page.evaluate(() => chrome.runtime.getContexts({ contextTypes: ['BACKGROUND'] }));
    await expect.poll(background).toHaveLength(0);
    await refresh(page);
    await expect.poll(background).toHaveLength(1);
    await expect.poll(() => page.evaluate(() => chrome.alarms.get('refresh'))).toMatchObject({ periodInMinutes: 1 });
    expect(await (await fetch(url)).json()).toEqual({ passwordLogins: 1, tokenLogins: 1 });

    await open('options');
    await page.locator('#username').fill('demo');
    await page.locator('#password').fill('wrong');
    await page.locator('#save').click();
    await expect(page.locator('#result')).toContainText('Sign-in failed');
    expect(await page.evaluate(async () => (await chrome.storage.local.get()).token)).toBe('fixture-token');
    await disconnect(extension);
  } finally {
    fixture.kill();
  }
});
