import { t } from './i18n/index';
import type { GameForm } from '../lib/game-app.dto';

export function values(form: GameForm) {
  return Object.fromEntries(
    form.fields.map((field) => [field.name, field.value ?? (field.type === 'checkbox' ? false : '')]),
  );
}

export function validation(form: GameForm, draft: Record<string, string | boolean>) {
  const errors: Record<string, Array<string>> = {};

  for (const field of form.fields) {
    if (field.required && !draft[field.name]) {
      errors[field.name] = [t('validation_required')];
    }
  }

  return errors;
}

export function safeNavigation(path: string) {
  return path.startsWith('/') && !path.startsWith('//') && !path.includes('\\') && !/%(?:2f|5c)/i.test(path);
}
