import { ClickHouseError } from '../../error-definitions.js';
import { decodeSqid, encodeSqid } from '../../storage/sqid.js';
import { checkArguments, isNativeUnsigned, type ArgumentRule } from './argument-checks.js';
import type { ScalarFunction } from './registry.js';
import { plainBigInt, textOf } from './support.js';

const SQID: ArgumentRule = { name: 'sqid', description: 'String', accepts: (type) => type === 'String' };

export const SQID_FUNCTIONS: readonly ScalarFunction[] = [
  {
    name: 'sqidEncode',
    arguments: [0, Infinity],
    result(args, context) {
      if (args.length === 0) {
        throw new ClickHouseError('NUMBER_OF_ARGUMENTS_DOESNT_MATCH', `Function ${context.name} requires at least one argument`);
      }
      args.forEach(({ type, declaredType }, index) => {
        if (isNativeUnsigned(type)) return;
        throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
          `Argument ${index} for function ${context.name} must have datatype UInt*, given type: ${declaredType}`);
      });
      return 'String';
    },
    prepare: () => (values) => encodeSqid(values.map(plainBigInt)),
  },
  {
    name: 'sqidDecode',
    arguments: 1,
    result(args, context) {
      checkArguments(args, [SQID], 1, context);
      return 'Array(UInt64)';
    },
    prepare: () => ([value]) => decodeSqid(textOf(value)),
  },
];
