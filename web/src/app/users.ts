import type { User } from './schemas';

type Names = Pick<User, 'username' | 'first_name' | 'last_name'>;

export const name = (user: Names) => `${user.first_name} ${user.last_name}`.trim();

export const label = (user: Names) => name(user) || user.username;

export const initials = (user: Names) => `${user.first_name.charAt(0)}${user.last_name.charAt(0)}`.toUpperCase();

export const photo = (user: Pick<User, 'player_id' | 'avatar'>) =>
  user.avatar !== null ? `/api/manage/users/${user.player_id}/avatar?v=${user.avatar}` : null;
