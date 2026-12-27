import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ClickHouseError, isClickHouseError,
} from 'clickhouse-typescript/errors';

test('isClickHouseError matches the public class and code', () => {
  const error = new ClickHouseError('UNKNOWN_TABLE', 'Missing table');
  assert.ok(isClickHouseError(error));
  assert.ok(isClickHouseError(error, 60));
  assert.ok(isClickHouseError(error, -1, 60));
  assert.equal(isClickHouseError(error, -1), false);
  assert.equal(isClickHouseError({ code: 60 }), false);
  assert.equal(isClickHouseError(null), false);
});
