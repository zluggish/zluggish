import { UploadsService } from '#src/services/uploads.service';
import assert from 'node:assert/strict';
import { test } from 'node:test';

const entry = (event: number, name: string, day = '2026-05-01') => ({
  event_id: event,
  name,
  start_date_local: `${day}T07:00:00`,
});

await test('pairing needs one workout of the day with the title of the ride', () => {
  const activity = { name: 'Tempo', startDate: '2026-05-01T06:00:00Z', date: '' };
  const pair = (entries: Array<ReturnType<typeof entry>>) => UploadsService.pairedEvent(activity, entries);

  assert.equal(pair([entry(7, 'Other')]), null);
  assert.equal(pair([entry(7, 'Other'), entry(8, 'tempo '), entry(9, 'x', '2026-05-02')]), 8);
  assert.equal(pair([entry(8, 'Tempo'), entry(9, 'Tempo')]), null);
  assert.equal(
    UploadsService.pairedEvent({ name: 'Tempo', startDate: 'garbage', date: '' }, [entry(7, 'Tempo')]),
    null,
  );
});
