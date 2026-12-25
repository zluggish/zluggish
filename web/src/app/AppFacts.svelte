<script lang="ts">
  import { t } from '../lib/i18n/index';
  import { day } from '../lib/format';
  import { megabytes } from './companion';
  import type { CompanionStatus } from './companion';

  let {
    app,
    sizeLabel,
    dateLabel,
  }: {
    app: NonNullable<CompanionStatus['app']>;
    sizeLabel: string;
    dateLabel: string;
  } = $props();
</script>

<dl class="facts">
  <div>
    <dt>{t('version')}</dt>
    <dd>{app.versionName}</dd>
  </div>
  <div>
    <dt>{sizeLabel}</dt>
    <dd>{megabytes(app.bytes)}</dd>
  </div>
  <div>
    <dt>{dateLabel}</dt>
    <dd>{day(app.createdAt)}</dd>
  </div>
  <div>
    <dt>{t('certificate')}</dt>
    <dd class:alarm={!app.current}>
      {app.current ? t('current') : t('outdated')}
    </dd>
  </div>
</dl>

<style>
  .facts {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(8rem, 1fr));
    gap: 0.75rem 1rem;
    margin: 0 0 1.25rem;
  }
  .facts dt {
    color: var(--muted);
    font-size: 0.8125rem;
    font-weight: 600;
  }
  .facts dd {
    margin: 0.1rem 0 0;
    font-size: 1.125rem;
    font-weight: 800;
  }
  .facts dd.alarm {
    color: var(--alarm);
  }
</style>
