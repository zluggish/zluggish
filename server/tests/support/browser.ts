import { runtimeFixture } from '#tests/support/runtime';
import { createWebApp } from '#src/http/web-app';
import type { TestContext } from 'node:test';
import { serve } from '@hono/node-server';
import type { BrowserContextOptions, Route } from 'playwright';
import { chromium } from 'playwright';
import { Schema } from 'effect';
import { once } from 'node:events';

export type Replies = Record<string, (route: Route) => Promise<void>>;

export const rider = {
  player_id: 1,
  username: 'rider',
  first_name: 'First',
  last_name: 'Rider',
  role: 'user',
  enabled: 1,
  revision: 1,
  has_password: true,
  password_change_required: false,
  connected: false,
  avatar: null,
};

export async function mockedPage(
  t: TestContext,
  path: string,
  bodies: ReadonlyArray<readonly [string, object]>,
  replies: Replies = {},
  options: BrowserContextOptions = {},
) {
  const web = serve({ fetch: createWebApp(runtimeFixture(t)).fetch, hostname: '127.0.0.1', port: 0 });
  t.after(() => web.close());
  await once(web, 'listening');
  const { port } = Schema.decodeUnknownSync(Schema.Struct({ port: Schema.Finite }))(web.address());
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext({
    viewport: { width: 1300, height: 800 },
    reducedMotion: 'reduce',
    ...options,
  });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);

  const known = new Map<string, object>([
    ['/api/setup', { complete: true, version: '', zwiftVersion: '' }],
    ['/api/me', { user: rider }],
    ['/api/me/profile', { user: rider, birthday: '', avatar: null }],
    ...bodies,
  ]);

  await context.route('**/api/**', async (route) => {
    const { pathname, search } = new URL(route.request().url());
    const reply = replies[`${route.request().method()} ${pathname}${search}`];

    await (reply ? reply(route) : route.fulfill({ json: known.get(pathname) ?? {} }));
  });
  await page.goto(`http://127.0.0.1:${port}${path}`);

  return page;
}
