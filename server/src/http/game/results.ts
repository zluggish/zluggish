import type { FormResult, GameSaved } from '#src/dtos/game-app.dto';
import type { RuntimeEnv } from '#src/http/runtime';
import type { Context } from 'hono';

const routes = [/^\/login\/$/, /^\/riders\/(?:add|switch)\/$/, /^\/user\/[^/]+\/$/, /^\/ui\/status\/session$/];

export function browserJson(c: Context) {
  return c.req.header('Accept')?.includes('application/json') && routes.some((route) => route.test(c.req.path));
}

export function gameRedirect(c: Context<RuntimeEnv>, path: string) {
  c.header('Cache-Control', 'no-store');

  if (!browserJson(c)) {
    return c.redirect(path);
  }
  const result: FormResult<GameSaved> = { ok: true, data: {}, redirectTo: path };

  return c.json(result);
}
