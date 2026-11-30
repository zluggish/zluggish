import { t } from '#src/i18n/index';
import { CryptoRepository } from '#src/repositories/crypto.repository';
import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdir, readFile, readdir, rename, rm, stat } from 'node:fs/promises';
import { arch, platform, totalmem } from 'node:os';
import { join, resolve } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

interface Download {
  readonly url: string;
  readonly sha256: string;
  readonly bytes: number;
}

/** Eclipse Temurin 21 JREs, pinned by checksum. Adoptium publishes them at https://adoptium.net. */
const runtimes = {
  'linux-x64': {
    url: 'https://github.com/adoptium/temurin21-binaries/releases/download/jdk-21.0.13.1%2B2/OpenJDK21U-jre_x64_linux_hotspot_21.0.13.1_2.tar.gz',
    sha256: '18f44fab9065217f3ba61d0eef8a7b5f3c3713aa7293001b0d4ac10ede3850f0',
    bytes: 52_190_567,
  },
  'linux-arm64': {
    url: 'https://github.com/adoptium/temurin21-binaries/releases/download/jdk-21.0.13%2B9/OpenJDK21U-jre_aarch64_linux_hotspot_21.0.13_9.tar.gz',
    sha256: 'b1734db7ade49c3f6acc6ae06233b8c2dd90e3e2f00f67000ae1c972aaa64d8c',
    bytes: 51_266_660,
  },
  'darwin-x64': {
    url: 'https://github.com/adoptium/temurin21-binaries/releases/download/jdk-21.0.13%2B9/OpenJDK21U-jre_x64_mac_hotspot_21.0.13_9.tar.gz',
    sha256: 'c909674b1c10c261b9a3fb7e9c0efebd303e33f88a4fe84be7135b5e2d711f89',
    bytes: 41_902_098,
  },
  'darwin-arm64': {
    url: 'https://github.com/adoptium/temurin21-binaries/releases/download/jdk-21.0.13.1%2B2/OpenJDK21U-jre_aarch64_mac_hotspot_21.0.13.1_2.tar.gz',
    sha256: '848feb1906c7de79de4f8391636042193fbd46eff86e26299506c4656f62c260',
    bytes: 47_946_379,
  },
  'win32-x64': {
    url: 'https://github.com/adoptium/temurin21-binaries/releases/download/jdk-21.0.13%2B9/OpenJDK21U-jre_x64_windows_hotspot_21.0.13_9.zip',
    sha256: '2332c0b4cff6bed722da3567c91d5e47568bcba863fa4945d0a8d6fc76158628',
    bytes: 49_106_397,
  },
} satisfies Record<string, Download>;

/** APKEditor merges split APKs and decodes and rebuilds resources. It is pure Java: no native tools. */
const editor = {
  version: '1.4.9',
  url: 'https://github.com/REAndroid/APKEditor/releases/download/V1.4.9/APKEditor-1.4.9.jar',
  sha256: 'a9cd40df818845456be6d696de6110c89edf4b0a0580cb83438ed6b25a366e67',
  bytes: 7_733_037,
} as const;

/** The oldest Java that runs APKEditor reliably. */
const minimumJava = 11;

const mebibyte = 1024 ** 2;

/** The heap a Companion rebuild needs. With 256 MB, Companion 3.91 ran out of memory while APKEditor assembled its
code; 512 MB was enough. */
const javaHeapNeeded = 512 * mebibyte;

/** Memory used outside the heap during that rebuild: Java itself took about 980 MB with a 512 MB heap, and the
Zluggish server runs in the same container. */
const javaHeadroom = 768 * mebibyte;

/** The share of memory Java takes for its heap when nothing sets it (its default MaxRAMPercentage). */
const defaultHeapShare = 0.25;

/** Options Java reads from the environment, in the order the launcher applies them. */
const optionVariables = ['JAVA_TOOL_OPTIONS', 'JDK_JAVA_OPTIONS'] as const;

/** How much memory Java gets for a rebuild, and whether that is likely to be enough. */
export interface JavaMemory {
  /** The largest heap Java will use, as Java reports it, or as it would size it before it is installed. */
  readonly heapBytes: number;
  /** True when Java is not installed yet and the heap is worked out from the memory limit. */
  readonly estimated: boolean;
  /** The environment variable that sets the heap, or null when Java sizes it from the memory it sees. */
  readonly heapSetBy: (typeof optionVariables)[number] | null;
  /** The container's memory limit, or null when the server runs without one. */
  readonly limitBytes: number | null;
  readonly totalBytes: number;
  readonly neededBytes: number;
  readonly headroomBytes: number;
  /** `heap`: the heap is smaller than a rebuild needs. `limit`: the heap is large enough, but Java and the server
  together may use more memory than the container, or the machine, has, and the system would stop Java. */
  readonly risk: 'heap' | 'limit' | null;
}

/** Why a Java tool failed, when it was memory: `heap` when Java ran out of heap, `killed` when the system stopped it
and the memory controller counted an out-of-memory kill. */
export type MemoryFailure = 'heap' | 'killed';

export interface JavaRuntime {
  readonly source: 'managed' | 'system';
  readonly command: string;
  readonly version: string;
}

export interface ToolchainState {
  readonly java: JavaRuntime | null;
  /** Null when the heap cannot be told, as when an option sets it in a form this does not read. */
  readonly memory: JavaMemory | null;
  readonly editor: boolean;
  readonly downloadBytes: number;
  /** False when no runtime is published for this system and none is installed. */
  readonly supported: boolean;
}

export type ToolchainProgress = (step: 'runtime' | 'editor', fraction: number | null) => void;

export class ToolchainProcessError extends Error {
  readonly #stderr: string;

  readonly #memory: MemoryFailure | null;

  constructor(message: string, stderr: string, memory: MemoryFailure | null = null) {
    super(message);
    this.#stderr = stderr;
    this.#memory = memory;
  }

  get stderr() {
    return this.#stderr;
  }

  /** Set when the tool failed for lack of memory. The message then says so, and the stack trace stays in stderr. */
  get memory() {
    return this.#memory;
  }
}

/** How many processes the memory controller has killed in this cgroup, or null outside one. cgroup v2 keeps the count
in memory.events, v1 in memory.oom_control. */
async function outOfMemoryKills(): Promise<number | null> {
  for (const file of ['/sys/fs/cgroup/memory.events', '/sys/fs/cgroup/memory/memory.oom_control']) {
    const text = await readFile(file, 'utf8').catch(() => null);
    const count = text && /^oom_kill (\d+)$/m.exec(text)?.[1];

    if (count) {
      return Number(count);
    }
  }

  return null;
}

/** Runs a command and keeps stderr for logging if it fails. `keep` is how much of the output to return. */
async function execute(
  command: string,
  args: ReadonlyArray<string>,
  options: { cwd?: string; signal?: AbortSignal; keep?: number } = {},
) {
  const killsBefore = platform() === 'linux' ? await outOfMemoryKills() : null;
  const keepBytes = options.keep ?? 16_384;

  return new Promise<string>((done, fail) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      signal: options.signal,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let output = '';
    let stderr = '';

    const keep = (chunk: string) => {
      output = (output + chunk).slice(-keepBytes);
    };

    child.stdout.setEncoding('utf8').on('data', keep);
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr += chunk;
      keep(chunk);
    });
    child.on('error', fail);
    child.on('close', (code, signal) => {
      if (code === 0) {
        done(output);

        return;
      }

      void (async () => {
        const tail = output.trim().split('\n').slice(-8).join('\n');

        if (stderr.includes('java.lang.OutOfMemoryError')) {
          fail(new ToolchainProcessError(t('toolchain_java_heap_exhausted'), stderr, 'heap'));

          return;
        }

        // A SIGKILL the job did not send is often the kernel's out-of-memory killer. Say so only when the memory
        // controller counted a kill while the tool ran.
        if (signal === 'SIGKILL' && !options.signal?.aborted && killsBefore !== null) {
          const killsAfter = await outOfMemoryKills();

          if (killsAfter !== null && killsAfter > killsBefore) {
            fail(new ToolchainProcessError(t('toolchain_java_memory_killed'), stderr, 'killed'));

            return;
          }
        }

        fail(
          new ToolchainProcessError(
            signal
              ? t('toolchain_process_signal_error', { value1: command, value2: signal, value3: tail })
              : t('toolchain_process_exit_error', { value1: command, value2: code, value3: tail }),
            stderr,
          ),
        );
      })();
    });
  });
}

/** The memory limit of this process's container, or null without one. Node reports no limit as 0 or as the largest
64-bit number, and a limit above the machine's memory has no effect. */
function containerLimit(total: number) {
  const limit = process.constrainedMemory();

  return limit > 0 && limit < total ? limit : null;
}

const units = new Map([
  ['', 1],
  ['k', 1024],
  ['m', mebibyte],
  ['g', 1024 * mebibyte],
  ['t', 1024 ** 4],
]);

/** The option in the environment that sizes Java's heap, if any. `bytes` is null when it sizes the heap some way
other than -Xmx, as with -XX:MaxRAMPercentage. */
function heapOption(): { variable: (typeof optionVariables)[number]; bytes: number | null } | null {
  let found: { variable: (typeof optionVariables)[number]; bytes: number | null } | null = null;

  for (const variable of optionVariables) {
    const value = process.env[variable] ?? '';

    for (const match of value.matchAll(/(?:^|\s)-Xmx(\d+)([kmgt]?)(?=\s|$)/gi)) {
      found = { variable, bytes: Number(match[1]) * (units.get((match[2] ?? '').toLowerCase()) ?? 1) };
    }

    if (/-XX:(MaxHeapSize|MaxRAM|MaxRAMPercentage|MaxRAMFraction)=/.test(value)) {
      found = { variable, bytes: null };
    }
  }

  return found;
}

/** Whether a heap is enough for a rebuild, and whether Java and the server fit beside it in `memory`: the
container's limit, or the machine's memory without one. */
function assess(heapBytes: number, memory: number): JavaMemory['risk'] {
  if (heapBytes < javaHeapNeeded) {
    return 'heap';
  }

  return heapBytes + javaHeadroom > memory ? 'limit' : null;
}

/** The Java runtime and the APK tools that a Play Store Companion app needs, downloaded when a rebuild needs them. */
export class ToolchainRepository {
  private system: Promise<JavaRuntime | null> | null = null;

  /** The heap each Java reports, by command and memory limit. Java sizes its heap once, at startup, so the answer
  holds until the limit changes. */
  private readonly heaps = new Map<string, Promise<{ bytes: number; set: boolean } | null>>();

  constructor(
    readonly folder: string,
    private readonly crypto = new CryptoRepository(),
  ) {}

  private get runtime(): Download | undefined {
    const key = `${platform()}-${arch()}`;

    return Object.entries(runtimes).find(([name]) => name === key)?.[1];
  }

  private get editorPath() {
    return resolve(this.folder, `APKEditor-${editor.version}.jar`);
  }

  private get runtimeFolder() {
    return resolve(this.folder, 'jre');
  }

  private async managedJava(): Promise<string | null> {
    const name = platform() === 'win32' ? 'java.exe' : 'java';

    for (const entry of await readdir(this.runtimeFolder, { recursive: true, withFileTypes: true }).catch(() => [])) {
      if (entry.name === name && entry.isFile() && entry.parentPath.endsWith('bin')) {
        return join(entry.parentPath, name);
      }
    }

    return null;
  }

  private async probe(command: string): Promise<string | null> {
    try {
      const output = await execute(command, ['-version']);
      const version = /version "([^"]+)"/.exec(output)?.[1];

      if (!version) {
        return null;
      }
      const major = Number(version.startsWith('1.') ? version.split('.', 2)[1] : version.split(/[.+-]/, 1)[0]);

      return major >= minimumJava ? version : null;
    } catch {
      return null;
    }
  }

  private async java(): Promise<JavaRuntime | null> {
    const managed = await this.managedJava();

    if (managed) {
      const version = await this.probe(managed);

      if (version) {
        return { source: 'managed', command: managed, version };
      }
    }

    this.system ??= this.probe('java').then((version) =>
      version ? { source: 'system', command: 'java', version } : null,
    );

    return this.system;
  }

  private async exists(path: string) {
    const info = await stat(path).catch(() => null);

    return info?.isFile() ?? false;
  }

  /** The heap Java will use, read from Java itself: `{command line}` marks a heap that an option sets. */
  private heap(command: string, limit: number | null) {
    const key = `${command}\0${limit ?? ''}`;
    let heap = this.heaps.get(key);

    if (!heap) {
      heap = execute(command, ['-XX:+PrintFlagsFinal', '-version'], { keep: 4_000_000 })
        .then((output) => {
          const match = /^\s*\S+\s+MaxHeapSize\s+=\s+(\d+)\s+\{[^}]*\}\s+\{([^}]*)\}/m.exec(output);

          return match ? { bytes: Number(match[1]), set: match[2] === 'command line' } : null;
        })
        .catch(() => null);
      this.heaps.set(key, heap);
    }

    return heap;
  }

  /** How much memory a rebuild gets. Without Java installed, the heap is what Java would choose from the same
  environment. */
  async memory(java: JavaRuntime | null = null): Promise<JavaMemory | null> {
    const totalBytes = totalmem();
    const limitBytes = containerLimit(totalBytes);
    const option = heapOption();
    let heap: { bytes: number; set: boolean } | null;

    if (java) {
      heap = await this.heap(java.command, limitBytes);
    } else if (option?.bytes === null) {
      heap = null;
    } else {
      heap = { bytes: option?.bytes ?? Math.floor((limitBytes ?? totalBytes) * defaultHeapShare), set: !!option };
    }

    if (!heap) {
      return null;
    }

    return {
      heapBytes: heap.bytes,
      estimated: !java,
      heapSetBy: heap.set ? (option?.variable ?? null) : null,
      limitBytes,
      totalBytes,
      neededBytes: javaHeapNeeded,
      headroomBytes: javaHeadroom,
      risk: assess(heap.bytes, limitBytes ?? totalBytes),
    };
  }

  async state(): Promise<ToolchainState> {
    const java = await this.java();
    const hasEditor = await this.exists(this.editorPath);

    return {
      java,
      memory: await this.memory(java),
      editor: hasEditor,
      downloadBytes: (java ? 0 : (this.runtime?.bytes ?? 0)) + (hasEditor ? 0 : editor.bytes),
      supported: !!java || !!this.runtime,
    };
  }

  /** Download what is missing, check each file against its pinned checksum, and unpack the runtime. */
  async install(signal: AbortSignal, progress: ToolchainProgress) {
    await mkdir(this.folder, { recursive: true });

    if (!(await this.java())) {
      const runtime = this.runtime;

      if (!runtime) {
        throw new Error(
          t('toolchain_java_platform_unsupported', {
            value1: platform(),
            value2: arch(),
          }),
        );
      }
      const archive = resolve(this.folder, runtime.url.endsWith('.zip') ? 'jre.zip' : 'jre.tar.gz');
      const staging = resolve(this.folder, 'jre.staging');

      try {
        await this.download(runtime, archive, signal, (fraction) => progress('runtime', fraction));
        progress('runtime', null);
        await rm(staging, { recursive: true, force: true });
        await mkdir(staging, { recursive: true });
        // tar unpacks zip archives too on Windows 10 and later.
        await execute('tar', [runtime.url.endsWith('.zip') ? '-xf' : '-xzf', archive, '-C', staging], { signal });
        await rm(this.runtimeFolder, { recursive: true, force: true });
        await rename(staging, this.runtimeFolder);
      } finally {
        await rm(archive, { force: true });
        await rm(staging, { recursive: true, force: true });
      }

      if (!(await this.java())) {
        throw new Error(t('toolchain_java_startup_failed'));
      }
    }

    if (await this.exists(this.editorPath)) {
      return;
    }
    const temporary = `${this.editorPath}.download`;

    try {
      await this.download(editor, temporary, signal, (fraction) => progress('editor', fraction));
      await rename(temporary, this.editorPath);
    } finally {
      await rm(temporary, { force: true });
    }
  }

  /** Remove everything this downloaded. A system Java stays. */
  async remove() {
    await rm(this.folder, { recursive: true, force: true });
    this.system = null;
  }

  async editor(args: ReadonlyArray<string>, options: { cwd: string; signal: AbortSignal }) {
    const java = await this.java();

    if (!java || !(await this.exists(this.editorPath))) {
      throw new Error(t('toolchain_java_tools_missing'));
    }

    return execute(java.command, ['-Djava.awt.headless=true', '-jar', this.editorPath, ...args], options);
  }

  private async download(file: Download, target: string, signal: AbortSignal, progress: (fraction: number) => void) {
    const response = await fetch(file.url, { signal });

    if (!response.ok || !response.body) {
      throw new Error(t('toolchain_download_http_error', { value1: file.url, value2: response.status }));
    }
    let received = 0;

    const count = new Transform({
      transform(chunk: Buffer, _encoding, next) {
        received += chunk.length;

        if (received > file.bytes) {
          next(new Error(t('toolchain_download_size_limit', { value1: file.url })));

          return;
        }

        progress(received / file.bytes);
        next(null, chunk);
      },
    });

    // SAFETY: fetch returns a WHATWG byte stream; Node and DOM stream declarations differ in their BYOB overloads.
    await pipeline(Readable.from(response.body), count, createWriteStream(target, { mode: 0o644 }), {
      signal,
    });

    if ((await this.crypto.sha256FileAsync(target)) !== file.sha256) {
      throw new Error(t('toolchain_checksum_mismatch', { value1: file.url }));
    }
  }
}
