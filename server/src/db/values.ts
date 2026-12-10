import { sql } from 'kysely';

export type IntegerInput = number | bigint | string;

export function integer(value: IntegerInput) {
  return sql<number | bigint>`${value}`;
}
