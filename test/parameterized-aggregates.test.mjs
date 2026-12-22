import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import {
  aggregateFunctionDataType, aggregateFunctionInfo, aggregateFunctionStateForRows, finalizeAggregateFunctionState,
  mergeAggregateFunctionStates, ClickHouseEngine, MergeTreeStore, createNativeTcpServer, closeNativeTcpServer,
} from '../dist/index.js';

test('bounded aggregate states retain and enforce their limits', () => {
  for (const name of ['groupArray', 'groupUniqArray']) {
    const type = aggregateFunctionDataType(name, ['UInt8'], [3n]);
    assert.equal(type, `AggregateFunction(${name}(3), UInt8)`);
    assert.deepEqual(aggregateFunctionInfo(type), { functionName: name.toLowerCase(), argumentTypes: ['UInt8'], parameters: [3n] });
    const left = aggregateFunctionStateForRows(type, [[1], [2], [2]]);
    const right = aggregateFunctionStateForRows(type, [[2], [3], [4]]);
    const merged = mergeAggregateFunctionStates(type, left, right);
    assert.deepEqual(finalizeAggregateFunctionState(type, merged), name === 'groupArray' ? [1, 2, 2] : [1, 2, 3]);
    assert.throws(() => aggregateFunctionDataType(name, ['UInt8'], [0n]));
    assert.throws(() => aggregateFunctionDataType(name, ['UInt8'], [1n, 2n]));
  }
  assert.equal(aggregateFunctionInfo('AggregateFunction(groupArray(0), UInt8)'), undefined);
  assert.equal(aggregateFunctionInfo('AggregateFunction(sum(3), UInt8)'), undefined);
});

test('bounded aggregates work in SQL, combinators, and windows', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-bounded-'));
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    const engine = new ClickHouseEngine(store);
    const result = await engine.execute(
      'SELECT groupArray(1+2)(number) AS a, length(groupUniqArray(2)(number%3)) AS u, ' +
      'groupArrayIf(2)(number,number%2=0) AS c, toTypeName(groupArrayState(3)(number)) AS t, ' +
      'toTypeName(groupArrayStateIf(2)(number,number>1)) AS ti FROM numbers(6)',
    );
    assert.deepEqual(result.rows, [{ a: [0n, 1n, 2n], u: 2n, c: [0n, 2n],
      t: 'AggregateFunction(groupArray(3), UInt64)', ti: 'AggregateFunction(groupArray(2), UInt64)' }]);
    const merged = await engine.execute(
      'SELECT groupArrayMerge(3)(s) AS a, toTypeName(groupArrayMergeState(3)(s)) AS t FROM ' +
      '(SELECT groupArrayState(3)(number) AS s FROM numbers(6) GROUP BY number%2)',
    );
    assert.equal(merged.rows[0].a.length, 3);
    assert.equal(merged.rows[0].t, 'AggregateFunction(groupArray(3), UInt64)');
    const windows = await engine.execute(
      'SELECT groupArray(2)(number) OVER (ORDER BY number ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS a FROM numbers(3)',
    );
    assert.deepEqual(windows.rows, [{ a: [0n] }, { a: [0n, 1n] }, { a: [0n, 1n] }]);
    const wide = await engine.execute(
      'SELECT groupArray(18446744073709551615)(number) AS a, groupArray(true)(number) AS b FROM numbers(2)',
    );
    assert.deepEqual(wide.rows, [{ a: [0n, 1n], b: [0n] }]);
    const conditional = await engine.execute(
      'SELECT groupArrayIfMerge(2)(s) AS a FROM ' +
      '(SELECT groupArrayIfState(2)(number,number>0) AS s FROM numbers(4) GROUP BY number%2)',
    );
    assert.equal(conditional.rows[0].a.length, 2);
    for (const parameter of ['0', '-1', '1.5', "'3'", 'number', '2,3']) {
      await assert.rejects(engine.execute(`SELECT groupArray(${parameter})(number) FROM numbers(3)`));
    }
    for (const merge of ['groupArrayMerge(s)', 'groupArrayMerge(2)(s)']) {
      await assert.rejects(engine.execute(`SELECT ${merge} FROM (SELECT groupArrayState(3)(number) AS s FROM numbers(4))`));
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('bounded states exchange with the ClickHouse native client', {
  skip: !process.env.CLICKHOUSE_REFERENCE_BINARY,
}, async () => {
  const binary = process.env.CLICKHOUSE_REFERENCE_BINARY;
  const root = await mkdtemp(join(tmpdir(), 'clickhouse-bounded-native-'));
  let server;
  try {
    const store = new MergeTreeStore(root);
    await store.open();
    const engine = new ClickHouseEngine(store);
    await engine.execute('CREATE TABLE states (id UInt8, a AggregateFunction(groupArray(3), UInt64), ' +
      'u AggregateFunction(groupUniqArray(2), String)) ENGINE = MergeTree ORDER BY id');
    const reference = spawnSync(binary, ['local', '--query',
      'SELECT groupArrayState(3)(number), groupUniqArrayState(2)(toString(number)) FROM numbers(2) FORMAT RowBinary',
    ], { timeout: 60_000 });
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
    await engine.execute("INSERT INTO states SELECT 2, groupArrayState(3)(number+2), " +
      "groupUniqArrayState(2)(toString(number+2)) FROM numbers(2)");
    const result = await run('SELECT length(groupArrayMerge(3)(a)),length(groupUniqArrayMerge(2)(u)) FROM states');
    assert.equal(result.stdout.toString(), '3\t2\n');
    const bytes = await run('SELECT a,u FROM states WHERE id=1 FORMAT RowBinary');
    assert.deepEqual(bytes.stdout, reference.stdout);
  } finally {
    if (server) await closeNativeTcpServer(server);
    await rm(root, { recursive: true, force: true });
  }
});
