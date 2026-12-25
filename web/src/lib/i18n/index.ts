import catalog from '@zluggish/i18n/en.json' with { type: 'json' };
import { createTranslator } from './translate';

export const t = createTranslator(catalog);
