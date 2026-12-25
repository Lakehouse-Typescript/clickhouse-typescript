import { decodeByteString } from '../byte-string.js';
import type { DataType } from '../types.js';
import type { AggregateDefinition, AggregateImplementation } from './registry.js';
import { badArguments, illegalArgument, integerLayout, plainType, stringBytes, wrongArgumentCount } from './support.js';

const MAX_EVENTS = 64;

interface Node {
  /** ClickHouse keeps 32 bits of the timestamp, also for UInt64. */
  readonly time: number;
  readonly value: string | Uint8Array;
  readonly bytes: Uint8Array;
  /** Bit `n` tells whether the row matches event `n`. */
  readonly events: bigint;
  readonly canBeBase: boolean;
}

interface Sequence {
  nodes: Node[];
  sorted: boolean;
}

function compareNodes(left: Node, right: Node): number {
  if (left.time !== right.time) return left.time < right.time ? -1 : 1;
  // Only the common length counts, so that a prefix is equal to a longer value.
  const length = Math.min(left.bytes.length, right.bytes.length);
  return Buffer.compare(left.bytes.subarray(0, length), right.bytes.subarray(0, length));
}

function sort(state: Sequence): void {
  if (state.sorted) return;
  state.nodes.sort(compareNodes);
  state.sorted = true;
}

const sequenceNextNode: AggregateDefinition = {
  name: 'sequenceNextNode',
  resolve: (call): AggregateImplementation<Sequence> => {
    const { name, parameters } = call;
    if (parameters.length < 2) throw wrongArgumentCount(`Aggregate function '${name}' requires 2 parameters (direction, head)`);
    const [direction, base] = parameters;
    if (typeof direction !== 'string' || typeof base !== 'string') {
      throw illegalArgument(`Aggregate function '${name}' requires 'String' parameters`);
    }
    if (!['forward', 'backward'].includes(direction)) {
      throw badArguments(`Aggregate function ${name} doesn't support a parameter: ${direction}`);
    }
    if (!['head', 'tail', 'first_match', 'last_match'].includes(base)) {
      throw badArguments(`Aggregate function ${name} doesn't support a parameter: ${base}`);
    }
    if (direction === 'backward' && base === 'head' || direction === 'forward' && base === 'tail') {
      throw badArguments(`Invalid argument combination of '${base}' with '${direction}'`);
    }
    if (call.types.length < 3) throw wrongArgumentCount(`Aggregate function ${name} requires at least 3 arguments`);
    const types = call.types.map(plainType);
    const count = types.length - 3;
    if (count > MAX_EVENTS) {
      throw wrongArgumentCount(
        `Aggregate function '${name}' requires at most ${MAX_EVENTS + 3} (timestamp, value_column, ...${MAX_EVENTS} events) arguments`);
    }
    if (!/^(?:UInt8|Bool)$/.test(types[2]!)) {
      throw illegalArgument(`Illegal type ${types[2]} of third argument of aggregate function ${name}, must be UInt8`);
    }
    types.forEach((type, index) => {
      if (index > 2 && !/^(?:UInt8|Bool)$/.test(type)) {
        throw illegalArgument(`Illegal type '${type}' of ${index + 1} argument of aggregate function '${name}', must be UInt8`);
      }
    });
    if (types[1] !== 'String') {
      throw illegalArgument(`Illegal type ${types[1]} of second argument of aggregate function ${name}, must be String`);
    }
    const timeType: DataType = types[0] === 'Date' ? 'UInt16' : /^DateTime(?:\(|$)/.test(types[0]!) ? 'UInt32' : types[0]!;
    const layout = integerLayout(timeType);
    if (layout?.signed !== false || layout.bits > 64) {
      throw illegalArgument(`Illegal type ${types[0]} of first argument of aggregate function ${name}, must be Unsigned Number, Date, DateTime`);
    }
    const oneSided = base === 'head' || base === 'tail';
    const forward = direction === 'forward';
    return {
      resultType: 'Nullable(String)' as DataType,
      create: () => ({ nodes: [], sorted: false }),
      add: (state, values) => {
        let events = 0n;
        for (let index = 0; index < count; index += 1) if (Number(values[index + 3]) !== 0) events |= 1n << BigInt(index);
        const value = values[1] as string | Uint8Array;
        const time = typeof values[0] === 'bigint' ? Number(values[0] & 0xffff_ffffn) : values[0] as number;
        state.nodes.push({ time, value, bytes: stringBytes(value), events, canBeBase: Number(values[2]) !== 0 });
        state.sorted = false;
      },
      merge: (state, other) => {
        if (other.nodes.length === 0) return;
        if (state.nodes.length === 0) {
          state.nodes = other.nodes;
          state.sorted = other.sorted;
          return;
        }
        for (const node of other.nodes) state.nodes.push(node);
        state.sorted = false;
      },
      write: (state, out) => {
        sort(state);
        out.bool(state.sorted);
        // The rows far from the base cannot change the result.
        const size = oneSided ? Math.min(count + 1, state.nodes.length) : state.nodes.length;
        const nodes = base === 'tail' ? state.nodes.slice(state.nodes.length - size) : state.nodes.slice(0, size);
        out.varuint(nodes.length);
        for (const node of nodes) {
          out.string(node.bytes);
          out.u32(node.time);
          out.u64(node.events);
          out.bool(node.canBeBase);
        }
      },
      read: (input) => {
        const sorted = input.bool();
        const nodes: Node[] = [];
        for (let left = input.size(); left > 0; left -= 1) {
          const bytes = input.string();
          nodes.push({
            value: decodeByteString(bytes), bytes, time: input.u32(), events: input.u64(), canBeBase: input.bool(),
          });
        }
        return { nodes, sorted };
      },
      finalize: (state) => {
        const { nodes } = state;
        if (nodes.length <= count) return null;
        sort(state);
        const start = base === 'head' ? nodes[0]!.canBeBase ? 0 : -1
          : base === 'tail' ? nodes.at(-1)!.canBeBase ? nodes.length - 1 : -1
          : base === 'first_match' ? nodes.findIndex((node) => node.canBeBase) : nodes.findLastIndex((node) => node.canBeBase);
        if (start < 0) return null;
        const step = forward ? 1 : -1;
        for (let index = 0; index < count; index += 1) {
          const node = nodes[start + index * step];
          if (node === undefined || (node.events >> BigInt(index) & 1n) === 0n) return null;
        }
        return nodes[start + count * step]?.value ?? null;
      },
    };
  },
};

export const sequenceNextNodeAggregates: readonly AggregateDefinition[] = [sequenceNextNode];
