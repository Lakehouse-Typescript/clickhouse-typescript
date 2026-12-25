import { ClickHouseError } from '../../error-definitions.js';
import { decimalTypeInfo } from '../../storage/decimal.js';
import {
  arrayElementDataType, isArrayDataType, isDynamicValue, isNullableDataType, isVariantDataType, type DataType,
} from '../../storage/types.js';
import { ANY_COUNT, checkArguments, NATIVE_INTEGER_RULE, STRING_RULE, wrongArgument,
  type ArgumentRule } from './argument-errors.js';
import { charsetConverter } from './charsets.js';
import { htmlText } from './html-text.js';
import { prettyPrintJson } from './pretty-json.js';
import { illegalType, withoutNullable, type ScalarFunction } from './registry.js';
import {
  bytesOf, integerType, isFloat, isStringLike, plainBigInt, plainNumber, stringFromBytes, textOf,
} from './support.js';

/** A function of one String argument that only accepts the type String. */
function ofString(name: string, result: DataType, evaluate: (value: unknown) => unknown): ScalarFunction {
  return {
    name, arguments: 1,
    result: ([argument], context) => {
      if (argument!.type !== 'String') throw illegalType(context, argument!.declaredType);
      return result;
    },
    prepare: () => ([value]) => evaluate(value),
  };
}

function rule(name: string, base: Omit<ArgumentRule, 'name' | 'constant'>, constant = false): ArgumentRule {
  return { ...base, name, ...(constant ? { constant: true } : {}) };
}

function isLetter(byte: number): boolean {
  return byte >= 65 && byte <= 90 || byte >= 97 && byte <= 122;
}

function isSpace(byte: number): boolean {
  return byte === 32 || byte >= 9 && byte <= 13;
}

/** alphaTokens and splitByWhitespace: the runs of bytes of one kind. */
function tokensFunction(name: string, belongs: (byte: number) => boolean): ScalarFunction {
  const limitRule = { expected: 'Number', accepts: NATIVE_INTEGER_RULE.accepts };
  return {
    name, arguments: ANY_COUNT,
    result: (args, context) => {
      checkArguments(args, context, [rule('s', STRING_RULE)], [rule('max_substrings', limitRule, true)]);
      return 'Array(String)';
    },
    prepare: (args, context) => {
      const maximum = args[1] === undefined ? 0 : plainNumber(args[1].value);
      const limit = maximum > 0 ? maximum : Infinity;
      const keepRest = context.setting('splitby_max_substrings_includes_remaining_string') === true;
      return ([value]) => {
        const bytes = bytesOf(value);
        const result: unknown[] = [];
        for (let position = 0; result.length < limit;) {
          while (position < bytes.length && !belongs(bytes[position]!)) position += 1;
          if (position === bytes.length) break;
          const start = position;
          if (keepRest && result.length === limit - 1) position = bytes.length;
          while (position < bytes.length && belongs(bytes[position]!)) position += 1;
          result.push(stringFromBytes(bytes.subarray(start, position)));
        }
        return result;
      };
    },
  };
}

const appendTrailingCharIfAbsent: ScalarFunction = {
  name: 'appendTrailingCharIfAbsent', arguments: 2, constants: [1],
  result: (args, context) => {
    checkArguments(args, context, [rule('s', STRING_RULE), rule('c', STRING_RULE)]);
    return 'String';
  },
  prepare: (args, context) => {
    const suffix = bytesOf(args[1]!.value);
    if (suffix.length !== 1) {
      throw new ClickHouseError('BAD_ARGUMENTS', `Second argument of function ${context.name} must be a one-character string`);
    }
    return ([value]) => {
      const bytes = bytesOf(value);
      return bytes.length === 0 || bytes.at(-1) === suffix[0] ? value : stringFromBytes(Buffer.concat([bytes, suffix]));
    };
  },
};

/** Puts the length in front of a number, in a form that sorts by length. */
function sortableNumber(digits: string): string {
  const number = digits.replace(/^0+(?=\d)/, '');
  const { length } = number;
  const prefix = length <= 8 ? length - 1 : length <= 20 ? 80 + length - 9 : length < 100 ? 920 + length - 21 :
    `999${String(length).length}${length}`;
  return `${prefix}${number}`;
}

function naturalSortKey(value: unknown): unknown {
  if (typeof value === 'string') return value.replace(/[0-9]+/g, sortableNumber);
  return stringFromBytes(Buffer.from(bytesOf(value).toString('latin1').replace(/[0-9]+/g, sortableNumber), 'latin1'));
}

const reverseBySeparator: ScalarFunction = {
  name: 'reverseBySeparator', arguments: ANY_COUNT, constants: [1],
  result: (args, context) => {
    if (args.length < 1 || args.length > 2) {
      throw new ClickHouseError('BAD_ARGUMENTS',
        `Number of arguments for function ${context.name} doesn't match: passed ${args.length}, should be 1 or 2`);
    }
    args.forEach((argument, index) => {
      if (argument.type !== 'String') {
        throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
          `${index === 0 ? 'First'
            : 'Second'} argument for function ${context.name} must be String, got ${argument.declaredType}`);
      }
    });
    return 'String';
  },
  prepare: (args) => {
    const separator = args[1] === undefined ? '.' : bytesOf(args[1].value).toString('latin1');
    return ([value]) => stringFromBytes(
      Buffer.from(bytesOf(value).toString('latin1').split(separator).reverse().join(separator), 'latin1'));
  },
};

const digits: ScalarFunction = {
  // A NULL argument gives Nullable(UInt64) here, not Nullable(Nothing) as elsewhere.
  name: 'digits', arguments: ANY_COUNT, nulls: 'custom',
  result: (declared, context) => {
    const args = declared.map((argument) => ({
      ...argument, type: argument.type === 'Nullable(Nothing)' ? 'UInt8' : withoutNullable(argument.type),
    }));
    checkArguments(args, context, [rule('number', NATIVE_INTEGER_RULE), rule('offset', NATIVE_INTEGER_RULE)],
      [rule('length', NATIVE_INTEGER_RULE)]);
    return declared.some((argument) => isNullableDataType(argument.type)) ? 'Nullable(UInt64)' : 'UInt64';
  },
  prepare: () => ([value, offset, length]) => {
    if (value === null || offset === null || length === null) return null;
    const number = plainBigInt(value);
    const text = String(number < 0n ? -number : number);
    const from = plainNumber(offset);
    if (from === 0) throw new ClickHouseError('ZERO_ARRAY_OR_TUPLE_INDEX', 'Indices in number are 1-based');
    // The position can be in front of the first digit. The length still counts from there.
    const start = from > 0 ? from - 1 : text.length + from;
    const count = length === undefined ? Infinity : plainNumber(length);
    const end = count < 0 ? text.length + count : start + count;
    return BigInt(text.slice(Math.max(start, 0), Math.max(end, 0)) || 0);
  },
};

function byteCounts(value: unknown): Uint32Array {
  const counts = new Uint32Array(256);
  for (const byte of bytesOf(value)) counts[byte]! += 1;
  return counts;
}

function byteEntropy(value: unknown): number {
  const total = bytesOf(value).length;
  let entropy = 0;
  for (const count of byteCounts(value)) {
    if (count > 0) entropy -= count / total * Math.log2(count / total);
  }
  return entropy;
}

function lowerAscii(text: string): string {
  return text.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

const highlight: ScalarFunction = {
  name: 'highlight', arguments: ANY_COUNT, constants: [1, 2, 3],
  result: (args, context) => {
    if (args.length !== 2 && args.length !== 4) {
      throw new ClickHouseError('NUMBER_OF_ARGUMENTS_DOESNT_MATCH',
        `Function ${context.name} requires 2 or 4 arguments, got ${args.length}`);
    }
    const illegal = (index: number, position: string, expected: string): ClickHouseError => new ClickHouseError(
      'ILLEGAL_TYPE_OF_ARGUMENT',
      `Illegal type ${args[index]!.declaredType} of ${position} of function ${context.name}, expected ${expected}`);
    if (!isStringLike(args[0]!.type)) throw illegal(0, 'first argument', 'String or FixedString');
    if (args[1]!.type !== 'Array(String)' && args[1]!.type !== 'Array(LowCardinality(String))') {
      throw illegal(1, 'second argument', 'const Array(String)');
    }
    for (const index of [2, 3]) {
      if (args[index] !== undefined && args[index].type !== 'String') {
        throw illegal(index, `argument ${index + 1}`, 'const String');
      }
    }
    return 'String';
  },
  prepare: (args) => {
    const needles = (args[1]!.value as readonly unknown[]).map((needle) => lowerAscii(bytesOf(needle).toString('latin1')))
      .filter((needle) => needle !== '');
    const fixed = args[0]!.type !== 'String';
    const open = args[2] === undefined ? '<em>' : bytesOf(args[2].value).toString('latin1');
    const close = args[3] === undefined ? '</em>' : bytesOf(args[3].value).toString('latin1');
    return ([value]) => {
      const text = fixed ? bytesOf(value).toString('latin1').replace(/\0+$/, '') : bytesOf(value).toString('latin1');
      const folded = lowerAscii(text);
      const ranges: [start: number, end: number][] = [];
      for (const needle of needles) {
        for (let start = folded.indexOf(needle); start >= 0; start = folded.indexOf(needle, start + 1)) {
          ranges.push([start, start + needle.length]);
        }
      }
      ranges.sort(([left], [right]) => left - right);
      let output = '';
      let done = 0;
      for (let index = 0; index < ranges.length;) {
        const [start] = ranges[index]!;
        let end = start;
        for (; index < ranges.length && ranges[index]![0] <= end; index += 1) end = Math.max(end, ranges[index]![1]);
        output += `${text.slice(done, start)}${open}${text.slice(start, end)}${close}`;
        done = end;
      }
      return stringFromBytes(Buffer.from(output + text.slice(done), 'latin1'));
    };
  },
};

const prettyPrintJSON: ScalarFunction = {
  name: 'prettyPrintJSON', arguments: ANY_COUNT,
  result: (args, context) => {
    const unsigned = { expected: 'UInt*', accepts: (type: DataType) => {
      const layout = integerType(type);
      return layout !== undefined && !layout.signed && layout.bits <= 64;
    } };
    checkArguments(args, context, [rule('json', STRING_RULE)], [rule('indent', unsigned, true)]);
    const indent = args[1] === undefined ? 4 : plainNumber(args[1].value);
    if (indent > 32) {
      throw new ClickHouseError('BAD_ARGUMENTS',
        `Indent parameter of function ${context.name} must be between 0 and 32, got ${String(args[1]!.value)}`);
    }
    return 'String';
  },
  prepare: (args, context) => {
    const indent = args[1] === undefined ? 4 : plainNumber(args[1].value);
    return ([value]) => prettyPrintJson(value, indent, context.name);
  },
};

const convertCharset: ScalarFunction = {
  name: 'convertCharset', arguments: 3, constants: [1, 2],
  result: (args, context) => {
    for (const argument of args) {
      if (argument.type !== 'String') {
        throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
          `Illegal type ${argument.declaredType} of argument of function ${context.name}, must be String`);
      }
    }
    return 'String';
  },
  prepare: (args) => {
    const convert = charsetConverter(textOf(args[1]!.value), textOf(args[2]!.value));
    return ([value]) => stringFromBytes(convert(bytesOf(value)));
  },
};

/** Rounds `numerator / 10^from` half away from zero and writes it with exactly `scale` fractional digits. */
function fixedPoint(numerator: bigint, from: number, scale: number): string {
  const magnitude = numerator < 0n ? -numerator : numerator;
  const divisor = 10n ** BigInt(Math.max(from - scale, 0));
  const scaled = from > scale ? (magnitude + divisor / 2n) / divisor : magnitude * 10n ** BigInt(scale - from);
  const text = scaled.toString().padStart(scale + 1, '0');
  return `${text.slice(0, text.length - scale)}${scale === 0 ? '' : `.${text.slice(text.length - scale)}`}`;
}

/** The exact value of a double as an integer divided by a power of ten. */
function exactDecimal(value: number): { readonly numerator: bigint; readonly scale: number } {
  let mantissa = value;
  let shift = 0;
  while (!Number.isInteger(mantissa)) {
    mantissa *= 2;
    shift += 1;
  }
  return { numerator: BigInt(mantissa) * 5n ** BigInt(shift), scale: shift };
}

const MAXIMUM_FLOAT_SCALE = 60;
const MAXIMUM_DECIMAL_SCALE = 77;

const toDecimalString: ScalarFunction = {
  name: 'toDecimalString', arguments: 2,
  result: (args, context) => {
    checkArguments(args, context, [
      rule('Value', { expected: 'Number', accepts: (type) => integerType(type) !== undefined || isFloat(type) ||
        decimalTypeInfo(type) !== undefined }),
      rule('precision', { expected: 'Integer', accepts: (type) => integerType(type) !== undefined }, true),
    ]);
    return 'String';
  },
  prepare: (args, context) => {
    const { type } = args[0]!;
    if (integerType(args[1]!.type)!.bits !== 8 || integerType(args[1]!.type)!.signed) {
      throw new ClickHouseError('ILLEGAL_COLUMN', `Illegal column ${args[1]!.type} of second argument of function formatDecimal`);
    }
    if (type === 'BFloat16') {
      throw new ClickHouseError('ILLEGAL_COLUMN', `Illegal column ${type} of argument of function ${context.name}`);
    }
    const scale = plainNumber(args[1]!.value);
    const tooPrecise = (message: string): ClickHouseError => new ClickHouseError('CANNOT_PRINT_FLOAT_OR_DOUBLE_NUMBER', message);
    if (isFloat(type)) {
      if (scale > MAXIMUM_FLOAT_SCALE) {
        throw tooPrecise(`Too high precision requested for Float, must not be more than ${MAXIMUM_FLOAT_SCALE}, got ${scale}`);
      }
      return ([value]) => {
        const number = plainNumber(value);
        if (Number.isNaN(number)) return 'nan';
        const sign = number < 0 || Object.is(number, -0) ? '-' : '';
        const magnitude = Math.abs(number);
        if (magnitude === Infinity) return `${sign}inf`;
        if (magnitude >= 1e60) {
          throw tooPrecise(`Error processing number: ${String(number)}`);
        }
        const exact = exactDecimal(magnitude);
        return `${sign}${fixedPoint(exact.numerator, exact.scale, scale)}`;
      };
    }
    const decimal = decimalTypeInfo(type);
    if (scale > MAXIMUM_DECIMAL_SCALE) {
      throw tooPrecise(decimal === undefined ?
        `Too many fractional digits requested, shall not be more than ${MAXIMUM_DECIMAL_SCALE}` :
        `Too many fractional digits requested for Decimal, must not be more than ${MAXIMUM_DECIMAL_SCALE}`);
    }
    return ([value]) => {
      const number = plainBigInt(value);
      // The server also writes the point after a Decimal without fractional digits.
      const text = `${fixedPoint(number, decimal?.scale ?? 0, scale)}${decimal !== undefined && scale === 0 ? '.' : ''}`;
      return number < 0n ? `-${text}` : text;
    };
  },
};

const nested: ScalarFunction = {
  name: 'nested', arguments: ANY_COUNT,
  result: (args, context) => {
    if (args.length === 0) {
      throw new ClickHouseError('NUMBER_OF_ARGUMENTS_DOESNT_MATCH',
        'An incorrect number of arguments was specified for function ' +
        `'${context.name}'. Expected at least 1 argument, got 0 arguments`);
    }
    if (!isArrayDataType(args[0]!.type)) throw wrongArgument(args, 0, 'column_names', 'const Array(String)', context);
    if (!args[0]!.constant) throw wrongArgument(args, 0, 'column_names', 'const Array(String)', context, 'ILLEGAL_COLUMN');
    const elements = args.slice(1).map((argument, index) => {
      if (!isArrayDataType(argument.type)) throw wrongArgument(args, index + 1, 'value', 'Any', context);
      return arrayElementDataType(argument.type);
    });
    if (args[0]!.type !== 'Array(String)') {
      throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
        `First argument for function ${context.name} must be constant array of strings, got ${args[0]!.declaredType}`);
    }
    const names = (args[0]!.value as readonly unknown[]).map(textOf);
    if (names.length !== elements.length) {
      throw new ClickHouseError('BAD_ARGUMENTS', `Size of nested names array for function ${context.name} does not match ` +
        `arrays arguments size. Actual ${names.length}. Expected ${elements.length}`);
    }
    names.forEach((name, index) => {
      if (name === '') throw new ClickHouseError('BAD_ARGUMENTS', 'Names of tuple elements cannot be empty');
      if (names.indexOf(name) !== index) {
        throw new ClickHouseError('DUPLICATE_COLUMN', `Names of tuple elements must be unique. Duplicate name: ${name}`);
      }
    });
    const fields =
      names.map((name, index) => `${/^[A-Za-z_]\w*$/.test(name) ? name
        : `\`${name.replace(/[\\`]/g, '\\$&')}\``} ${elements[index]!}`);
    return `Array(Tuple(${fields.join(', ')}))` as DataType;
  },
  prepare: (_, context) => ([, ...columns]) => {
    const arrays = columns as (readonly unknown[])[];
    arrays.forEach((values, index) => {
      if (values.length !== arrays[0]!.length) {
        throw new ClickHouseError('SIZES_OF_ARRAYS_DONT_MATCH',
          `The argument 2 and argument ${index + 2} of function ${context.name} have different array offsets`);
      }
    });
    return arrays[0]!.map((_value, row) => arrays.map((values) => values[row]));
  },
};

const validateNestedArraySizes: ScalarFunction = {
  name: 'validateNestedArraySizes', arguments: ANY_COUNT,
  result: (args, context) => {
    if (args.length < 3) {
      throw new ClickHouseError('NUMBER_OF_ARGUMENTS_DOESNT_MATCH',
        `Function ${context.name} needs more than two arguments; passed ${args.length}`);
    }
    if (args[0]!.type !== 'UInt8' && args[0]!.type !== 'Bool') {
      throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
        `Illegal type ${args[0]!.declaredType} of first argument of function ${context.name} Must be UInt`);
    }
    args.slice(1).forEach((argument, index) => {
      if (!isArrayDataType(argument.type)) {
        throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
          `Illegal type ${argument.declaredType} of ${index + 1} argument of function ${context.name} Must be Array`);
      }
    });
    return 'UInt8';
  },
  prepare: (args, context) => {
    let row = -1;
    return ([condition, ...columns]) => {
      row += 1;
      if (condition === 0 || condition === false) return 1;
      const arrays = columns as (readonly unknown[])[];
      const wrong = arrays.findIndex((values) => values.length !== arrays[0]!.length);
      if (wrong < 0) return 1;
      const shown = (index: number): string => String(context.text(arrays[index], args[index + 1]!.type));
      throw new ClickHouseError('SIZES_OF_ARRAYS_DONT_MATCH', `Elements '${shown(0)}' and '${shown(wrong)}' of Nested data ` +
        `structure (Array columns) have different array sizes (${arrays[0]!.length} and ${arrays[wrong]!.length} respectively) on row ${row}`);
    };
  },
};

const arrayStringConcat: ScalarFunction = {
  name: 'arrayStringConcat', arguments: [0, Infinity],
  result: (args, context) => {
    checkArguments(args, context, [{ name: 'arr', expected: 'Array', accepts: isArrayDataType }], [rule('separator', STRING_RULE, true)]);
    return 'String';
  },
  prepare: (args, context) => {
    const { type } = args[0]!;
    const element = isArrayDataType(type) ? arrayElementDataType(type) : type;
    const separator = bytesOf(args[1]?.value ?? '');
    const isText = withoutNullable(element) === 'String';
    const holdsAnything = element === 'Dynamic' || isVariantDataType(element);
    return ([values]) => {
      const parts: Uint8Array[] = [];
      for (const value of values as readonly unknown[]) {
        // A NULL is left out, but within a Variant or Dynamic it is an empty text.
        if (value === null && !holdsAnything) continue;
        if (parts.length > 0) parts.push(separator);
        parts.push(value === null || isDynamicValue(value) && value.value === null ? new Uint8Array()
          : bytesOf(isText ? value : context.text(value, element)));
      }
      return stringFromBytes(Buffer.concat(parts));
    };
  },
};

export const STRING_FUNCTIONS: readonly ScalarFunction[] = [
  arrayStringConcat,
  tokensFunction('alphaTokens', isLetter),
  tokensFunction('splitByWhitespace', (byte) => !isSpace(byte)),
  appendTrailingCharIfAbsent,
  ofString('naturalSortKey', 'String', naturalSortKey),
  reverseBySeparator,
  digits,
  ofString('stringBytesUniq', 'UInt16', (value) => byteCounts(value).filter((count) => count > 0).length),
  ofString('stringBytesEntropy', 'Float64', byteEntropy),
  ofString('extractTextFromHTML', 'String', htmlText),
  highlight,
  prettyPrintJSON,
  convertCharset,
  toDecimalString,
  nested,
  validateNestedArraySizes,
];
