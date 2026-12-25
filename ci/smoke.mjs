import assert from 'node:assert/strict';
import { roundTimeSlot, calculateTimeSlots } from '../src/sql/time-slots.ts';
import { roundToPowerOfTwo } from '../src/sql/rounding-helpers.ts';

assert.equal(roundTimeSlot(3599999n, 3), 1800);
assert.equal(roundTimeSlot(3600000n, 3), 3600);
assert.deepEqual(calculateTimeSlots(1799, 1801, 1800n, 0, 0, 0, 0, false), [0, 1800, 3600]);
assert.equal(roundToPowerOfTwo(15.5, 'Float64'), 8);
