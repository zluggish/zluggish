<script lang="ts">
  import Command from '../components/Command.svelte';
  import { t } from '../lib/i18n/index';
  import { follow } from '../lib/links';
  import SlowLoading from '../components/SlowLoading.svelte';
  import type { z } from 'zod';
  import { onMount } from 'svelte';
  import type { CompanionStatus } from './companion';
  import { companionStatus, megabytes } from './companion';
  import { detect } from './device';

  let {
    api,
    path,
    navigate,
    administrator,
  }: {
    api: <Schema extends z.ZodType>(schema: Schema, url: string) => Promise<z.output<Schema>>;
    path: string;
    navigate: (path: string) => Promise<void>;
    administrator: boolean;
  } = $props();

  const platform = $derived(
    path === '/companion/ios' || (path === '/companion' && detect() === 'ios') ? 'ios' : 'android',
  );

  let status = $state<CompanionStatus | null>(null);
  let failure = $state('');

  const day = (iso: string) => new Date(iso).toLocaleDateString([], { year: 'numeric', month: 'long', day: 'numeric' });

  const hosts = $derived(
    status
      ? [`${status.serverAddress} us-or-rly101.zwift.com`, `${status.serverAddress} secure.zwift.com`].join('\n')
      : '',
  );

  onMount(async () => {
    try {
      status = await api(companionStatus, '/api/companion');
    } catch (error) {
      failure = error instanceof Error ? error.message : t('apps_companion_load_error');
    }
  });
</script>

{#snippet manageLink()}
  <a href="/manage/companion" onclick={(event) => follow(event, '/manage/companion', navigate)}
    >{t('manage_companion')}</a
  >
{/snippet}

{#if failure}<p class="notice failed" role="alert">{failure}</p>{/if}

{#if status === null}
  {#if !failure}<SlowLoading />{/if}
{:else if platform === 'ios'}
  <section class="panel" aria-labelledby="companion-ios">
    <h2 id="companion-ios">{t('companion_ios_unsupported')}</h2>
    <p class="lead">{t('companion_ios_description')}</p>
  </section>
{:else}
  <section class="panel" aria-label={t('android_setup_steps')}>
    {#if status.app && !status.app.current}
      <p class="notice warning" role="status">
        {t('companion_app_stale_certificate_warning')}
        {#if administrator}{t('update_it_under')} {@render manageLink()}.{:else}{t('companion_app_update_hint')}{/if}
      </p>
    {/if}

    <ol class="walk">
      <li>
        <h2>{t('download_companion_for_zluggish')}</h2>
        {#if status.app}
          <p>
            {t('companion_app_coexistence')}
          </p>
          <a class="download" class:muted-action={!status.app.current} href="/api/companion/app" download
            >{t('download_companion', { value1: status.app.versionName })}</a
          >
          <p class="hint">
            {t('patched_on', { value1: megabytes(status.app.bytes), value2: day(status.app.createdAt) })}
          </p>
        {:else}
          <p class="empty">
            {t('companion_app_unavailable')}
            {#if administrator}{t('set_it_up_under')} {@render manageLink()}.{:else}{t(
                'companion_app_unavailable_hint',
              )}{/if}
          </p>
        {/if}
      </li>
      <li>
        <h2>{t('install_it')}</h2>
        <p>
          {t('phone_setup_install_open_file_hint')}
          <strong>{t('install')}</strong>.
        </p>
        <p class="hint">
          {t('phone_setup_install_play_protect_hint_prefix')} <strong>{t('install_anyway')}</strong>.
        </p>
      </li>
      <li>
        <h2>{t('phone_setup_description')}</h2>
        <p>{t('companion_dns_override_hint')}</p>
        <p>
          {t('install_virtual_hosts_if_needed')}
          <a href="https://github.com/x-falcon/Virtual-Hosts/releases/latest" target="_blank" rel="noopener noreferrer"
            >{t('virtual_hosts')}</a
          >{t('save_these_lines_as')} <strong>{t('hosts_txt')}</strong>
          {t('phone_setup_hosts_select_file_suffix')}
        </p>
        <Command text={hosts} />
        <p class="hint">
          {t('turn_off')} <strong>{t('private_dns')}</strong>
          {t('companion_hosts_private_dns_hint')}
        </p>
      </li>
      <li>
        <h2>{t('sign_in')}</h2>
        <p>{t('companion_install_launch_hint')}</p>
      </li>
    </ol>
  </section>
{/if}

<style>
  .panel {
    background: var(--glass);
    border-radius: 12px;
    padding: 1.25rem;
    margin: 0 0 1rem;
    max-width: 44rem;
    -webkit-backdrop-filter: blur(8px);
    backdrop-filter: blur(8px);
  }
  .lead {
    margin-top: 0;
  }
  .hint {
    margin: 0.4rem 0 0;
    color: var(--muted);
    font-size: 0.875rem;
  }
  .notice.failed {
    color: var(--alarm);
    border-left: 3px solid #ff6b57;
    padding-left: 0.75rem;
  }
  .empty {
    color: var(--muted);
  }

  a.download {
    display: inline-block;
    margin: 0.75rem 0 0.25rem;
    padding: 0.65rem 1.4rem;
    border-radius: 10px;
    background: var(--orange);
    box-shadow: 0 3px 0 var(--orange-deep);
    font-weight: 800;
    font-size: 0.875rem;
    text-transform: uppercase;
    letter-spacing: 0.02em;
    text-decoration: none;
  }
  a.download:hover {
    background: #f06a1e;
  }
  a.download:active {
    transform: translateY(2px);
    box-shadow: 0 1px 0 var(--orange-deep);
  }
  a.download.muted-action {
    border: 2px solid rgb(255 255 255 / 0.7);
    background: none;
    box-shadow: none;
  }
</style>
