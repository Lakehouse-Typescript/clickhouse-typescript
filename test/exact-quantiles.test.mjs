import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import {
  aggregateFunctionDataType, aggregateFunctionInfo, aggregateFunctionStateForRows,
  finalizeAggregateFunctionState, mergeAggregateFunctionStates, ClickHouseEngine, MergeTreeStore,
  createNativeTcpServer, closeNativeTcpServer,
} from '../dist/index.js';

test('exact quantile states preserve levels and merge values', () => {
  const type = aggregateFunctionDataType('quantilesExact', ['UInt16'], [0, 0.25, 0.5, 1]);
  assert.equal(type, 'AggregateFunction(quantilesExact(0, 0.25, 0.5, 1), UInt16)');
  assert.deepEqual(aggregateFunctionInfo(type).parameters, [0, 0.25, 0.5, 1]);
  const left = aggregateFunctionStateForRows(type, [[3], [1]]);
  const right = aggregateFunctionStateForRows(type, [[2], [0]]);
  assert.deepEqual(finalizeAggregateFunctionState(type, mergeAggregateFunctionStates(type, left, right)), [0, 1, 2, 3]);
  assert.equal(aggregateFunctionInfo('AggregateFunction(quantileExact(1.1), UInt8)'), undefined);
  assert.equal(aggregateFunctionInfo('AggregateFunction(quantilesExact, UInt8)'), undefined);
  assert.throws(() => aggregateFunctionDataType('quantileExact', ['String'], [0.5]));
  const nullable = aggregateFunctionDataType('quantileExact', ['Nullable(Float64)'], [0.5]);
  const nan = aggregateFunctionStateForRows(nullable, [[NaN], [null]]);
  assert.equal(Buffer.from(nan).toString('hex'), '0100');
  assert.ok(Number.isNaN(finalizeAggregateFunctionState(nullable, nan)));
  assert.equal(finalizeAggregateFunctionState(nullable, aggregateFunctionStateForRows(nullable, [[null]])), null);
});

test('plural quantile states retain the nullable condition flag', () => {
  const type = aggregateFunctionDataType('quantilesExactIf', ['UInt64', 'Nullable(UInt8)'], [0.25, 0.75]);
  const empty = aggregateFunctionStateForRows(type, [[1n, 0], [2n, null]]);
  const present = aggregateFunctionStateForRows(type, [[1n, 1], [2n, null]]);
  assert.equal(Buffer.from(empty).toString('hex'), '0100');
  assert.equal(Buffer.from(present).toString('hex'), '01010100000000000000');
  assert.deepEqual(finalizeAggregateFunctionState(type, mergeAggregateFunctionStates(type, empty, present)), [1n, 1n]);
});

test('exact quantiles work in SQL, conditionals, windows and merged states', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-quantiles-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    const engine = new ClickHouseEngine(store);
    const result = await engine.execute(
      'SELECT quantileExact(number) AS a, quantileExact(0.25)(number) AS b, ' +
      'quantilesExact(1,0,0.5,0.25)(number) AS c, quantileExactIf(0.5)(number,number>1) AS d, ' +
      'toTypeName(quantilesExactState(0.1,0.9)(number)) AS t FROM numbers(4)',
    );
    assert.deepEqual(result.rows, [{ a: 2n, b: 1n, c: [3n, 0n, 2n, 1n], d: 3n,
      t: 'AggregateFunction(quantilesExact(0.1, 0.9), UInt64)' }]);
    const merged = await engine.execute(
      'SELECT quantilesExactMerge(0.25,0.75)(s) AS a, toTypeName(quantilesExactMergeState(0.25,0.75)(s)) AS t ' +
      'FROM (SELECT quantilesExactState(0.25,0.75)(number) AS s FROM numbers(4) GROUP BY number%2)',
    );
    assert.deepEqual(merged.rows, [{ a: [1n, 3n], t: 'AggregateFunction(quantilesExact(0.25, 0.75), UInt64)' }]);
    const relevelled = await engine.execute(
      'SELECT quantilesExactMerge(0,0.9,1)(s) AS a, toTypeName(quantilesExactMergeState(0,1)(s)) AS t ' +
      'FROM (SELECT quantileExactState(0.5)(number) AS s FROM numbers(10))',
    );
    assert.deepEqual(relevelled.rows, [{ a: [0n, 9n, 9n], t: 'AggregateFunction(quantilesExact(0, 1), UInt64)' }]);
    const variants = await engine.execute(
      'SELECT quantileExactLow(0.5)(number) AS lo, quantileExactHigh(0.5)(number) AS hi, ' +
      'quantilesExactInclusive(0,0.5,1)(number) AS i, quantilesExactExclusive(0.25,0.5,0.75)(number) AS e ' +
      'FROM numbers(4)',
    );
    assert.deepEqual(variants.rows, [{ lo: 1n, hi: 2n, i: [0, 1.5, 3], e: [0.25, 1.5, 2.75] }]);
    await assert.rejects(engine.execute('SELECT quantileExactExclusive(0)(number) FROM numbers(2)'));
    await assert.rejects(engine.execute('SELECT quantileExactInclusive(0.5)(toDecimal32(number,2)) FROM numbers(2)'));
    await assert.rejects(engine.execute('SELECT quantileExactLowMerge(0.5)(s) FROM ' +
      '(SELECT quantileExactState(0.5)(number) AS s FROM numbers(2))'));
    const aliases = await engine.execute(
      'SELECT medianExact(number) AS a, medianExactLow(number) AS lo, medianExactHigh(number) AS hi, ' +
      'medianExactWeighted(0.5)(number,number) AS w, ' +
      'medianExactWeightedInterpolated(0.5)(number,toUInt8(1)) AS i, ' +
      'toTypeName(medianExactIfState(0.5)(number,number>1)) AS t FROM numbers(4)',
    );
    assert.deepEqual(aliases.rows, [{ a: 2n, lo: 1n, hi: 2n, w: 2n, i: 1.5,
      t: 'AggregateFunction(quantileExactIf(0.5), UInt64, UInt8)' }]);
    const unnamed = await engine.execute('SELECT medianExact(number) FROM numbers(4)');
    assert.deepEqual(unnamed.columns, ['medianExact(number)']);
    assert.equal(aggregateFunctionDataType('medianExactLow', ['UInt64'], [0.5]),
      'AggregateFunction(quantileExactLow(0.5), UInt64)');
    const window = await engine.execute(
      'SELECT quantileExact(0.5)(number) OVER (ORDER BY number ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS a FROM numbers(3)',
    );
    assert.deepEqual(window.rows, [{ a: 0n }, { a: 1n }, { a: 1n }]);
    const nullable = await engine.execute(
      'SELECT quantileExact(0.5)(toNullable(number)) AS a, quantilesExact(0,1)(toNullable(number)) AS b, ' +
      'toTypeName(quantileExact(0.5)(toNullable(number))) AS t FROM numbers(0)',
    );
    assert.deepEqual(nullable.rows, [{ a: null, b: [0n, 0n], t: 'Nullable(UInt64)' }]);
    for (const expression of ['quantileExact(-0.1)(number)', 'quantileExact(1.1)(number)',
      'quantileExact(0.1,0.2)(number)', 'quantilesExact(number)', 'quantileExact(number)(number)',
      'quantileExact(0.5)(toString(number))']) {
      await assert.rejects(engine.execute(`SELECT ${expression} FROM numbers(3)`));
    }
    await assert.rejects(engine.execute('SELECT quantileExactMerge(0.9)(s) FROM ' +
      '(SELECT sumState(number) AS s FROM numbers(3))'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('exact quantile states exchange with the ClickHouse client', {
  skip: !process.env.CLICKHOUSE_REFERENCE_BINARY,
}, async () => {
  const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-quantile-native-'));
  let server;
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    const engine = new ClickHouseEngine(store);
    await engine.execute('CREATE TABLE states (id UInt8, a AggregateFunction(quantileExact(0.5), UInt16), ' +
      'b AggregateFunction(quantilesExact(0.1, 0.9), Nullable(Int32))) ENGINE = MergeTree ORDER BY id');
    const reference = spawnSync(binary, ['local', '--query',
      'SELECT quantileExactState(0.5)(toUInt16(number)), quantilesExactState(0.1,0.9)(toNullable(toInt32(number))) ' +
      'FROM numbers(4) FORMAT RowBinary'], { timeout: 60_000 });
    assert.ifError(reference.error);
    assert.equal(reference.status, 0, reference.stderr.toString());
    server = createNativeTcpServer(engine);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const run = (query, input = Buffer.alloc(0)) => {
      const operation = promisify(execFile)(binary, [
        'client', '--host', '127.0.0.1', '--port', String(server.address().port), '--query', query,
      ], { timeout: 30_000, encoding: 'buffer' });
      operation.child.stdin.end(input);
      return operation;
    };
    await run('INSERT INTO states FORMAT RowBinary', Buffer.concat([Buffer.from([1]), reference.stdout]));
    await engine.execute('INSERT INTO states SELECT 2, quantileExactState(0.5)(toUInt16(number+4)), ' +
      'quantilesExactState(0.1,0.9)(toNullable(toInt32(number+4))) FROM numbers(2)');
    const result = await run('SELECT quantileExactMerge(0.5)(a),quantilesExactMerge(0.1,0.9)(b) FROM states');
    assert.equal(result.stdout.toString(), '3\t[0,5]\n');
    const bytes = await run('SELECT a,b FROM states WHERE id=1 FORMAT RowBinary');
    assert.deepEqual(bytes.stdout, reference.stdout);
  } finally {
    if (server) await closeNativeTcpServer(server);
    await rm(root, { recursive: true, force: true });
  }
});
