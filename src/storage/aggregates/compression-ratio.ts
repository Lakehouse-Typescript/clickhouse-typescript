import { ClickHouseError } from '../../error-definitions.js';
import { compressedBlockSize, parseBlockCodec, type BlockCodec, type CodecTarget } from '../block-codecs.js';
import { decimalTypeInfo } from '../decimal.js';
import { fixedStringLength, isFixedStringDataType } from '../fixed-string.js';
import { isNullableDataType, type DataType } from '../types.js';
import { writeColumn } from './group-format.js';
import type { AggregateDefinition, AggregateImplementation } from './registry.js';
import { StateWriter } from './stream.js';
import { integerLayout, wrongArgumentCount } from './support.js';

const DEFAULT_CODEC = 'ZSTD(3)';
const DEFAULT_BLOCK_SIZE = 1_048_576;
/** ClickHouse writes a column in blocks of about this many rows. It matters for types with several streams, like arrays. */
const BLOCK_ROWS = 65_409;

interface Compression {
  uncompressed: number;
  compressed: number;
  codec: BlockCodec | undefined;
  rows: unknown[];
  /** Bytes that do not fill a block yet. */
  rest: Buffer;
}

/** The type codes that T64 writes into its first byte. */
const T64_TYPE_CODES: Readonly<Record<string, number>> = {
  UInt8: 1, UInt16: 2, UInt32: 3, UInt64: 4, Int8: 6, Int16: 7, Int32: 8, Int64: 9, Date: 13, DateTime: 14, DateTime64: 15,
  Enum8: 17, Enum16: 18, Decimal32: 19, Decimal64: 20, IPv4: 21, Date32: 22,
};

function codecTarget(type: DataType): CodecTarget {
  const base = type.replace(/\(.*$/s, '');
  const decimal = decimalTypeInfo(type);
  const layout = integerLayout(type);
  const known: Readonly<Record<string, readonly [size: number, signed: boolean]>> = {
    Date: [2, false], Date32: [4, true], DateTime: [4, false], DateTime64: [8, true], Enum8: [1, true], Enum16: [2, true], IPv4: [4, false],
  };
  if (isNullableDataType(type)) return { name: type, numeric: false };
  if (isFixedStringDataType(type)) return { name: type, size: fixedStringLength(type), numeric: false };
  if (type === 'UUID' || type === 'IPv6') return { name: type, size: 16, numeric: false };
  if (/^(?:BFloat16|Float32|Float64)$/.test(type)) {
    return { name: type, size: type === 'BFloat16' ? 2 : type === 'Float32' ? 4 : 8, numeric: true };
  }
  const [size, signed] = decimal !== undefined ? [decimal.width / 8, true]
    : layout !== undefined ? [layout.bits / 8, layout.signed] : known[base] ?? [];
  if (size === undefined || signed === undefined) return { name: type, numeric: false };
  const typeCode = T64_TYPE_CODES[decimal === undefined ? type === 'Bool' ? 'UInt8' : base : `Decimal${decimal.width}`];
  return { name: type, size, numeric: true, ...(typeCode === undefined || size > 8 ? {} : { t64: { signed, typeCode } }) };
}

const estimateCompressionRatio: AggregateDefinition = {
  name: 'estimateCompressionRatio',
  nulls: 'keep',
  resolve: (call): AggregateImplementation<Compression> => {
    const { name, parameters } = call;
    if (call.types.length !== 1) throw wrongArgumentCount(`Aggregate function ${name} requires exactly one argument`);
    if (parameters.length > 2) {
      throw new ClickHouseError('UNKNOWN_QUERY_PARAMETER', `Aggregate function ${name} accepts at most two parameters`);
    }
    let codecText: string | undefined;
    let blockSize: number | undefined;
    for (const parameter of parameters) {
      if (typeof parameter === 'string') {
        if (codecText !== undefined) {
          throw new ClickHouseError('BAD_QUERY_PARAMETER',
            `Multiple string type parameters specified for ${name}. Expected at most one string type (codec) parameter`);
        }
        codecText = parameter;
      } else if (typeof parameter === 'bigint' && parameter >= 0n) {
        if (blockSize !== undefined) {
          throw new ClickHouseError('BAD_QUERY_PARAMETER',
            `Multiple numeric type parameters specified for ${name}. Expected at most one numeric type (block_size_bytes) parameter`);
        }
        if (parameter === 0n) throw new ClickHouseError('BAD_QUERY_PARAMETER', 'block_size_bytes should be greater than 0');
        blockSize = Number(parameter);
      } else {
        throw new ClickHouseError('UNKNOWN_QUERY_PARAMETER',
          `Invalid parameter type for ${name}. Expected String (codec) and/or UInt64 (block_size_bytes)`);
      }
    }
    const [type] = call.types as [DataType];
    const limit = blockSize ?? DEFAULT_BLOCK_SIZE;
    const flushRows = (state: Compression): void => {
      if (state.rows.length === 0) return;
      const out = new StateWriter();
      writeColumn(out, type, state.rows, 'sizes');
      state.rows = [];
      let data = state.rest.length === 0 ? Buffer.from(out.finish()) : Buffer.concat([state.rest, out.finish()]);
      for (; data.length >= limit; data = data.subarray(limit)) {
        state.uncompressed += limit;
        state.compressed += compressedBlockSize(state.codec!, data.subarray(0, limit));
      }
      state.rest = data;
    };
    const sizes = (state: Compression): { readonly uncompressed: number; readonly compressed: number } => {
      flushRows(state);
      // Every result closes the open block. A window frame that grows shows this.
      if (state.rest.length > 0) {
        state.uncompressed += state.rest.length;
        state.compressed += compressedBlockSize(state.codec!, state.rest);
        state.rest = Buffer.alloc(0);
      }
      return state;
    };
    return {
      resultType: 'Float64',
      create: () => ({ uncompressed: 0, compressed: 0, codec: undefined, rows: [], rest: Buffer.alloc(0) }),
      add: (state, values) => {
        state.codec ??= parseBlockCodec(codecText ?? DEFAULT_CODEC, codecTarget(type));
        if (state.rows.push(values[0]) === BLOCK_ROWS) flushRows(state);
      },
      merge: (state, other) => {
        const added = sizes(other);
        state.uncompressed += added.uncompressed;
        state.compressed += added.compressed;
      },
      write: (state, out) => {
        const { uncompressed, compressed } = sizes(state);
        out.varuint(uncompressed);
        out.varuint(compressed);
      },
      read: (input) => ({
        uncompressed: Number(input.varuint()), compressed: Number(input.varuint()), codec: undefined, rows: [], rest: Buffer.alloc(0),
      }),
      finalize: (state) => {
        const { uncompressed, compressed } = sizes(state);
        return compressed === 0 ? 0 : uncompressed / compressed;
      },
    };
  },
};

export const compressionRatioAggregates: readonly AggregateDefinition[] = [estimateCompressionRatio];
