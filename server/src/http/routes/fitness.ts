import { effectRoutes } from '#src/http/effect';
import { FitnessService } from '#src/services/fitness.service';
import { StreakService } from '#src/services/streak.service';
import { authenticated } from '#src/http/routes/accounts';
import type { HttpRuntime as Runtime, RuntimeEnv } from '#src/http/runtime';
import {
  FitnessSchema,
  GoalMetricsSchema,
  SportGoalsSchema,
  WeekMetricsSchema,
} from '#src/protocol/generated/fitness_pb';
import { PowerCurveAggregationMsgSchema, StreaksSchema } from '#src/protocol/generated/profile_pb';
import { goalSchema } from '#src/dtos/fitness.dto';
import { create, toBinary } from '@bufbuild/protobuf';
import type { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { Effect, Schema } from 'effect';
import { NumberFromInput } from '#src/schema';

export function fitnessRoutes(app: Hono<RuntimeEnv>, runtime: Runtime) {
  const appRoutes = effectRoutes(app, runtime);
  appRoutes.get('/api/fitness/streaks', (c) =>
    Effect.gen(function* () {
      const streakService = yield* StreakService;

      return c.body(toBinary(StreaksSchema, yield* streakService.streaksFor(authenticated(c).player_id)));
    }),
  );
  appRoutes.get('/api/fitness/metrics-and-goals', (c) =>
    Effect.gen(function* () {
      const fitnessService = yield* FitnessService;

      const user = authenticated(c);
      const json = c.req.header('Accept')?.includes('application/json');

      const date = json
        ? Date.parse(
            `${c.req.query('year')}-${String(c.req.query('month')).padStart(2, '0')}-${String(c.req.query('weekOf')).padStart(2, '0')}T00:00:00Z`,
          )
        : Date.now();

      if (!Number.isFinite(date)) {
        throw new HTTPException(404);
      }

      const { weeks, goals, streak, useMetric } = yield* fitnessService.metrics(user.player_id, date, !!json);

      if (json) {
        const cycling = {
          weekGoalTSS: goals.weekGoalTSS,
          weekGoalCalories: goals.weekGoalCalories,
          weekGoalKjs: goals.weekGoalKjs,
          weekGoalDistanceKilometers: goals.weekGoalDistanceKilometers,
          weekGoalTimeMinutes: goals.weekGoalTimeMinutes,
          lastUpdated: goals.lastUpdated,
        };

        return c.json({
          fitnessMetrics: weeks.map((week) => ({
            startOfWeek: week.start,
            totalDistanceKilometers: week.distance / 1000,
            totalElevationMeters: week.elevation,
            totalDurationMinutes: Math.trunc(week.duration / 60_000),
            totalKilojoules: week.work,
            totalCalories: week.calories,
            totalTSS: week.tss,
            useMetric,
            weekStreak: streak,
            numStreakSavers: 0,
            fitnessScore: week.fitnessScore,
            trainingStatus: week.status,
            days: Object.fromEntries(
              week.days.map((day) => [
                day.day,
                {
                  day: day.day,
                  distanceKilometers: day.distance / 1000,
                  elevationMeters: day.elevation,
                  durationMinutes: Math.trunc(day.duration / 60_000),
                  kilojoules: day.work,
                  calories: day.calories,
                  tss: day.tss,
                  givenXp: 0,
                  powerZonePercentages: Object.fromEntries(
                    Array.from({ length: 7 }, (_, index) => [
                      String(index + 1),
                      day.powerZones[index]?.percentage ?? (index === 0 ? 1 : 0),
                    ]),
                  ),
                },
              ]),
            ),
          })),
          goalsMetrics: {
            all: cycling,
            cycling,
            running: null,
            currentGoalSetting: goals.currentGoalSetting,
          },
        });
      }

      const target = create(GoalMetricsSchema, {
        tss: Math.round(goals.weekGoalTSS),
        calories: Math.round(goals.weekGoalCalories),
        work: Math.round(goals.weekGoalKjs),
        distance: Math.trunc(goals.weekGoalDistanceKilometers * 1000),
        movingTime: Math.round(goals.weekGoalTimeMinutes * 60_000),
      });

      const [thisWeek, lastWeek] = weeks.map((week) =>
        create(WeekMetricsSchema, {
          ...week,
          distance: Math.trunc(week.distance),
          days: week.days.map((day) => ({ ...day, distance: Math.trunc(day.distance) })),
        }),
      );

      return c.body(
        toBinary(
          FitnessSchema,
          create(FitnessSchema, {
            streak,
            thisWeek,
            lastWeek,
            goals: create(SportGoalsSchema, {
              all: target,
              cycling: target,
              currentGoal: ['TSS', 'KJ', 'CALORIES', 'DISTANCE', 'TIME'].indexOf(goals.currentGoalSetting),
              lastUpdated: BigInt(Date.parse(goals.lastUpdated)),
            }),
          }),
        ),
      );
    }),
  );
  appRoutes.put('/api/fitness/fitness-goals/history', (c) =>
    Effect.gen(function* () {
      const fitnessService = yield* FitnessService;

      const user = authenticated(c);
      yield* fitnessService.saveGoals(
        user.player_id,
        Schema.decodeUnknownSync(goalSchema)(yield* Effect.promise(() => c.req.json())),
      );

      return c.body(null, 204);
    }),
  );
  appRoutes.get('/api/power-curve/best/:option', (c) =>
    Effect.gen(function* () {
      const fitnessService = yield* FitnessService;

      const user = authenticated(c);

      const days = Schema.decodeUnknownSync(
        NumberFromInput.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(100_000)),
      )(c.req.query('days') ?? 30);

      const response = yield* fitnessService.powerCurve(user.player_id, c.req.param('option'), days);

      return c.body(toBinary(PowerCurveAggregationMsgSchema, response));
    }),
  );
}
