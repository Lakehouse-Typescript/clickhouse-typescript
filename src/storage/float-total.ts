const LANES = 16;
const BLOCK_SIZE = 65_409;

/**
 * Adds numbers in the order of ClickHouse, because the order decides about the last digits. ClickHouse adds the rows of a
 * block in 16 lanes and then every lane to the total. The rows that did not fill all lanes come last, as one sum. A NULL
 * value counts as a zero.
 */
export class FloatTotal {
  private readonly lanes = new Float64Array(LANES);
  private readonly waiting = new Float64Array(LANES);
  private rows = 0;
  private total = 0;

  add(value: number): void {
    const lane = this.rows % LANES;
    this.waiting[lane] = value;
    this.rows += 1;
    if (lane === LANES - 1) for (let index = 0; index < LANES; index += 1) this.lanes[index]! += this.waiting[index]!;
    if (this.rows === BLOCK_SIZE) this.finishBlock();
  }

  /** The total of all numbers up to now. */
  value(): number {
    this.finishBlock();
    return this.total;
  }

  private finishBlock(): void {
    if (this.rows === 0) return;
    for (const lane of this.lanes) this.total += lane;
    let rest = 0;
    for (let index = 0; index < this.rows % LANES; index += 1) rest += this.waiting[index]!;
    this.total += rest;
    this.rows = 0;
    this.lanes.fill(0);
  }
}

/** Adds the numbers from `start` up to `end`, without `end`, to a total in the order of `FloatTotal`. */
export function addRange(total: number, values: Float64Array, start: number, end: number): number {
  let result = total;
  const lanesEnd = end - (end - start) % LANES;
  if (lanesEnd > start) {
    const lanes = new Float64Array(LANES);
    for (let position = start; position < lanesEnd; position += LANES) {
      for (let index = 0; index < LANES; index += 1) lanes[index]! += values[position + index]!;
    }
    for (const lane of lanes) result += lane;
  }
  let rest = 0;
  for (let position = lanesEnd; position < end; position += 1) rest += values[position]!;
  return result + rest;
}

const GROUP_LANES = 4;

/**
 * The states of groups whose key is a single byte. ClickHouse gives every fourth row of a block to the same lane, merges the
 * lanes of a group into its state at the end of the block, and then adds the rows that are left over.
 */
export class ByteKeyStates<State> {
  private readonly states: State[] = [];
  private readonly lanes: State[][] = Array.from({ length: GROUP_LANES }, () => []);
  private readonly waiting: { readonly group: number; readonly value: unknown }[] = [];
  private rows = 0;

  constructor(
    private readonly empty: State,
    private readonly added: (state: State, value: unknown) => State,
    private readonly merged: (state: State, other: State) => State,
  ) {}

  start(): void {
    this.states.push(this.empty);
    for (const lane of this.lanes) lane.push(this.empty);
  }

  add(group: number, value: unknown): void {
    this.waiting.push({ group, value });
    this.rows += 1;
    if (this.waiting.length === GROUP_LANES) {
      this.waiting.forEach((row, index) => {
        const lane = this.lanes[index]!;
        lane[row.group] = this.added(lane[row.group]!, row.value);
      });
      this.waiting.length = 0;
    }
    if (this.rows === BLOCK_SIZE) this.finishBlock();
  }

  state(group: number): State {
    if (this.rows > 0) this.finishBlock();
    return this.states[group]!;
  }

  private finishBlock(): void {
    for (let group = 0; group < this.states.length; group += 1) {
      for (const lane of this.lanes) this.states[group] = this.merged(this.states[group]!, lane[group]!);
    }
    for (const lane of this.lanes) lane.fill(this.empty);
    for (const { group, value } of this.waiting) this.states[group] = this.added(this.states[group]!, value);
    this.waiting.length = 0;
    this.rows = 0;
  }
}
