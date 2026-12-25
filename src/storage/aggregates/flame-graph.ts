import { ClickHouseError } from '../../error-definitions.js';
import { decodeByteString } from '../byte-string.js';
import type { DataType } from '../types.js';
import type { AggregateDefinition, AggregateImplementation } from './registry.js';
import { illegalArgument, requireNoParameters, stringBytes, wrongArgumentCount } from './support.js';

type Frame = bigint | string | Uint8Array;

interface TraceNode {
  readonly children: Map<string | bigint, { readonly frame: Frame; readonly node: TraceNode }>;
  size: bigint;
}

/** Allocations and deallocations of one address that have no counterpart yet. The last one comes first. */
interface Unmatched {
  readonly allocations: { readonly node: TraceNode; readonly size: bigint }[];
  readonly deallocations: bigint[];
}

interface FlameGraph {
  readonly root: TraceNode;
  readonly addresses: Map<bigint, Unmatched>;
}

const emptyNode = (): TraceNode => ({ children: new Map(), size: 0n });

function findNode(root: TraceNode, trace: readonly Frame[]): TraceNode {
  let node = root;
  for (const frame of trace) {
    if (frame === 0n) continue;
    const key = typeof frame === 'object' ? Buffer.from(frame).toString('latin1') : frame;
    let child = node.children.get(key);
    if (child === undefined) node.children.set(key, child = { frame, node: emptyNode() });
    node = child.node;
  }
  return node;
}

function takeLast<T>(items: T[], accepts: (item: T) => boolean): boolean {
  const index = items.findLastIndex(accepts);
  if (index >= 0) items.splice(index, 1);
  return index >= 0;
}

function unmatchedAt(state: FlameGraph, address: bigint): Unmatched {
  let unmatched = state.addresses.get(address);
  if (unmatched === undefined) state.addresses.set(address, unmatched = { allocations: [], deallocations: [] });
  return unmatched;
}

function allocate(state: FlameGraph, address: bigint, size: bigint, trace: readonly Frame[]): void {
  const unmatched = unmatchedAt(state, address);
  if (!takeLast(unmatched.deallocations, (item) => item === size)) unmatched.allocations.push({ node: findNode(state.root, trace), size });
}

function release(state: FlameGraph, address: bigint, size: bigint): void {
  const unmatched = unmatchedAt(state, address);
  if (!takeLast(unmatched.allocations, (item) => item.size === size)) unmatched.deallocations.push(size);
}

/** Without debug symbols, an address is the name of its frame. */
function frameText(frame: Frame): Uint8Array {
  return typeof frame === 'bigint' ? Buffer.from(`0x${frame.toString(16).padStart(16, '0')}`) : stringBytes(frame);
}

function traceLines(state: FlameGraph): unknown[] {
  const sizes = new Map<TraceNode, bigint>();
  for (const { allocations } of state.addresses.values()) {
    for (const { node, size } of allocations) sizes.set(node, (sizes.get(node) ?? 0n) + size);
  }
  const lines: unknown[] = [];
  const visit = (node: TraceNode, path: readonly Uint8Array[]): void => {
    for (const child of node.children.values()) {
      const text = frameText(child.frame);
      visit(child.node, path.length === 0 ? [text] : [...path, Buffer.from(';'), text]);
    }
    const size = node.size + (sizes.get(node) ?? 0n);
    if (size > 0n) lines.push(decodeByteString(Buffer.concat([...path, Buffer.from(` ${size}`)])));
  };
  visit(state.root, []);
  return lines;
}

const noSerialization = (name: string): ClickHouseError =>
  new ClickHouseError('NOT_IMPLEMENTED', `Serialization for function ${name} is not implemented`);

const flameGraph: AggregateDefinition = {
  name: 'flameGraph',
  resolve: (call): AggregateImplementation<FlameGraph> => {
    const { name, types } = call;
    requireNoParameters(call);
    if (types.length < 1 || types.length > 3) {
      throw wrongArgumentCount(`Aggregate function ${name} requires 1 to 3 arguments : trace, [size = 1], [ptr = 0]`);
    }
    if (types[0] !== 'Array(UInt64)' && types[0] !== 'Array(String)') {
      throw illegalArgument(`First argument (trace) for function ${name} must be Array(UInt64) or Array(String), but it has type ${types[0]}`);
    }
    if (types.length > 1 && types[1] !== 'Int64') {
      throw illegalArgument(`Second argument (size) for function ${name} must be Int64, but it has type ${types[1]}`);
    }
    if (types.length > 2 && types[2] !== 'UInt64') {
      throw illegalArgument(`Third argument (ptr) for function ${name} must be UInt64, but it has type ${types[2]}`);
    }
    const count = types.length;
    return {
      resultType: 'Array(String)' as DataType,
      create: () => ({ root: emptyNode(), addresses: new Map() }),
      add: (state, values) => {
        const trace = values[0] as readonly Frame[];
        const size = count > 1 ? values[1] as bigint : 1n;
        const address = count > 2 ? values[2] as bigint : 0n;
        if (address !== 0n) {
          if (size > 0n) allocate(state, address, size, trace);
          else if (size < 0n) release(state, address, -size);
        } else if (size > 0n) findNode(state.root, trace).size += size;
      },
      merge: (state, other) => {
        const nodes = new Map<TraceNode, TraceNode>();
        const copy = (from: TraceNode, to: TraceNode): void => {
          nodes.set(from, to);
          to.size += from.size;
          for (const { frame, node } of from.children.values()) copy(node, findNode(to, [frame]));
        };
        copy(other.root, state.root);
        for (const [address, { allocations, deallocations }] of other.addresses) {
          for (const { node, size } of allocations) {
            const unmatched = unmatchedAt(state, address);
            if (!takeLast(unmatched.deallocations, (item) => item === size)) unmatched.allocations.push({ node: nodes.get(node)!, size });
          }
          for (const size of deallocations) release(state, address, size);
        }
      },
      write: () => { throw noSerialization(name); },
      read: () => { throw noSerialization(name); },
      finalize: traceLines,
    };
  },
};

export const flameGraphAggregates: readonly AggregateDefinition[] = [flameGraph];
