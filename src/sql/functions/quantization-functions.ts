import { ClickHouseError } from '../../error-definitions.js';
import { bfloat16Bits, bfloat16Value } from '../../storage/bfloat16.js';
import { hadamardTransform } from '../../storage/hadamard.js';
import { arrayElementDataType, isArrayDataType, type DataType } from '../../storage/types.js';
import type { FunctionArgument, FunctionContext, ScalarFunction } from './registry.js';
import { integerType, isFloat, plainBigInt, plainNumber } from './support.js';

// The quantizer maps the 65,536 BFloat16 values to 256 codes that are spaced for normally distributed data. It is symmetric:
// a negative number has the code -1 - c, where c is the code of its magnitude. The two tables hold BFloat16 bit patterns,
// which grow with the number they stand for. They were measured with the functions of ClickHouse itself.

/** The smallest magnitude for each of the codes 1 to 127. */
const THRESHOLDS: readonly number[] = [
  15394, 15522, 15602, 15650, 15690, 15730, 15758, 15778, 15798, 15818, 15839, 15859, 15876, 15886, 15896, 15906, 15917,
  15927, 15937, 15947, 15958, 15968, 15978, 15989, 15999, 16005, 16010, 16015, 16021, 16026, 16031, 16037, 16042, 16047,
  16053, 16058, 16063, 16069, 16074, 16080, 16085, 16091, 16096, 16102, 16107, 16113, 16119, 16124, 16129, 16132, 16135,
  16138, 16141, 16144, 16147, 16150, 16153, 16156, 16159, 16162, 16165, 16168, 16171, 16175, 16178, 16181, 16184, 16188,
  16191, 16194, 16198, 16201, 16205, 16208, 16212, 16215, 16219, 16223, 16226, 16230, 16234, 16238, 16242, 16246, 16250,
  16254, 16258, 16260, 16262, 16264, 16267, 16269, 16272, 16274, 16277, 16279, 16282, 16285, 16288, 16291, 16295, 16298,
  16302, 16306, 16310, 16314, 16319, 16323, 16329, 16334, 16340, 16347, 16353, 16361, 16369, 16378, 16386, 16391, 16397,
  16403, 16410, 16418, 16428, 16438, 16451, 16468, 16494,
];

/** The value that each of the codes 0 to 127 stands for. */
const LEVELS: readonly number[] = [
  15265, 15473, 15561, 15629, 15669, 15709, 15747, 15767, 15787, 15807, 15827, 15848, 15868, 15880, 15890, 15900, 15911,
  15921, 15931, 15941, 15952, 15962, 15972, 15982, 15993, 16001, 16007, 16012, 16017, 16022, 16028, 16033, 16038, 16044,
  16049, 16054, 16060, 16065, 16070, 16076, 16081, 16087, 16092, 16098, 16104, 16109, 16115, 16120, 16126, 16130, 16133,
  16135, 16138, 16141, 16144, 16147, 16150, 16153, 16156, 16159, 16163, 16166, 16169, 16172, 16175, 16178, 16182, 16185,
  16188, 16192, 16195, 16198, 16202, 16205, 16209, 16212, 16216, 16220, 16224, 16227, 16231, 16235, 16239, 16243, 16247,
  16251, 16256, 16258, 16260, 16262, 16264, 16267, 16269, 16272, 16274, 16277, 16280, 16283, 16286, 16289, 16292, 16295,
  16299, 16303, 16307, 16311, 16315, 16320, 16325, 16330, 16336, 16342, 16349, 16356, 16364, 16372, 16381, 16387, 16393,
  16399, 16406, 16413, 16422, 16431, 16443, 16458, 16477, 16508,
];

const SIGN = 0x8000;
const INFINITY_BITS = 0x7f80;

let codes: Int8Array | undefined;

/** The code for each magnitude. */
function codeTable(): Int8Array {
  if (codes !== undefined) return codes;
  codes = new Int8Array(SIGN);
  let code = 0;
  for (let bits = 0; bits <= INFINITY_BITS; bits += 1) {
    if (bits === THRESHOLDS[code]) code += 1;
    codes[bits] = code;
  }
  return codes;
}

function quantizer(): (value: unknown) => number {
  const table = codeTable();
  return (value) => {
    const bits = bfloat16Bits(value as number);
    const magnitude = bits & ~SIGN;
    if (magnitude > INFINITY_BITS) return 0;
    const code = table[magnitude]!;
    return bits === magnitude ? code : -1 - code;
  };
}

function dequantizer(): (value: unknown) => number {
  const levels = LEVELS.map(bfloat16Value);
  return (value) => {
    const code = plainNumber(value);
    return code < 0 ? -levels[-1 - code]! : levels[code]!;
  };
}

function elementwise(name: string, from: DataType, to: DataType, create: () => (value: unknown) => number): ScalarFunction {
  return {
    name,
    arguments: 1,
    result(args, context) {
      const { type, declaredType } = args[0]!;
      if (type === from) return to;
      if (type === `Array(${from})`) return `Array(${to})` as DataType;
      throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', `Argument of function ${context.name} must be ${from}, Array(${from}) ` +
        `or QBit(${from}, ...), got ${declaredType}`);
    },
    prepare(args) {
      const convert = create();
      return args[0]!.type === from ? ([value]) => convert(value) : ([value]) => (value as unknown[]).map(convert);
    },
  };
}

function requireNativeInteger(args: readonly FunctionArgument[], index: number, label: string, context: FunctionContext): void {
  const argument = args[index];
  if (argument === undefined) return;
  if ((integerType(argument.type)?.bits ?? 256) > 64) {
    throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
      `The '${label}' argument of function ${context.name} must be an integer, got ${argument.declaredType}`);
  }
}

const randomHadamardTransform: ScalarFunction = {
  name: 'randomHadamardTransform',
  arguments: [0, Infinity],
  result(args, context) {
    if (args.length < 1 || args.length > 3) {
      throw new ClickHouseError('NUMBER_OF_ARGUMENTS_DOESNT_MATCH',
        `Function ${context.name} requires 1 to 3 arguments: vector [, seed] [, output_dims]`);
    }
    const { type, declaredType } = args[0]!;
    if (!isArrayDataType(type)) {
      throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
        `First argument of function ${context.name} must be an Array of floats, got ${declaredType}`);
    }
    if (!isFloat(arrayElementDataType(type))) {
      throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
        `First argument of function ${context.name} must be Array(BFloat16|Float32|Float64), got ${declaredType}`);
    }
    requireNativeInteger(args, 1, 'seed', context);
    requireNativeInteger(args, 2, 'output_dims', context);
    return type;
  },
  prepare(args, context) {
    args.forEach((argument, index) => {
      if (index === 0 || argument.constant) return;
      throw new ClickHouseError('ILLEGAL_COLUMN', `Argument at index ${index} for function ${context.name} must be constant`);
    });
    const seed = args[1] === undefined ? 0n : BigInt.asUintN(64, plainBigInt(args[1].value));
    const dimensions = args[2] === undefined ? undefined : plainNumber(args[2].value);
    if (dimensions !== undefined && dimensions <= 0) {
      throw new ClickHouseError('ARGUMENT_OUT_OF_BOUND', `The 'output_dims' argument of function ${context.name} must be positive`);
    }
    const element = arrayElementDataType(args[0]!.type as `Array(${string})`);
    const transform = hadamardTransform(context.name, seed, dimensions, element);
    return ([vector]) => transform(vector as number[]);
  },
};

export const QUANTIZATION_FUNCTIONS: readonly ScalarFunction[] = [
  elementwise('quantizeBFloat16ToInt8', 'BFloat16', 'Int8', quantizer),
  elementwise('dequantizeInt8ToBFloat16', 'Int8', 'BFloat16', dequantizer),
  randomHadamardTransform,
];
