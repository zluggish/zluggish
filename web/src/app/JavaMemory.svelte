<script lang="ts">
  import { t } from '../lib/i18n/index';
  import CopyButton from '../components/CopyButton.svelte';
  import type { JavaMemory } from './companion';
  import { memorySize } from './companion';

  /** What Java has for a Companion rebuild, set against what the rebuild needs, and the change that closes the gap.
  Shown on its own before a rebuild that may run out of memory, and inside a job that did. */
  let {
    memory,
    failed = false,
    rebuildable = false,
  }: {
    memory: JavaMemory;
    /** Inside a job that ran out of memory: the job already says what happened, so this drops its own heading. */
    failed?: boolean;
    /** Whether a saved upload can be built again once the change is made. */
    rebuildable?: boolean;
  } = $props();

  const mebibyte = 1024 ** 2;
  const container = $derived(memory.limitBytes !== null);
  const room = $derived(memory.limitBytes ?? memory.totalBytes);
  /** Java's heap and what Java and the server use beside it. */
  const combined = $derived(memory.heapBytes + memory.headroomBytes);
  const smallest = $derived(memory.neededBytes + memory.headroomBytes);

  /** The two amounts the gauge sets against each other. */
  const gauge = $derived(
    memory.risk === 'heap'
      ? { have: memory.heapBytes, need: memory.neededBytes }
      : memory.risk === 'limit'
        ? { have: room, need: combined }
        : null,
  );

  /** Round up to a whole quarter gigabyte, a limit someone would type. */
  const roundUp = (bytes: number) => Math.ceil(bytes / (256 * mebibyte)) * 256 * mebibyte;
  const heapOption = (bytes: number) => `-Xmx${Math.floor(bytes / mebibyte)}m`;

  /** One fix: a sentence, the setting to copy when there is one, and a second step when the first is not enough. */
  interface Advice {
    readonly text: string;
    readonly setting: string | null;
    readonly extra: string | null;
  }

  const advice = $derived.by((): Advice => {
    const variable = memory.heapSetBy ?? 'JDK_JAVA_OPTIONS';

    if (!container && memory.totalBytes < smallest) {
      return {
        text: t('java_memory_machine_too_small', {
          need: memorySize(roundUp(smallest)),
          total: memorySize(memory.totalBytes),
        }),
        setting: null,
        extra: null,
      };
    }

    if (memory.risk === 'heap' && memory.heapSetBy) {
      return {
        text: t('java_memory_heap_set_fix', { variable, heap: memorySize(memory.heapBytes) }),
        setting: heapOption(memory.neededBytes),
        extra:
          container && room < smallest
            ? t('java_memory_heap_set_limit_fix', { limit: memorySize(roundUp(smallest)) })
            : null,
      };
    }

    if (memory.risk === 'heap' && container) {
      return {
        text: t('java_memory_heap_container_fix', { limit: memorySize(roundUp(memory.neededBytes * 4)) }),
        setting: null,
        extra: null,
      };
    }

    if (memory.risk === 'heap') {
      return {
        text: t('java_memory_heap_machine_fix'),
        setting: `${variable}=${heapOption(memory.neededBytes)}`,
        extra: null,
      };
    }

    if (memory.risk === 'limit' && container) {
      return {
        text: t('java_memory_limit_container_fix', {
          headroom: memorySize(memory.headroomBytes),
          limit: memorySize(roundUp(combined)),
        }),
        setting: null,
        extra: memory.heapSetBy
          ? t('java_memory_limit_lower_fix', { variable, needed: memorySize(memory.neededBytes) })
          : null,
      };
    }

    if (memory.risk === 'limit') {
      return {
        text: t('java_memory_limit_machine_fix', { headroom: memorySize(memory.headroomBytes), variable }),
        setting: heapOption(Math.floor((memory.totalBytes - memory.headroomBytes) / (64 * mebibyte)) * 64 * mebibyte),
        extra: null,
      };
    }

    return { text: t('java_memory_unknown_fix'), setting: null, extra: null };
  });
</script>

<section class="memory" class:failed aria-labelledby={failed ? undefined : 'java-memory'}>
  {#if !failed}<h3 id="java-memory">{t('java_memory_warning_title')}</h3>{/if}

  <dl class="figures">
    <div class:short={memory.risk === 'heap'}>
      <dt>{t('java_memory_heap')}</dt>
      <dd>{memorySize(memory.heapBytes)}</dd>
    </div>
    {#if memory.risk === 'heap'}
      <div>
        <dt>{t('java_memory_needed')}</dt>
        <dd>{memorySize(memory.neededBytes)}</dd>
      </div>
    {:else if memory.risk === 'limit'}
      <div>
        <dt>{t('java_memory_combined')}</dt>
        <dd>{memorySize(combined)}</dd>
      </div>
    {/if}
    <div class:short={memory.risk === 'limit'}>
      <dt>{container ? t('java_memory_container') : t('java_memory_machine')}</dt>
      <dd>{memorySize(room)}</dd>
    </div>
  </dl>

  {#if gauge}
    <div
      class="gauge"
      role="img"
      aria-label={t('java_memory_gauge', { have: memorySize(gauge.have), need: memorySize(gauge.need) })}
    >
      <span class="have" style:width="{Math.min(1, gauge.have / gauge.need) * 100}%"></span>
    </div>
  {/if}

  <p>{advice.text}</p>
  {#if advice.setting}
    <div class="setting">
      <!-- A narrow screen breaks the line after the equals sign, never inside the option. -->
      <code
        >{#each advice.setting.split(/(?<==)/) as part, index (index)}{#if index > 0}<wbr />{/if}<span class="part"
            >{part}</span
          >{/each}</code
      >
      <CopyButton text={advice.setting} />
    </div>
  {/if}
  {#if advice.extra}<p>{advice.extra}</p>{/if}
  {#if failed && rebuildable}<p>{t('java_memory_build_again', { action: t('build_again') })}</p>{/if}
  {#if memory.estimated}<p class="hint">{t('java_memory_estimated')}</p>{/if}
</section>

<style>
  .memory {
    margin: 0 0 1.25rem;
    padding: 0.9rem 1rem 1rem;
    border-left: 3px solid #ff6b57;
    border-radius: 0 12px 12px 0;
    background: rgb(255 90 70 / 0.08);
  }
  /* Inside a failed job the job's outline already frames it. */
  .memory.failed {
    margin: 1rem 0 0;
    padding: 0.85rem 0 0;
    border-left: 0;
    border-top: 1px solid var(--line);
    border-radius: 0;
    background: none;
  }
  h3 {
    margin: 0 0 0.75rem;
    font-size: 1.0625rem;
  }
  p {
    max-width: 38rem;
    margin: 0.75rem 0 0;
  }

  .figures {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem 1.75rem;
    margin: 0;
  }
  .figures dt {
    color: var(--muted);
    font-size: 0.8125rem;
    font-weight: 600;
  }
  .figures dd {
    margin: 0.05rem 0 0;
    font-size: 1.375rem;
    font-weight: 800;
    letter-spacing: -0.01em;
    font-variant-numeric: tabular-nums;
  }
  .figures .short dd {
    color: var(--alarm);
  }

  /* What there is, in orange, over the full amount needed. The hatching left uncovered is the shortfall. */
  .gauge {
    position: relative;
    height: 0.625rem;
    margin: 0.75rem 0 0;
    overflow: hidden;
    border-radius: 999px;
    background: repeating-linear-gradient(135deg, rgb(255 107 87 / 0.7) 0 3px, rgb(255 107 87 / 0.18) 3px 7px);
  }
  .gauge .have {
    position: absolute;
    inset: 0 auto 0 0;
    border-radius: 999px 2px 2px 999px;
    background: var(--orange);
    box-shadow: 2px 0 0 var(--well);
  }

  .setting {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    margin: 0.5rem 0 0;
    padding: 0.45rem 0.45rem 0.45rem 0.9rem;
    border-radius: 8px;
    background: var(--well);
  }
  .setting code {
    flex: 1 1 0;
    min-width: 0;
    font:
      600 0.9375rem/1.5 ui-monospace,
      'Cascadia Mono',
      'DejaVu Sans Mono',
      monospace;
    user-select: all;
  }
  .setting .part {
    white-space: nowrap;
  }
  .setting :global(button.copy) {
    flex: none;
    margin: 0 0 0 auto;
    padding: 0.35rem 0.8rem;
    font-size: 0.75rem;
  }
  .hint {
    color: var(--muted);
    font-size: 0.875rem;
  }
</style>
