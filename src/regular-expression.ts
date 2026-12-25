import { createRequire } from 'node:module';

/** A pattern inside the WebAssembly module of re2-wasm. Its memory is only returned by `delete`. */
interface NativePattern {
  ok(): boolean;
  error(): string;
  match(input: string | Uint8Array, start: number, withGroups: boolean): {
    readonly index: number; readonly match: string; readonly groups: readonly (string | undefined)[];
  };
  delete(): void;
}

interface NativeModule {
  readonly WrappedRE2: new (pattern: string, ignoreCase: boolean, multiline: boolean, dotAll: boolean) => NativePattern;
}

export interface RegularExpressionOptions {
  readonly ignoreCase?: boolean;
  readonly multiline?: boolean;
  /** Lets the dot match a line break. */
  readonly dotAll?: boolean;
}

export interface RegularExpressionMatch {
  /** The position of the match in code points. */
  readonly index: number;
  /** The text of the match, followed by the text of every group. */
  readonly groups: readonly (string | undefined)[];
}

/**
 * The module has 16 MB of memory that cannot grow, and it stops working for good when that is used up. So only the patterns
 * that were compiled last stay in it, and it is loaded again after a failure.
 */
const MAXIMUM_COMPILED = 64;
const require = createRequire(import.meta.url);
const MODULE = 're2-wasm/build/wasm/re2.js';
let nativeModule: NativeModule | undefined;
const compiled = new Set<RegularExpression>();

function restartModule(): void {
  for (const expression of compiled) expression.forget();
  compiled.clear();
  nativeModule = undefined;
  delete require.cache[require.resolve(MODULE)];
}

/** RE2 of this version only knows named groups as `(?P<name>`. */
function translated(pattern: string): string {
  if (pattern === '') return '(?:)';
  if (!pattern.includes('(?<')) return pattern;
  let result = '';
  let inClass = false;
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index]!;
    if (char === '\\') {
      result += char + (pattern[index + 1] ?? '');
      index += 1;
      continue;
    }
    if (char === '[') inClass = true;
    else if (char === ']') inClass = false;
    if (!inClass && pattern.startsWith('(?<', index) && !/^[=!]/.test(pattern.slice(index + 3))) {
      result += '(?P<';
      index += 2;
    } else result += char;
  }
  return result;
}

/**
 * A pattern that is matched by RE2, so that the time for a match grows only with the length of the text. The constructor
 * throws a SyntaxError with the message of RE2 for a wrong pattern.
 */
export class RegularExpression {
  #native: NativePattern | undefined;

  constructor(readonly source: string, private readonly options: RegularExpressionOptions = {}) {
    this.#withNative(() => undefined);
  }

  /** The first match at or after a position, which counts code points. */
  exec(text: string, start = 0): RegularExpressionMatch | null {
    const result = this.#withNative((native) => native.match(text, start, true));
    return result.index < 0 ? null : { index: result.index, groups: [result.match, ...result.groups] };
  }

  test(text: string | Uint8Array): boolean {
    return this.#withNative((native) => native.match(text, 0, false)).index >= 0;
  }

  /** Returns the memory of the compiled pattern. The next match compiles it again. */
  release(): void {
    compiled.delete(this);
    this.#native?.delete();
    this.#native = undefined;
  }

  /** Drops a compiled pattern of a module that does not work any more. */
  forget(): void {
    this.#native = undefined;
  }

  #withNative<T>(use: (native: NativePattern) => T): T {
    if (this.#native !== undefined) {
      try {
        return use(this.#native);
      } catch {
        restartModule();
      }
    }
    try {
      return use(this.#compile());
    } catch (error) {
      if (error instanceof SyntaxError) throw error;
    }
    // The other patterns can have taken the memory, so this one gets a module of its own before it is refused.
    restartModule();
    try {
      return use(this.#compile());
    } catch (error) {
      if (error instanceof SyntaxError) throw error;
      restartModule();
      throw new SyntaxError('pattern too large - compile failed');
    }
  }

  #compile(): NativePattern {
    nativeModule ??= require(MODULE) as NativeModule;
    const { ignoreCase = false, multiline = false, dotAll = false } = this.options;
    const native = new nativeModule.WrappedRE2((multiline ? '(?m)' : '') + translated(this.source), ignoreCase, multiline, dotAll);
    if (!native.ok()) {
      const message = native.error();
      native.delete();
      throw new SyntaxError(message);
    }
    this.#native = native;
    compiled.add(this);
    if (compiled.size > MAXIMUM_COMPILED) compiled.values().next().value!.release();
    return native;
  }
}

export interface TextMatch {
  readonly match: readonly (string | undefined)[];
  /** The bounds of the match for `slice`, which counts UTF-16 units and not code points. */
  readonly start: number;
  readonly end: number;
}

/** All matches from left to right. After an empty match the search goes on one character later. */
export function* matchesOf(regex: RegularExpression, input: string): Generator<TextMatch> {
  const offsets = [0];
  let offset = 0;
  for (const character of input) offsets.push(offset += character.length);
  let position = 0;
  while (position < offsets.length) {
    const found = regex.exec(input, position);
    const start = found === null ? undefined : offsets[found.index];
    if (found === null || start === undefined) return;
    const text = found.groups[0] ?? '';
    yield { match: found.groups, start, end: start + text.length };
    position = found.index + Math.max(1, Array.from(text).length);
  }
}
