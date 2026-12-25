<script lang="ts">
  import { t } from '../lib/i18n/index';
  import { follow } from '../lib/links';
  import SlowLoading from '../components/SlowLoading.svelte';
  import { onDestroy, onMount, tick } from 'svelte';
  import { z } from 'zod';
  import type { Api } from '../lib/api';
  import { ignored } from '../lib/api';
  import { day, megabytes } from './companion';
  import AppFacts from './AppFacts.svelte';
  import { AppBuild } from './app-build.svelte';
  import JobProgress from './JobProgress.svelte';
  import ReleaseNotice from './ReleaseNotice.svelte';
  import ReplaceButton from './ReplaceButton.svelte';
  import UploadDrop from './UploadDrop.svelte';
  import type { ZwiftAndroidAdminStatus, ZwiftAndroidStep } from './zwift-android';
  import { zwiftAndroidAdminStatus, zwiftAndroidUpload } from './zwift-android';

  let {
    api,
    navigate,
    csrf,
  }: {
    api: Api;
    navigate: (path: string) => Promise<void>;
    csrf: () => string;
  } = $props();

  type Step = 'upload' | ZwiftAndroidStep;

  const endpoint = '/api/manage/zwift-android';

  const build = new AppBuild(() => api(zwiftAndroidAdminStatus, endpoint), t('phone_setup_load_error'));
  const admin = $derived(build.admin);
  const upload = $derived(build.upload);

  let drop = $state<UploadDrop>();
  let replacing = $state(false);

  let uploadError = $state('');
  let transfer: AbortController | undefined;

  const labels: Record<Step, string> = {
    upload: t('companion_build_uploading'),
    download: t('release_downloading'),
    extract: t('game_files_unpack_progress'),
    certificate: t('zwift_android_build_build_adding_certificate'),
    inspect: t('app_validation_progress'),
    runtime: t('downloading_java'),
    editor: t('downloading_apkeditor'),
    merge: t('apk_merge_progress'),
    decode: t('app_unpack_progress'),
    rename: t('zwift_android_build_build_renaming'),
    build: t('app_rebuild_progress'),
    sign: t('packing_and_signing'),
    publish: t('publishing'),
  };

  const weights: Record<Step, number> = {
    upload: 8,
    download: 8,
    extract: 3,
    certificate: 3,
    inspect: 1,
    runtime: 1,
    editor: 1,
    merge: 1,
    decode: 2,
    rename: 1,
    build: 2,
    sign: 5,
    publish: 1,
  };

  const certificateReady = $derived(admin?.tlsMode === 'managed' || admin?.tlsMode === 'custom');
  const apkMirror = 'https://www.apkmirror.com/apk/zwift-inc/zwift/';
  const lowSpace = $derived(!!admin && admin.disk.free !== null && admin.disk.free < admin.disk.recommended);

  const predicted = $derived<Array<ZwiftAndroidStep>>([
    'extract',
    'certificate',
    'inspect',
    ...(admin?.tools.ready ? [] : (['runtime', 'editor'] as const)),
    'merge',
    'decode',
    'rename',
    'build',
    'sign',
    'publish',
  ]);

  const job = $derived.by(() => {
    if (upload) {
      return {
        state: 'running' as const,
        steps: ['upload', ...predicted] as Array<Step>,
        step: 'upload' as Step,
        progress: upload.size ? upload.sent / upload.size : 0,
        message: null,
        startedAt: upload.startedAt,
        finishedAt: null,
      };
    }

    const activity = admin?.activity;

    if (!activity) {
      return null;
    }

    return {
      ...activity,
      steps: (activity.kind === 'upload' ? ['upload', ...activity.steps] : activity.steps) as Array<Step>,
      startedAt: Date.parse(activity.startedAt),
      finishedAt: activity.finishedAt ? Date.parse(activity.finishedAt) : null,
    };
  });

  const headline = $derived.by(() => {
    if (!job) {
      return '';
    }

    if (job.state === 'done') {
      return t('published_zwift', { value1: admin?.app?.versionName ?? '' });
    }

    if (job.state === 'failed') {
      return t('build_stopped');
    }

    return upload ? t('companion_build_upload_progress', { value1: upload.name }) : t('building_zwift_for_zluggish');
  });

  const detail = $derived.by(() => {
    if (!job) {
      return '';
    }

    if (job.state === 'failed') {
      return t('build_error');
    }

    if (job.state === 'done') {
      return t('companion_build_build_ready_hint');
    }

    return upload ? t('companion_build_upload_keep_open_hint') : `${labels[job.step]}…`;
  });

  const pause = (ms: number) =>
    new Promise<void>((resolve) => {
      setTimeout(resolve, ms);
    });

  function sendChunk(url: string, file: File, offset: number, size: number, signal: AbortSignal) {
    return new Promise<z.infer<typeof zwiftAndroidUpload>>((resolve, reject) => {
      signal.throwIfAborted();
      const xhr = new XMLHttpRequest();
      const abort = () => xhr.abort();
      signal.addEventListener('abort', abort, { once: true });
      xhr.open('PUT', `${url}?offset=${offset}`);
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      xhr.setRequestHeader('X-CSRF-Token', csrf());
      xhr.responseType = 'json';
      xhr.upload.onprogress = (event) => build.sent(offset + event.loaded);
      xhr.onloadend = () => signal.removeEventListener('abort', abort);
      xhr.onload = () => {
        const result = zwiftAndroidUpload.safeParse(xhr.response);

        if (xhr.status === 200 && result.success) {
          build.sent(result.data.offset);
          resolve(result.data);
        } else if (xhr.status === 409 || xhr.status >= 500) {
          reject(new TypeError(t('transfer_interrupted')));
        } else {
          const response = z.object({ message: z.string() }).safeParse(xhr.response);
          reject(new Error(response.data?.message ?? t('upload_error_detail', { value1: xhr.status })));
        }
      };
      xhr.onerror = () => reject(new TypeError(t('transfer_interrupted')));
      xhr.onabort = () => reject(signal.reason);
      xhr.send(file.slice(offset, offset + size));
    });
  }

  async function send(file: File) {
    uploadError = '';
    build.notice = '';

    if (!/\.apkm$/i.test(file.name)) {
      uploadError = t('zwift_android_build_upload_file_required');

      return;
    }

    if (admin && file.size > admin.uploadLimit) {
      uploadError = t('companion_build_upload_size_error', { value1: megabytes(admin.uploadLimit) });

      return;
    }

    const chunkSize = admin?.chunkSize ?? 16 * 1024 ** 2;
    transfer = new AbortController();
    const { signal } = transfer;
    build.startUpload(file);
    let url: string | undefined;
    let finished = false;

    try {
      let progress = await api(zwiftAndroidUpload, `${endpoint}/uploads`, 'POST', {
        name: file.name,
        size: file.size,
      });
      url = `${endpoint}/uploads/${progress.id}`;
      let retries = 0;

      while (progress.offset < file.size) {
        try {
          progress = await sendChunk(url, file, progress.offset, chunkSize, signal);
          retries = 0;
        } catch (error) {
          if (!(error instanceof TypeError) || signal.aborted || retries === 5) {
            throw error;
          }
          await pause(500 * 2 ** retries++);
        }
      }
      finished = true;
      replacing = false;
    } catch (error) {
      if (!signal.aborted) {
        uploadError = error instanceof Error ? error.message : t('companion_upload_failed');
      }
    } finally {
      const cancel = url;

      if (cancel && !finished) {
        await api(ignored, cancel, 'DELETE', {}).catch(async () => {
          await pause(1000);
          await api(ignored, cancel, 'DELETE', {}).catch(() => undefined);
        });
      }
      build.upload = null;
      transfer = undefined;
      await build.refresh();
    }
  }

  let watched = $state(false);

  $effect(() => {
    if (job && job.state !== 'done' && job.state !== 'failed') {
      watched = true;
    }
  });
  const uploadOpen = $derived(!admin?.app || replacing || !!uploadError || (!admin.app.current && !admin.original));

  async function openUpload() {
    replacing = true;
    await tick();
    drop?.focus();
  }

  function closeUpload() {
    replacing = false;
    uploadError = '';
  }

  onMount(() => void build.refresh());

  onDestroy(() => transfer?.abort());
</script>

{#if build.failure}<p class="notice failed" role="alert">{build.failure}</p>
  {#if admin === null}<button type="button" onclick={() => void build.refresh()}>{t('retry_now')}</button>{/if}
{/if}

{#if admin === null}
  {#if !build.failure}<SlowLoading />{/if}
{:else}
  <section class="panel">
    <p class="lead">
      {t('zwift_android_build_description')}
      <a href="/apps" onclick={(event) => follow(event, '/apps', navigate)}>{t('apps')}</a>.
    </p>

    {#if !certificateReady}
      <p class="notice warning">
        {#if admin.tlsMode === 'legacy'}
          {t('zwift_android_build_certificate_shared_warning')}
        {:else}
          {t('zwift_android_build_certificate_missing')}
        {/if}
      </p>
    {:else if admin.app && !admin.app.current && admin.activity?.state !== 'running'}
      <p class="notice warning">{t('zwift_android_build_build_stale_certificate_warning')}</p>
    {/if}

    {#if admin.app}
      <AppFacts app={admin.app} sizeLabel={t('download')} dateLabel={t('built')} />
    {/if}

    {#if !build.busy}
      <ReleaseNotice
        {api}
        app="zwift"
        installed={admin.app?.versionName ?? null}
        disabled={build.working || !certificateReady}
        ondownload={() => build.act(() => api(zwiftAndroidAdminStatus, `${endpoint}/download`, 'POST', {}))}
      />
    {/if}

    {#if job && (job.state !== 'done' || watched)}
      <JobProgress id="zwift-android-job" {job} {labels} {weights} {headline} {detail} {upload}>
        {#if upload}
          <button type="button" onclick={() => transfer?.abort()}>{t('stop_upload')}</button>
        {:else if job.state === 'running'}
          <button
            type="button"
            disabled={build.working}
            onclick={() => build.act(() => api(zwiftAndroidAdminStatus, `${endpoint}/stop`, 'POST', {}))}
            >{t('stop_build')}</button
          >
          <p class="hint">{t('zwift_android_build_build_background_hint')}</p>
        {/if}
      </JobProgress>
    {/if}

    {#if !build.busy && !uploadOpen}
      <ReplaceButton label={t('upload_a_newer_zwift')} disabled={!certificateReady} onclick={() => void openUpload()} />
    {:else if !build.busy}
      <ol class="fetch">
        <li>
          {t('open')}
          <a href={apkMirror} target="_blank" rel="noopener noreferrer">{t('zwift_on_apkmirror')}</a>.
        </li>
        <li>
          {t('download_the')} <strong>{t('bundle_1_obb')}</strong>
          {t('zwift_android_build_upload_variant_hint')}
        </li>
        <li>{t('drop_it_below')}</li>
      </ol>
      {#if lowSpace && admin.disk.free !== null}
        <p class="notice warning" role="status">
          {t('zwift_android_build_build_disk_space_warning', {
            value1: megabytes(admin.disk.free),
            value2: megabytes(admin.disk.recommended),
          })}
        </p>
      {/if}
      <UploadDrop
        bind:this={drop}
        accept=".apkm"
        title={admin.app ? t('upload_a_newer_zwift') : t('upload_zwift')}
        detail={t('zwift_android_build_upload_dropzone', { value1: megabytes(admin.uploadLimit) })}
        disabled={!certificateReady}
        onfile={(file) => void send(file)}
      />
      {#if !admin.tools.ready && admin.tools.supported}
        <p class="hint">
          {t('zwift_android_build_toolchain_download_hint', {
            value1: megabytes(admin.tools.downloadBytes),
          })}
        </p>
      {/if}
      {#if !admin.tools.ready && !admin.tools.supported}
        <p class="notice warning">{t('zwift_android_build_toolchain_install_hint')}</p>
      {/if}
      {#if admin.app && replacing}
        <button type="button" class="close" onclick={closeUpload}>{t('cancel')}</button>
      {/if}
    {/if}
    {#if uploadError}<p class="notice failed" role="alert">{uploadError}</p>{/if}
  </section>

  {#if admin.original || admin.app}
    <section class="panel" aria-labelledby="zwift-android-saved">
      <h2 id="zwift-android-saved">{t('saved_upload')}</h2>
      {#if admin.original}
        <p class="file">
          <span class="name">{admin.original.name}</span>
          <span class="meta"
            >{t('companion_build_uploaded', {
              value1: megabytes(admin.original.bytes),
              value2: day(admin.original.uploadedAt),
            })}</span
          >
        </p>
        <p class="hint">{t('companion_build_upload_retention_hint')}</p>
      {:else}
        <p class="hint">{t('zwift_android_build_upload_missing_hint')}</p>
      {/if}
      <div class="actions">
        {#if admin.original}
          <button
            type="button"
            class:primary={!!admin.app && !admin.app.current}
            disabled={build.working || build.busy || !certificateReady}
            onclick={() => build.act(() => api(zwiftAndroidAdminStatus, `${endpoint}/rebuild`, 'POST', {}))}
            >{t('build_again')}</button
          >
        {/if}
        {#if admin.app}
          <button
            type="button"
            disabled={build.working || build.busy}
            onclick={() =>
              build.act(() => api(zwiftAndroidAdminStatus, `${endpoint}/app`, 'DELETE', {}), t('app_removed'))}
            >{t('app_remove_action')}</button
          >
        {/if}
      </div>
      {#if build.notice}<p class="hint" role="status">{build.notice}</p>{/if}
    </section>
  {/if}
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
    margin: 0 0 1.25rem;
  }
  .lead a {
    color: inherit;
  }
  .hint {
    margin: 0.6rem 0 0;
    color: var(--muted);
    font-size: 0.875rem;
  }
  .notice.failed {
    margin: 0.75rem 0 0;
    color: var(--alarm);
    border-left: 3px solid #ff6b57;
    padding-left: 0.75rem;
  }
  button.close {
    margin-top: 1rem;
  }

  .fetch {
    margin: 0 0 1rem;
    padding-left: 1.4rem;
  }
  .fetch li {
    margin: 0 0 0.3rem;
    padding-left: 0.2rem;
  }
  .fetch li::marker {
    color: var(--orange);
    font-weight: 800;
  }
  .fetch a {
    color: inherit;
  }

  .file {
    display: grid;
    gap: 0.1rem;
    margin: 0;
  }
  .file .name {
    font-weight: 800;
    overflow-wrap: anywhere;
  }
  .file .meta {
    color: var(--muted);
    font-size: 0.875rem;
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
  }
</style>
