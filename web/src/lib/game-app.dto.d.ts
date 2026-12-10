export interface GameField {
  name: string;
  label: string;
  type?: 'text' | 'password' | 'checkbox' | 'hidden' | 'select';
  value?: string | boolean;
  placeholder?: string;
  required?: boolean;
  maxLength?: number;
  pattern?: string;
  autocomplete?: 'username' | 'new-password' | 'current-password' | 'one-time-code';
  matches?: string;
  autofocus?: boolean;
  when?: { field: string; value: string | boolean };
  options?: Array<{ value: string; label: string }>;
}

export interface GameForm {
  id: string;
  action: string;
  title?: string;
  fields: Array<GameField>;
  buttons: Array<{ label: string; name?: string; value?: string; skipValidation?: boolean }>;
  navigation?: boolean;
  confirmation?: string;
  primary?: boolean;
  transient?: boolean;
  user?: {
    initials: string;
    photo: string | null;
    email: string | null;
    workout?: { name: string; minutes: number } | null;
  };
}

export interface GamePageModel {
  kind: 'login' | 'unlock' | 'dashboard' | 'message';
  title: string;
  csrf: string;
  version: string;
  zwiftVersion?: string;
  webApp?: string | null;
  forms: Array<GameForm>;
  back?: { href: string; label: string };
  retry?: { href: string; label: string };
  signIn?: { href: string; label: string };
  accessEmail?: string | null;
  message?: string;
  failed?: boolean;
  warning?: string;
  errorStatus?: 400 | 403 | 409;
}

export type FormResult<T> =
  | { ok: true; data: T; message?: string; redirectTo?: string }
  | { ok: false; message: string; fieldErrors?: Record<string, Array<string>>; reload?: boolean };

export interface GameSaved {
  page?: GamePageModel;
}
