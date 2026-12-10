import { query, SqliteExecutor } from '#src/db/query';
import { sql } from 'kysely';
import type { DatabaseSync } from 'node:sqlite';

export class RecordsRepository {
  private readonly executor: SqliteExecutor;

  constructor(db: DatabaseSync) {
    this.executor = new SqliteExecutor(db);
  }

  updateRouteResult(player: number, id: number | bigint) {
    return this.executor.run(query.updateTable('route_result').set({ player_id: player }).where('id', '=', id));
  }

  listRouteResult(player: number) {
    return this.executor.all(
      query
        .selectFrom('route_result')
        .select('route_hash')
        .select(({ fn }) => [fn.min('world_time').as('first'), fn.max('world_time').as('last')])
        .where('player_id', '=', player)
        .groupBy('route_hash'),
    );
  }

  findPrivateEvent(id: number | bigint) {
    return this.executor.get(query.selectFrom('private_event').select('json').where('id', '=', id));
  }

  routeBadgeCount(player: number) {
    return (
      this.executor.get(
        query
          .selectFrom('route_result')
          .select(({ fn }) => fn.countAll<number>().as('count'))
          .where('player_id', '=', player)
          .where('route_hash', '>=', 10_000)
          .where('route_hash', '<=', 11_000),
      )?.count ?? 0
    );
  }

  riddenClimbRoads(player: number) {
    return this.executor
      .all(
        query
          .selectFrom('route_result')
          .select('route_hash')
          .distinct()
          .where('player_id', '=', player)
          .where('route_hash', '>=', 10_000)
          .where('route_hash', '<=', 11_000),
      )
      .map((row) => String(row.route_hash));
  }

  climbPortalStats(player: number) {
    return this.executor.all(
      query
        .selectFrom('route_result')
        .select('route_hash')
        .select(({ fn }) => [
          fn.countAll<number>().as('rides'),
          fn.min('elapsed_ms').filterWhere('elapsed_ms', '>', 0).as('best_ms'),
          fn.max('world_time').as('last_world_time'),
        ])
        .where('player_id', '=', player)
        .where('route_hash', '>=', 10_000)
        .where('route_hash', '<=', 11_000)
        .groupBy('route_hash'),
    );
  }

  ensureRoute(player: number, hash: number) {
    const existing = this.executor.get(
      query.selectFrom('route_result').select('id').where('player_id', '=', player).where('route_hash', '=', hash),
    );

    if (!existing) {
      this.executor.run(query.insertInto('route_result').values({ player_id: player, route_hash: hash }));
    }
  }

  segmentLeaderboard(segment: bigint | null, since: bigint | null) {
    let selection = query.selectFrom('segment_result').selectAll();

    if (segment !== null) {
      selection = selection.where('segment_id', '=', segment);
    }

    if (since !== null) {
      selection = selection.where('world_time', '>', since);
    }

    return this.executor.all(selection.orderBy('elapsed_ms'), true);
  }

  riderSegments(player: bigint, segment: bigint | null, sport: number | null) {
    let selection = query.selectFrom('segment_result').selectAll().where('player_id', '=', player);

    if (segment !== null) {
      selection = selection.where('segment_id', '=', segment);
    }

    if (sport !== null) {
      selection = selection.where(sql<number>`coalesce(sport, 0)`, '=', sport);
    }

    return this.executor.all(selection.orderBy('id'), true);
  }
}
