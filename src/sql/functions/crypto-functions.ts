import { createCipheriv, createDecipheriv, createHmac, type CipherGCM, type DecipherGCM } from 'node:crypto';
import { ClickHouseError } from '../../error-definitions.js';
import { keccak, keccakRate } from '../../storage/keccak.js';
import { md4 } from '../../storage/md4.js';
import { formatAddressValue, parseIPv6OrIPv4Address } from '../../storage/address-types.js';
import type { DataType } from '../../storage/types.js';
import { checkArguments, type ArgumentRule } from './argument-checks.js';
import type { FunctionArgument, ScalarFunction } from './registry.js';
import { bytesOf, isStringLike, stringFromBytes, textOf } from './support.js';

const CIPHER = /^aes-(128|192|256)-(ecb|cbc|cfb|cfb1|cfb8|ofb|ctr|gcm)$/;
/** Ciphers that OpenSSL knows but ClickHouse's encryption functions reject. */
const REJECTED_CIPHER = /^aes-(?:(?:128|192|256)-(?:ccm|ocb|siv|gcm-siv)|(?:128|256)-xts)$/;
const FAILING_CIPHER = /^aes-(?:(?:128|192|256)-cbc-cts|(?:128|256)-cbc-hmac-sha(?:1|256))$/;
const TAG_BYTES = 16;
const BLOCK_BYTES = 16;
const NO_IV = Buffer.alloc(BLOCK_BYTES);

interface Cipher {
  readonly name: string;
  readonly keyBytes: number;
  readonly mode: string;
}

function parseCipher(name: string, mysql: boolean): Cipher {
  const match = CIPHER.exec(name);
  if (match === null && FAILING_CIPHER.test(name)) {
    throw new ClickHouseError('NOT_IMPLEMENTED', `Cipher mode ${name} is not supported`);
  }
  if (match === null && !REJECTED_CIPHER.test(name)) throw new ClickHouseError('BAD_ARGUMENTS', `Invalid mode: ${name}`);
  if (match === null || mysql && (match[2] === 'ctr' || match[2] === 'gcm')) {
    throw new ClickHouseError('BAD_ARGUMENTS', 'Unsupported cipher mode');
  }
  return { name, keyBytes: Number(match[1]) / 8, mode: match[2]! };
}

/** MySQL folds a longer key onto the needed length with XOR. */
function foldKey(key: Buffer, size: number): Buffer {
  if (key.length <= size) return key;
  const folded = Buffer.from(key.subarray(0, size));
  for (let index = size; index < key.length; index += 1) folded[index % size]! ^= key[index]!;
  return folded;
}

interface CipherCall {
  readonly input: Buffer;
  readonly key: Buffer;
  readonly iv: Buffer;
  readonly aad: Buffer | undefined;
}

const failure = (message: string): ClickHouseError => new ClickHouseError('OPENSSL_ERROR', message);

function readCall(cipher: Cipher, mysql: boolean, decrypting: boolean, values: readonly unknown[]): CipherCall | undefined {
  const input = bytesOf(values[1]);
  let key = bytesOf(values[2]);
  let iv = values.length > 3 ? bytesOf(values[3]) : NO_IV.subarray(0, 0);
  if (mysql) {
    key = foldKey(key, cipher.keyBytes);
    if (iv.length > BLOCK_BYTES) iv = iv.subarray(0, BLOCK_BYTES);
    if (cipher.mode === 'ecb') iv = iv.subarray(0, 0);
  }
  const gcm = cipher.mode === 'gcm';
  if (key.length !== cipher.keyBytes) {
    throw new ClickHouseError('BAD_ARGUMENTS', `Invalid key size: ${key.length} expected ${cipher.keyBytes}`);
  }
  if (gcm && iv.length === 0) throw new ClickHouseError('BAD_ARGUMENTS', 'Invalid IV size 0 != expected size 12');
  const padded = cipher.mode === 'ecb' || cipher.mode === 'cbc';
  if (input.length === 0 && (decrypting || !padded && !gcm)) return undefined;
  if (gcm) {
    if (decrypting && input.length < TAG_BYTES) {
      throw new ClickHouseError('BAD_ARGUMENTS',
        'Encrypted data is smaller than the size of additional data for AEAD mode, cannot decrypt');
    }
  } else if (iv.length !== 0 && iv.length !== BLOCK_BYTES) {
    throw new ClickHouseError('BAD_ARGUMENTS', `Invalid IV size: ${iv.length} expected ${BLOCK_BYTES}`);
  }
  return { input, key, iv: iv.length === 0 ? NO_IV : iv, aad: gcm && values.length > 4 ? bytesOf(values[4]) : undefined };
}

function encryptValue(cipher: Cipher, call: CipherCall): Buffer {
  const encoder = createCipheriv(cipher.name, call.key, cipher.mode === 'ecb' ? null : call.iv);
  if (cipher.mode !== 'gcm') return Buffer.concat([encoder.update(call.input), encoder.final()]);
  if (call.aad !== undefined) (encoder as CipherGCM).setAAD(call.aad);
  return Buffer.concat([encoder.update(call.input), encoder.final(), (encoder as CipherGCM).getAuthTag()]);
}

function decryptValue(cipher: Cipher, call: CipherCall): Buffer {
  const padded = cipher.mode === 'ecb' || cipher.mode === 'cbc';
  const gcm = cipher.mode === 'gcm';
  if (padded && call.input.length % BLOCK_BYTES !== 0) {
    throw failure(`Cannot decrypt: data size ${call.input.length} is not a multiple of the cipher block size ${BLOCK_BYTES}`);
  }
  const decoder = createDecipheriv(cipher.name, call.key, cipher.mode === 'ecb' ? null : call.iv);
  let input = call.input;
  if (gcm) {
    if (call.aad !== undefined) (decoder as DecipherGCM).setAAD(call.aad);
    (decoder as DecipherGCM).setAuthTag(input.subarray(input.length - TAG_BYTES));
    input = input.subarray(0, input.length - TAG_BYTES);
  }
  const text = decoder.update(input);
  try {
    return Buffer.concat([text, decoder.final()]);
  } catch {
    throw failure(gcm ? 'EVP_DecryptFinal_ex failed: ' : 'Cannot decrypt: invalid PKCS#7 padding');
  }
}

function cipherFunction(name: string, kind: 'encrypt' | 'decrypt' | 'try', mysql = false): ScalarFunction {
  const action = kind === 'encrypt' ? 'encryption' : 'decryption';
  const rules: ArgumentRule[] = [
    { name: 'mode', description: `${action} mode string`, accepts: isStringLike, constant: true },
    { name: 'input', description: kind === 'encrypt' ? 'plaintext' : 'ciphertext', accepts: isStringLike },
    { name: 'key', description: `${action} key binary string`, accepts: isStringLike },
    { name: 'IV', description: 'Initialization vector binary string', accepts: isStringLike },
  ];
  if (!mysql) {
    rules.push({ name: 'AAD', description: 'Additional authenticated data binary string for GCM mode', accepts: isStringLike });
  }
  return {
    name,
    arguments: [0, Infinity],
    result(args, context) {
      checkArguments(args, rules, 3, context);
      const cipher = parseCipher(textOf(args[0]!.value), mysql);
      if (args.length > 3 && cipher.mode === 'ecb' && !mysql) {
        throw new ClickHouseError('BAD_ARGUMENTS', `${cipher.name} does not support IV`);
      }
      if (args.length > 4 && cipher.mode !== 'gcm') {
        throw new ClickHouseError('BAD_ARGUMENTS', 'AAD can be only set for GCM-mode');
      }
      return kind === 'try' ? 'Nullable(String)' as DataType : 'String';
    },
    prepare(args) {
      const cipher = parseCipher(textOf(args[0]!.value), mysql);
      return (values) => {
        const call = readCall(cipher, mysql, kind !== 'encrypt', values);
        if (call === undefined) return '';
        if (kind === 'encrypt') return stringFromBytes(encryptValue(cipher, call));
        try {
          return stringFromBytes(decryptValue(cipher, call));
        } catch (error) {
          if (kind === 'try' && error instanceof ClickHouseError) return null;
          throw error;
        }
      };
    },
  };
}

const SUPPORTED_DIGESTS = 'blake2b512, blake2s256, md4, md5, md5-sha1, mdc2, ripemd (aliases: RIPEMD160, ripemd), ripemd160, ' +
  'rmd160 (aliases: RIPEMD160, rmd160), sha1, sha224, sha256, sha3-224, sha3-256, sha3-384, sha3-512, sha384, sha512, ' +
  'sha512-224, sha512-256, shake128, shake256, sm3, ssl3-md5 (aliases: MD5, ssl3-md5), ' +
  'ssl3-sha1 (aliases: SHA1, ssl3-sha1), whirlpool';

/** Digest names of OpenSSL, in lower case, with the name that Node accepts. */
const DIGESTS: Readonly<Record<string, string>> = {
  blake2b512: 'blake2b512', 'blake2b-512': 'blake2b512', blake2s256: 'blake2s256', 'blake2s-256': 'blake2s256',
  md5: 'md5', 'ssl3-md5': 'md5', 'md5-sha1': 'md5-sha1',
  ripemd: 'ripemd160', ripemd160: 'ripemd160', 'ripemd-160': 'ripemd160', rmd160: 'ripemd160',
  sha1: 'sha1', 'sha-1': 'sha1', 'ssl3-sha1': 'sha1',
  sha224: 'sha224', 'sha-224': 'sha224', 'sha2-224': 'sha224', sha256: 'sha256', 'sha-256': 'sha256', 'sha2-256': 'sha256',
  sha384: 'sha384', 'sha-384': 'sha384', 'sha2-384': 'sha384', sha512: 'sha512', 'sha-512': 'sha512', 'sha2-512': 'sha512',
  'sha512-224': 'sha512-224', 'sha-512/224': 'sha512-224', 'sha2-512/224': 'sha512-224',
  'sha512-256': 'sha512-256', 'sha-512/256': 'sha512-256', 'sha2-512/256': 'sha512-256',
  'sha3-224': 'sha3-224', 'sha3-256': 'sha3-256', 'sha3-384': 'sha3-384', 'sha3-512': 'sha3-512', sm3: 'sm3',
};

/** HMAC for digests that Node does not offer. */
function plainHmac(hash: (data: Buffer) => Buffer, block: number): (message: Buffer, key: Buffer) => Buffer {
  return (message, key) => {
    const padded = Buffer.alloc(block);
    padded.set(key.length > block ? hash(key) : key);
    const inner = hash(Buffer.concat([padded.map((byte) => byte ^ 0x36), message]));
    return hash(Buffer.concat([padded.map((byte) => byte ^ 0x5c), inner]));
  };
}

function hmacDigest(name: string): (message: Buffer, key: Buffer) => Buffer {
  const lower = name.toLowerCase().replace(/ +$/, '');
  const digest = Object.hasOwn(DIGESTS, lower) ? DIGESTS[lower] : undefined;
  if (digest !== undefined) return (message, key) => createHmac(digest, key).update(message).digest();
  if (lower === 'md4') return plainHmac(md4, 64);
  const size = /^keccak-(224|256|384|512)$/.exec(lower)?.[1];
  if (size !== undefined) {
    const bytes = Number(size) / 8;
    return plainHmac((data) => keccak(data, bytes), keccakRate(bytes));
  }
  if (/^shake-?(?:128|256)$/.test(lower)) return () => { throw failure('HMAC computation failed: '); };
  if (lower === 'mdc2' || lower === 'whirlpool') {
    throw new ClickHouseError('NOT_IMPLEMENTED', `HMAC with ${lower} is not supported`);
  }
  throw new ClickHouseError('BAD_ARGUMENTS',
    `Invalid hash algorithm: '${name}'. Supported algorithms are: ${SUPPORTED_DIGESTS}`);
}

const HMAC_RULES: readonly ArgumentRule[] = [
  { name: 'mode', description: "Hash algorithm name (e.g., 'sha256')", accepts: isStringLike, constant: true },
  { name: 'message', description: 'Message to be authenticated', accepts: isStringLike },
  { name: 'key', description: 'Secret key for HMAC', accepts: isStringLike },
];

const hmac: ScalarFunction = {
  name: 'HMAC',
  arguments: 3,
  result(args, context) {
    checkArguments(args, HMAC_RULES, 3, context);
    return 'String';
  },
  prepare(args) {
    const digest = hmacDigest(textOf(args[0]!.value));
    return (values) => stringFromBytes(digest(bytesOf(values[1]), bytesOf(values[2])));
  },
};

const MAPPED_PREFIX = 0xffffn;
const PREFIX_START = 1n;
const MAPPED_PREFIX_START = 1n << 96n | MAPPED_PREFIX;

function addressBytes(address: bigint): Buffer {
  const bytes = Buffer.allocUnsafe(16);
  bytes.writeBigUInt64BE(address >> 64n, 0);
  bytes.writeBigUInt64BE(BigInt.asUintN(64, address), 8);
  return bytes;
}

function addressFrom(bytes: Buffer): bigint {
  return bytes.readBigUInt64BE(0) << 64n | bytes.readBigUInt64BE(8);
}

function blockCipher(key: Buffer, decrypting = false): (data: Buffer) => Buffer {
  const cipher = decrypting ? createDecipheriv('aes-128-ecb', key, null) : createCipheriv('aes-128-ecb', key, null);
  cipher.setAutoPadding(false);
  return (data) => cipher.update(data);
}

/** ipcrypt-deterministic: one AES-128 block. */
function deterministicCipher(key: Buffer, decrypting: boolean): (address: bigint) => bigint {
  const cipher = blockCipher(key, decrypting);
  return (address) => addressFrom(cipher(addressBytes(address)));
}

/**
 * ipcrypt-pfx: each bit is masked with a pseudorandom function of the bits before it, so addresses with a common prefix
 * keep one after encryption.
 */
function prefixCipher(key: Buffer, decrypting: boolean): (address: bigint) => bigint {
  const first = blockCipher(key.subarray(0, 16));
  const second = blockCipher(key.subarray(16));
  const mask = (prefix: Buffer): Buffer => {
    const left = first(prefix);
    const right = second(prefix);
    for (let index = 15; index < left.length; index += 16) left[index]! ^= right[index]!;
    return left;
  };
  return (address) => {
    const mapped = address >> 32n === MAPPED_PREFIX;
    const count = mapped ? 32 : 128;
    let prefix = mapped ? MAPPED_PREFIX_START : PREFIX_START;
    let result = 0n;
    if (!decrypting) {
      // All plain prefixes are known in advance, so the block cipher runs once.
      const prefixes = Buffer.allocUnsafe(count * 16);
      for (let index = 0; index < count; index += 1) {
        prefixes.set(addressBytes(prefix), index * 16);
        prefix = BigInt.asUintN(128, prefix << 1n) | address >> BigInt(count - 1 - index) & 1n;
      }
      const masks = mask(prefixes);
      for (let index = 0; index < count; index += 1) {
        result = result << 1n | address >> BigInt(count - 1 - index) & 1n ^ BigInt(masks[index * 16 + 15]! & 1);
      }
    } else {
      for (let index = 0; index < count; index += 1) {
        const bit = address >> BigInt(count - 1 - index) & 1n ^ BigInt(mask(addressBytes(prefix))[15]! & 1);
        result = result << 1n | bit;
        prefix = BigInt.asUintN(128, prefix << 1n) | bit;
      }
    }
    return mapped ? MAPPED_PREFIX << 32n | result : result;
  };
}

function readAddressKey(argument: FunctionArgument, size: number, name: string): Buffer {
  const key = bytesOf(argument.value);
  if (key.length === size) return key;
  if (key.length !== size * 2) {
    throw new ClickHouseError('BAD_ARGUMENTS',
      `Invalid key length for function ${name}. Expected ${size} raw bytes or ${size * 2} hex characters, got ${key.length} bytes`);
  }
  const text = key.toString('latin1');
  if (!/^[0-9a-fA-F]*$/.test(text)) {
    throw new ClickHouseError('BAD_ARGUMENTS', `Invalid hex key for function ${name}. Expected ${size * 2} hex characters`);
  }
  return Buffer.from(text, 'hex');
}

function addressCipher(name: string, prefix: boolean, decrypting: boolean): ScalarFunction {
  return {
    name,
    arguments: [0, Infinity],
    result(args, context) {
      if (![true, 1, 1n].includes(context.setting('enable_ipcrypt') as boolean)) {
        throw new ClickHouseError('SUPPORT_IS_DISABLED', `IP address encryption function '${name}' is experimental. ` +
          'Set `enable_ipcrypt` setting to enable it');
      }
      if (args.length !== 2) {
        throw new ClickHouseError('NUMBER_OF_ARGUMENTS_DOESNT_MATCH',
          `Number of arguments for function ${name} doesn't match: passed ${args.length}, should be 2`);
      }
      const { type, declaredType } = args[0]!;
      if (type !== 'IPv4' && type !== 'IPv6' && type !== 'String') {
        throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT',
          `Argument 1 of function ${name} must be IPv4, IPv6, or String, got ${declaredType}`);
      }
      if (!isStringLike(args[1]!.type)) {
        throw new ClickHouseError('ILLEGAL_TYPE_OF_ARGUMENT', `Argument 2 of function ${name} must be String or FixedString ` +
          `(encryption key), got ${args[1]!.declaredType}`);
      }
      if (!args[1]!.constant) {
        throw new ClickHouseError('ILLEGAL_COLUMN', `Argument at index 1 for function ${name} must be constant`);
      }
      return type === 'IPv4' && !prefix ? 'IPv6' : type;
    },
    prepare(args) {
      const key = readAddressKey(args[1]!, prefix ? 32 : 16, name);
      if (prefix && key.subarray(0, 16).equals(key.subarray(16))) {
        throw new ClickHouseError('BAD_ARGUMENTS',
          `Invalid prefix-preserving key for function ${name}: the two 16-byte key halves must not be identical`);
      }
      const convert = prefix ? prefixCipher(key, decrypting) : deterministicCipher(key, decrypting);
      if (args[0]!.type !== 'String') return ([address]) => convert(address as bigint);
      return ([value]) => {
        const text = textOf(value);
        const address = parseIPv6OrIPv4Address(text);
        if (address === undefined) throw new ClickHouseError('BAD_ARGUMENTS', `Cannot parse IP address from string '${text}'`);
        const result = convert(address);
        return formatAddressValue(result >> 32n === MAPPED_PREFIX ? 'IPv4' : 'IPv6', result);
      };
    },
  };
}

export const CRYPTO_FUNCTIONS: readonly ScalarFunction[] = [
  hmac,
  cipherFunction('encrypt', 'encrypt'),
  cipherFunction('decrypt', 'decrypt'),
  cipherFunction('tryDecrypt', 'try'),
  cipherFunction('aes_encrypt_mysql', 'encrypt', true),
  cipherFunction('aes_decrypt_mysql', 'decrypt', true),
  addressCipher('ipcryptEncrypt', false, false),
  addressCipher('ipcryptDecrypt', false, true),
  addressCipher('ipcryptPrefixEncrypt', true, false),
  addressCipher('ipcryptPrefixDecrypt', true, true),
];
