<script lang="ts">
  import { t } from '../lib/i18n/index';
  import { follow } from '../lib/links';
  import SlowLoading from '../components/SlowLoading.svelte';
  import { onDestroy, onMount, tick } from 'svelte';
  import { z } from 'zod';
  import type { Api } from '../lib/api';
  import type { CompanionAdminStatus, CompanionStep } from './companion';
  import { companionAdminStatus, day, megabytes } from './companion';
  import JavaMemory from './JavaMemory.svelte';
  import AppFacts from './AppFacts.svelte';
  import { AppBuild } from './app-build.svelte';
  import JobProgress from './JobProgress.svelte';
  import ReleaseNotice from './ReleaseNotice.svelte';
  import ReplaceButton from './ReplaceButton.svelte';
  import UploadDrop from './UploadDrop.svelte';

  let {
    api,
    navigate,
    csrf,
  }: {
    api: Api;
    navigate: (path: string) => Promise<void>;
    csrf: () => string;
  } = $props();

  const build = new AppBuild(() => api(companionAdminStatus, '/api/manage/companion'), t('apps_companion_load_error'));
  const admin = $derived(build.admin);
  const upload = $derived(build.upload);

  let uploadError = $state('');
  let drop = $state<UploadDrop>();
  let replacing = $state(false);
  let request: XMLHttpRequest | null = null;

  const accepted = '.apk,.apks,.xapk,.apkm';
  const failureMessage = z.object({ message: z.string() });
  const certificateReady = $derived(admin?.tlsMode === 'managed' || admin?.tlsMode === 'custom');

  const labels: Record<CompanionStep, string> = {
    upload: t('companion_build_uploading'),
    download: t('release_downloading'),
    runtime: t('downloading_java'),
    editor: t('downloading_apkeditor'),
    inspect: t('file_validation_progress'),
    merge: t('apk_merge_progress'),
    decode: t('resources_unpack_progress'),
    patch: t('companion_build_build_retargeting'),
    build: t('app_rebuild_progress'),
    sign: t('app_sign_progress'),
    publish: t('publishing'),
  };

  const weights: Record<CompanionStep, number> = {
    upload: 4,
    download: 4,
    runtime: 4,
    editor: 1,
    inspect: 1,
    merge: 2,
    decode: 3,
    patch: 1,
    build: 4,
    sign: 2,
    publish: 1,
  };

  const job = $derived.by(() => {
    if (upload) {
      const bundle = !/\.apk$/i.test(upload.name);

      return {
        kind: 'patch' as const,
        state: 'running' as const,
        steps: [
          'upload',
          'inspect',
          ...(bundle ? (['merge'] as const) : []),
          'decode',
          'patch',
          'build',
          'sign',
          'publish',
        ] as Array<CompanionStep>,
        step: 'upload' as CompanionStep,
        progress: upload.size ? upload.sent / upload.size : 0,
        message: null,
        outOfMemory: null,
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
      steps: activity.kind === 'patch' ? (['upload', ...activity.steps] as Array<CompanionStep>) : activity.steps,
      startedAt: Date.parse(activity.startedAt),
      finishedAt: activity.finishedAt ? Date.parse(activity.finishedAt) : null,
    };
  });

  const headline = $derived.by(() => {
    if (!job) {
      return '';
    }

    const tools = job.kind === 'toolchain';

    switch (job.state) {
      case 'waiting':
        return t('companion_build_toolchain_pending');
      case 'done':
        return tools
          ? t('companion_build_toolchain_ready')
          : t('published_companion', { value1: admin?.app?.versionName ?? '' });
      case 'failed':
        return tools ? t('download_stopped') : t('patch_stopped');
      default:
        if (upload) {
          return t('companion_build_upload_progress', { value1: upload.name });
        }

        return tools
          ? t('java_tools_download_progress')
          : job.kind === 'rekey'
            ? t('certificate_install_progress')
            : t('companion_build_build_progress');
    }
  });

  const detail = $derived.by(() => {
    if (!job) {
      return '';
    }

    const tools = job.kind === 'toolchain';

    switch (job.state) {
      case 'waiting':
        return t('companion_build_toolchain_resume_hint');
      case 'done':
        return tools ? t('ready_to_rebuild_apps') : t('companion_build_build_ready_hint');
      case 'failed':
        return tools ? t('download_error') : t('patch_error');
      default:
        return upload ? t('companion_build_upload_keep_open_hint') : `${labels[job.step]}…`;
    }
  });

  const installTools = () => build.act(() => api(companionAdminStatus, '/api/manage/companion/toolchain', 'POST', {}));

  function send(file: File) {
    uploadError = '';
    build.notice = '';

    if (!/\.(apk|apks|xapk|apkm)$/i.test(file.name)) {
      uploadError = t('companion_build_upload_file_required');

      return;
    }

    if (admin && file.size > admin.uploadLimit) {
      uploadError = t('companion_build_upload_size_error', { value1: megabytes(admin.uploadLimit) });

      return;
    }

    build.startUpload(file);
    const xhr = new XMLHttpRequest();
    request = xhr;
    xhr.open('PUT', `/api/manage/companion/app?name=${encodeURIComponent(file.name)}`);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.setRequestHeader('X-CSRF-Token', csrf());
    xhr.responseType = 'json';
    xhr.upload.onprogress = (event) => build.sent(event.loaded);

    xhr.onload = () => {
      build.upload = null;
      request = null;

      if (xhr.status === 202) {
        replacing = false;
        void build.refresh();
      } else {
        uploadError =
          failureMessage.safeParse(xhr.response).data?.message ?? t('upload_error_detail', { value1: xhr.status });
      }
    };

    xhr.onerror = () => {
      build.upload = null;
      request = null;
      uploadError = t('companion_build_upload_interrupted');
    };

    xhr.onabort = () => {
      build.upload = null;
      request = null;
    };

    xhr.send(file);
  }

  const ranOutOfMemory = $derived(job?.state === 'failed' && !!job.outOfMemory);
  let watched = $state(false);

  $effect(() => {
    if (job && job.state !== 'done' && job.state !== 'failed') {
      watched = true;
    }
  });
  const uploadOpen = $derived(!admin?.app || !admin.app.current || replacing || !!uploadError);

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

  onDestroy(() => request?.abort());
</script>

{#if build.failure}<p class="notice failed" role="alert">{build.failure}</p>
  {#if admin === null}<button type="button" onclick={() => void build.refresh()}>{t('retry_now')}</button>{/if}
{/if}

{#if admin === null}
  {#if !build.failure}<SlowLoading />{/if}
{:else}
  <section class="panel">
    <p class="lead">
      {t('companion_build_description')}
      <a href="/apps" onclick={(event) => follow(event, '/apps', navigate)}>{t('apps')}</a>.
    </p>

    {#if !certificateReady}
      <p class="notice warning">
        {#if admin.tlsMode === 'legacy'}
          {t('companion_build_certificate_shared_warning')}
        {:else}
          {t('companion_build_certificate_missing')}
        {/if}
      </p>
    {/if}

    {#if admin.app}
      <AppFacts app={admin.app} sizeLabel={t('size')} dateLabel={t('patched')} />
    {/if}

    {#if admin.toolchain.memory?.risk && !build.busy && !ranOutOfMemory}
      <JavaMemory memory={admin.toolchain.memory} />
    {/if}

    {#if !build.busy && !admin.pending}
      <ReleaseNotice
        {api}
        app="companion"
        installed={admin.app?.versionName ?? null}
        disabled={build.working || !certificateReady}
        ondownload={() => build.act(() => api(companionAdminStatus, '/api/manage/companion/download', 'POST', {}))}
      />
    {/if}

    {#if job && (job.state !== 'done' || watched)}
      <JobProgress id="companion-job" {job} {labels} {weights} {headline} {detail} {upload}>
        {#if upload}
          <button type="button" onclick={() => request?.abort()}>{t('stop_upload')}</button>
        {:else if job.state === 'running'}
          {#if job.kind === 'toolchain' && admin.pending}
            <p class="hint">{t('companion_build_upload_resume_hint')}</p>
          {/if}
          <button
            type="button"
            disabled={build.working}
            onclick={() => build.act(() => api(companionAdminStatus, '/api/manage/companion/cancel', 'POST', {}))}
            >{t('stop')}</button
          >
          <p class="hint">{t('companion_build_build_background_hint')}</p>
        {:else if ranOutOfMemory && admin.toolchain.memory}
          <JavaMemory memory={admin.toolchain.memory} failed rebuildable={!!admin.original} />
        {:else if admin.pending}
          {#if admin.toolchain.supported}
            <p class="ask">
              {t('companion_build_build_automatic_rebuild_hint', {
                value1: admin.toolchain.java ? 'APKEditor' : t('java_and_apkeditor'),
                value2: megabytes(admin.toolchain.downloadBytes),
              })}
            </p>
            <button type="button" class="primary" disabled={build.working} onclick={installTools}
              >{t('companion_build_toolchain_download_action')}</button
            >
          {:else}
            <p class="ask">{t('companion_build_build_manual_rebuild_hint')}</p>
          {/if}
          <button
            type="button"
            disabled={build.working}
            onclick={() =>
              build.act(
                () => api(companionAdminStatus, '/api/manage/companion/pending', 'DELETE', {}),
                t('upload_discarded'),
              )}>{t('discard_upload')}</button
          >
        {/if}
      </JobProgress>
    {/if}

    {#if !build.busy && !admin.pending && uploadOpen}
      <UploadDrop
        bind:this={drop}
        accept={accepted}
        title={admin.app ? t('upload_a_newer_companion') : t('upload_companion')}
        detail={t('companion_build_upload_dropzone', { value1: megabytes(admin.uploadLimit) })}
        disabled={!certificateReady}
        onfile={send}
      />
      <p class="hint">
        {t('companion_build_upload_toolchain_hint', { size: megabytes(admin.toolchain.downloadBytes) })}
      </p>
    {/if}
    {#if uploadError}<p class="notice failed" role="alert">{uploadError}</p>{/if}

    {#if admin.app && !build.busy && !admin.pending && !uploadOpen}
      <ReplaceButton
        label={t('upload_a_newer_companion')}
        disabled={!certificateReady}
        onclick={() => void openUpload()}
      />
    {:else if admin.app && !build.busy && !admin.pending && replacing}
      <button type="button" onclick={closeUpload}>{t('cancel')}</button>
    {/if}
    {#if build.notice}<p class="hint" role="status">{build.notice}</p>{/if}
  </section>

  {#if admin.original || admin.app}
    <section class="panel" aria-labelledby="companion-saved">
      <h2 id="companion-saved">{t('saved_upload')}</h2>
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
        <p class="hint">{t('companion_build_upload_missing_hint')}</p>
      {/if}
      <div class="actions">
        {#if admin.original}
          <button
            type="button"
            class:primary={!!admin.app && !admin.app.current}
            disabled={build.working || build.busy || !certificateReady}
            onclick={() => build.act(() => api(companionAdminStatus, '/api/manage/companion/rebuild', 'POST', {}))}
            >{t('build_again')}</button
          >
        {/if}
        {#if admin.app}
          <button
            type="button"
            disabled={build.working || build.busy}
            onclick={() =>
              build.act(() => api(companionAdminStatus, '/api/manage/companion/app', 'DELETE', {}), t('app_removed'))}
            >{t('app_remove_action')}</button
          >
        {/if}
      </div>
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
    margin: 0.4rem 0 0;
    color: var(--muted);
    font-size: 0.875rem;
  }
  .notice.failed {
    color: var(--alarm);
    border-left: 3px solid #ff6b57;
    padding-left: 0.75rem;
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
    align-items: center;
  }

  .ask {
    margin: 1rem 0 0;
  }
</style>
