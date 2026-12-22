import { decodeByteString } from './byte-string.js';
import { formatClickHouseText } from './clickhouse-text.js';
import type { AggregateFunctionParameter } from './aggregate-parameters.js';
import type { DataType } from './types.js';

export interface GroupConcatState extends Record<string, unknown> {
  parts: Buffer[];
  size: number;
  offsets: number[];
  hasValue: boolean;
}

export function emptyGroupConcat(): GroupConcatState {
  return { parts: [], size: 0, offsets: [], hasValue: false };
}

export function groupConcatLimited(parameters: readonly AggregateFunctionParameter[] | undefined): boolean {
  return parameters?.length === 2;
}

function delimiter(parameters: readonly AggregateFunctionParameter[] | undefined): Buffer {
  const value = parameters?.[0];
  return Buffer.from(typeof value === 'string' || value instanceof Uint8Array ? value : '');
}

function append(state: GroupConcatState, bytes: Buffer): void {
  if (bytes.length !== 0) state.parts.push(bytes);
  state.size += bytes.length;
}

export function addGroupConcat(
  state: GroupConcatState, value: unknown, type: DataType,
  parameters: readonly AggregateFunctionParameter[] | undefined,
): void {
  const limited = groupConcatLimited(parameters);
  if (limited && BigInt(state.offsets.length / 2) >= (parameters![1] as bigint)) return;
  if (state.size !== 0) append(state, delimiter(parameters));
  if (limited) state.offsets.push(state.size);
  append(state, formatClickHouseText(value, type, false));
  if (limited) state.offsets.push(state.size);
  state.hasValue = true;
}

export function mergeGroupConcat(
  left: GroupConcatState, right: GroupConcatState,
  parameters: readonly AggregateFunctionParameter[] | undefined,
): GroupConcatState {
  const result = { ...left, parts: [...left.parts], offsets: [...left.offsets], hasValue: left.hasValue || right.hasValue };
  if (right.size === 0) return result;
  if (!groupConcatLimited(parameters)) {
    if (result.size !== 0) append(result, delimiter(parameters));
    for (const part of right.parts) append(result, part);
    return result;
  }
  const limit = parameters![1] as bigint;
  const bytes = Buffer.concat(right.parts, right.size);
  for (let index = 0; index < right.offsets.length; index += 2) {
    if (BigInt(result.offsets.length / 2) >= limit) break;
    if (result.size !== 0) append(result, delimiter(parameters));
    result.offsets.push(result.size);
    append(result, bytes.subarray(right.offsets[index]!, right.offsets[index + 1]!));
    result.offsets.push(result.size);
  }
  return result;
}

export function groupConcatValue(state: GroupConcatState): string | Buffer {
  return decodeByteString(Buffer.concat(state.parts, state.size));
}
