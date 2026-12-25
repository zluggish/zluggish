import { t } from '#src/i18n/index';
import { CryptoRepository } from '#src/repositories/crypto.repository';
import { ToolchainProcessError, ToolchainRepository } from '#src/repositories/toolchain.repository';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { platform, tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { test } from 'node:test';

const mebibyte = 1024 ** 2;

const fakeJava = [
  '#!/bin/sh',
  'case "$*" in',
  '  *-XX:+PrintFlagsFinal*)',
  String.raw`    printf '   size_t MaxHeapSize = %s {product} {%s}\n' "$FAKE_HEAP" "$FAKE_ORIGIN"`,
  String.raw`    printf '   size_t SoftMaxHeapSize = 1 {manageable} {ergonomic}\n'`,
  `    echo 'openjdk version "21.0.13" 2026-10-21' >&2`,
  '    exit 0;;',
  '  *-version*)',
  `    echo 'openjdk version "21.0.13" 2026-10-21' >&2`,
  '    exit 0;;',
  'esac',
  'if [ "$FAKE_MODE" = kill ]; then kill -9 $$; fi',
  `echo 'Exception in thread "main" java.lang.OutOfMemoryError: Java heap space' >&2`,
  String.raw`printf '\tat org.jf.smali.smaliTreeWalker.instruction(smaliTreeWalker.java:4658)\n' >&2`,
  'exit 1',
  '',
].join('\n');

function toolsWithJava() {
  const folder = mkdtempSync(resolve(tmpdir(), 'zluggish-toolchain-'));
  const bin = resolve(folder, 'jre', 'jdk', 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(resolve(bin, 'java'), fakeJava);
  chmodSync(resolve(bin, 'java'), 0o755);
  writeFileSync(resolve(folder, 'APKEditor-1.4.9.jar'), '');

  return folder;
}

async function withEnvironment(values: Record<string, string | undefined>, run: () => Promise<void>) {
  const before = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  const assign = (entries: Record<string, string | undefined>) => {
    for (const [key, value] of Object.entries(entries)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  };

  assign(values);

  try {
    await run();
  } finally {
    assign(before);
  }
}

const unix = platform() !== 'win32';
const noHeapOptions = { JDK_JAVA_OPTIONS: undefined, JAVA_TOOL_OPTIONS: undefined };

await test(
  'a Java heap failure is reported as a memory failure, with the stack trace kept for the log',
  { skip: !unix },
  async () => {
    const folder = toolsWithJava();

    try {
      await withEnvironment({ ...noHeapOptions, FAKE_MODE: undefined }, async () => {
        const toolchain = new ToolchainRepository(folder);
        await assert.rejects(
          toolchain.editor(['b', '-i', 'decoded'], { cwd: folder, signal: new AbortController().signal }),
          (failure) => {
            assert.ok(failure instanceof ToolchainProcessError);
            assert.equal(failure.memory, 'heap');
            assert.equal(failure.message, t('toolchain_java_heap_exhausted'));
            assert.match(failure.stderr, /smaliTreeWalker/);

            return true;
          },
        );
      });
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  },
);

await test('a tool stopped by a signal says which signal', { skip: !unix }, async () => {
  const folder = toolsWithJava();

  try {
    await withEnvironment({ ...noHeapOptions, FAKE_MODE: 'kill' }, async () => {
      const toolchain = new ToolchainRepository(folder);
      await assert.rejects(
        toolchain.editor(['b'], { cwd: folder, signal: new AbortController().signal }),
        (failure) => {
          assert.ok(failure instanceof ToolchainProcessError);

          if (failure.memory === null) {
            assert.match(failure.message, /SIGKILL/);
          }

          return true;
        },
      );
    });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

await test('overlapping installs download once, and tools in use are not removed', { skip: !unix }, async (t) => {
  const folder = toolsWithJava();
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const jar = resolve(folder, 'APKEditor-1.4.9.jar');
  rmSync(jar);
  const crypto = new CryptoRepository();
  t.mock.method(crypto, 'sha256FileAsync', () =>
    Promise.resolve('a9cd40df818845456be6d696de6110c89edf4b0a0580cb83438ed6b25a366e67'),
  );
  const fetched = t.mock.method(globalThis, 'fetch', () => Promise.resolve(new Response('editor')));
  const toolchain = new ToolchainRepository(folder, crypto);
  const signal = new AbortController().signal;

  await Promise.all([toolchain.install(signal, () => {}), toolchain.install(signal, () => {})]);
  assert.equal(fetched.mock.callCount(), 1);
  assert.ok(existsSync(jar));

  await toolchain.use(() => assert.rejects(toolchain.remove(), { status: 409 }));
  assert.ok(existsSync(jar));
  await toolchain.remove();
  assert.equal(existsSync(folder), false);
});

await test('the heap comes from Java, and a 256 MB heap is too small for a rebuild', { skip: !unix }, async () => {
  const folder = toolsWithJava();

  try {
    await withEnvironment(
      { ...noHeapOptions, FAKE_HEAP: String(256 * mebibyte), FAKE_ORIGIN: 'ergonomic' },
      async () => {
        const { memory } = await new ToolchainRepository(folder).state();

        assert.ok(memory);
        assert.equal(memory.heapBytes, 256 * mebibyte);
        assert.equal(memory.estimated, false);
        assert.equal(memory.heapSetBy, null);
        assert.equal(memory.risk, 'heap');
      },
    );
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

await test('a heap set on the command line names the variable that set it', { skip: !unix }, async () => {
  const folder = toolsWithJava();

  try {
    await withEnvironment(
      { ...noHeapOptions, JDK_JAVA_OPTIONS: '-Xmx1g', FAKE_HEAP: String(1024 * mebibyte), FAKE_ORIGIN: 'command line' },
      async () => {
        const { memory } = await new ToolchainRepository(folder).state();

        assert.ok(memory);
        assert.equal(memory.heapBytes, 1024 * mebibyte);
        assert.equal(memory.heapSetBy, 'JDK_JAVA_OPTIONS');
        assert.notEqual(memory.risk, 'heap');
      },
    );
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

await test('before Java is installed, the heap is read from -Xmx in the environment', { skip: !unix }, async () => {
  const folder = mkdtempSync(resolve(tmpdir(), 'zluggish-toolchain-'));

  try {
    await withEnvironment({ ...noHeapOptions, PATH: '', JAVA_TOOL_OPTIONS: '-Xmx300m' }, async () => {
      const { memory } = await new ToolchainRepository(folder).state();

      assert.ok(memory);
      assert.equal(memory.estimated, true);
      assert.equal(memory.heapBytes, 300 * mebibyte);
      assert.equal(memory.heapSetBy, 'JAVA_TOOL_OPTIONS');
      assert.equal(memory.risk, 'heap');
    });

    await withEnvironment({ ...noHeapOptions, PATH: '', JDK_JAVA_OPTIONS: '-XX:MaxRAMPercentage=50' }, async () => {
      const state = await new ToolchainRepository(folder).state();
      assert.equal(state.memory, null);
    });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
