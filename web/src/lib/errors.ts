import { t } from './i18n/index';

export const errorText = (error: unknown) => (error instanceof Error ? error.message : t('request_error'));
