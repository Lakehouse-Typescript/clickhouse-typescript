import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { parseDataType } from '../dist/sql/parser.js';

const reference = process.env.CLICKHOUSE_REFERENCE_BINARY;
const cases = [
  ['JSON(max_dynamic_paths=1024,max_dynamic_types=32)', 'JSON'],
  ['JSON(z String,a Decimal32(2),b Bool)', 'JSON(a Decimal(9, 2), b Bool, z String)'],
  ['JSON(max_dynamic_paths=10,max_dynamic_types=8,z String,a UInt8,SKIP foo,SKIP bar,SKIP REGEXP \'^r\',SKIP REGEXP \'^q\')',
    'JSON(max_dynamic_types=8, max_dynamic_paths=10, a UInt8, z String, SKIP bar, SKIP foo, SKIP REGEXP \'^q\', SKIP REGEXP \'^r\')'],
  ['JSON(a.b UInt64,`SKIP` String,`a-b` UInt8)', 'JSON(`SKIP` String, `a-b` UInt8, `a.b` UInt64)'],
  ['JSON(`a\\`b` UInt8)', 'JSON(`a\\`b` UInt8)'],
];

test('JSON type names use the ClickHouse order and quoting', () => {
  for (const [input, expected] of cases) {
    assert.equal(parseDataType(input), expected);
    assert.equal(parseDataType(expected), expected);
  }
  assert.equal(parseDataType('Array(JSON(z String,a UInt8))'), 'Array(JSON(a UInt8, z String))');
});

test('JSON type names agree with ClickHouse', { skip: !reference }, () => {
  for (const [input, expected] of cases) {
    const result = spawnSync(reference, ['local', '--max_threads', '1', '--background_schedule_pool_size', '4',
      '--query', `SELECT toTypeName(CAST('{}' AS ${input})) FORMAT TSVRaw`], { timeout: 30_000 });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr.toString());
    assert.equal(result.stdout.toString().trim(), expected, input);
  }
});
