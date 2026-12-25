import assert from 'node:assert/strict';
import test from 'node:test';
import { withEngine } from './function-cases.mjs';

/** 200 rows with the coordinates a, b and c, d (longitude and latitude). */
export const COORDINATES = `(SELECT number AS n,
  (cityHash64(number, 1) % 3600000) / 10000 - 180 AS a, (cityHash64(number, 2) % 1700000) / 10000 - 85 AS b,
  (cityHash64(number, 3) % 3600000) / 10000 - 180 AS c, (cityHash64(number, 4) % 1700000) / 10000 - 85 AS d
  FROM numbers(200))`;

/** Declares one test for expressions over the coordinates. A case is [expression, combined hash of all results]. */
export function testCoordinateDigests(title, cases) {
  test(title, () => withEngine(async (engine) => {
    for (const [expression, expected] of cases) {
      const { rows } = await engine.execute(
        `SELECT toString(groupBitXor(cityHash64(n, toString(${expression})))) AS digest FROM ${COORDINATES}`);
      assert.equal(rows[0].digest, expected, expression);
    }
  }));
}
