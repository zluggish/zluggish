import type { Database } from '#src/db/schema';
import {
  DummyDriver,
  expressionBuilder,
  Kysely,
  sql,
  SqliteAdapter,
  SqliteIntrospector,
  SqliteQueryCompiler,
} from 'kysely';
import type { Compilable } from 'kysely';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';

export const query = new Kysely<Database>({
  dialect: {
    createAdapter: () => new SqliteAdapter(),
    createDriver: () => new DummyDriver(),
    createIntrospector: (db) => new SqliteIntrospector(db),
    createQueryCompiler: () => new SqliteQueryCompiler(),
  },
});

export function visibleTo(viewer: number | bigint | null) {
  const eb = expressionBuilder<Database, 'activity'>();

  return eb.or([
    eb('player_id', '=', viewer),
    eb.and([eb(sql<number>`coalesce(privateActivity, 0)`, '=', 0), eb(sql<number>`coalesce(privacy, 0)`, '=', 0)]),
  ]);
}

type BigIntRow<Row> = {
  [Key in keyof Row]: number extends Row[Key] ? Row[Key] | bigint : Row[Key];
};

type NumberRow<Row> = {
  [Key in keyof Row]: bigint extends Row[Key] ? Exclude<Row[Key], bigint> | number : Row[Key];
};

function safeNumber(value: number | bigint) {
  return value >= Number.MIN_SAFE_INTEGER && value <= Number.MAX_SAFE_INTEGER ? Number(value) : value;
}

export class SqliteExecutor {
  constructor(private readonly db: DatabaseSync) {}

  private prepare<Row>(builder: Compilable<Row>, bigints = false) {
    const compiled = builder.compile();
    const statement = this.db.prepare(compiled.sql);
    statement.setReadBigInts(bigints);

    // SAFETY: Parameters come from typed SQLite query values or parameterized
    // sql expressions; node:sqlite validates their runtime representation.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    return { statement, parameters: compiled.parameters as Array<SQLInputValue> };
  }

  all<Row>(builder: Compilable<Row>): Array<NumberRow<Row>>;
  all<Row>(builder: Compilable<Row>, bigints: true): Array<BigIntRow<Row>>;
  all<Row>(builder: Compilable<Row>, bigints = false): Array<NumberRow<Row>> | Array<BigIntRow<Row>> {
    const { statement, parameters } = this.prepare(builder, bigints);

    // SAFETY: Kysely infers the selected columns; setReadBigInts determines
    // the integer representation and SQLite leaves REAL columns as numbers.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    return statement.all(...parameters) as Array<NumberRow<Row>> | Array<BigIntRow<Row>>;
  }

  get<Row>(builder: Compilable<Row>): NumberRow<Row> | undefined;
  get<Row>(builder: Compilable<Row>, bigints: true): BigIntRow<Row> | undefined;
  get<Row>(builder: Compilable<Row>, bigints = false): NumberRow<Row> | BigIntRow<Row> | undefined {
    const { statement, parameters } = this.prepare(builder, bigints);

    // SAFETY: The compiled selection defines the row and setReadBigInts
    // controls integer decoding, just as in all().
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    return statement.get(...parameters) as NumberRow<Row> | BigIntRow<Row> | undefined;
  }

  run(builder: Compilable) {
    const { statement, parameters } = this.prepare(builder, true);
    const result = statement.run(...parameters);

    return { changes: safeNumber(result.changes), lastInsertRowid: safeNumber(result.lastInsertRowid) };
  }
}
