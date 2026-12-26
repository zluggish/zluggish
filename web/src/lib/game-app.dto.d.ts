export interface GameField {
  name: string;
  label: string;
  type?: 'text' | 'password' | 'checkbox' | 'hidden' | 'select';
  value?: string | boolean;
  required?: boolean;
  autocomplete?: 'username' | 'new-password' | 'current-password' | 'one-time-code';
  autofocus?: boolean;
  options?: Array<{ value: string; label: string }>;
}

export interface GameForm {
  id: string;
  action: string;
  fields: Array<GameField>;
  buttons: Array<{ label: string }>;
  navigation?: boolean;
  primary?: boolean;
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
