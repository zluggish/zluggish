import { Resources } from '#src/node/lifecycle/resources';
import { Effect, Scope } from 'effect';
import assert from 'node:assert/strict';
import { test } from 'node:test';

function defer(resources: Resources, dispose: () => void | Promise<void>) {
  Effect.runSync(
    Scope.addFinalizer(
      resources.scope,
      Effect.promise(async () => {
        await dispose();
      }),
    ),
  );
}

await test('cleanup is shared and completes every disposer after a failure', async () => {
  const resources = new Resources();
  const seen: Array<string> = [];
  const gate = Promise.withResolvers<void>();
  defer(resources, () => {
    seen.push('lock');
  });
  defer(resources, () => {
    seen.push('database');
    throw new Error('database close');
  });
  defer(resources, async () => {
    seen.push('worker');
    await gate.promise;
  });
  const first = resources.close();
  assert.equal(resources.close(), first);
  gate.resolve();
  await assert.rejects(first, AggregateError);
  assert.deepEqual(seen, ['worker', 'database', 'lock']);
  await resources.close();
  assert.equal(seen.length, 3);
});

await test('cleanup sees closing state before executing reentrant disposers', async () => {
  const resources = new Resources();
  let reentrant: Promise<void> | undefined;
  defer(resources, () => {
    reentrant = resources.close();
  });
  const closing = resources.close();
  await closing;
  assert.equal(reentrant, closing);
});
