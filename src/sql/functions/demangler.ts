import { ClickHouseError } from '../../error-definitions.js';

/*
 * Reads C++ symbols of the Itanium C++ ABI (https://itanium-cxx-abi.github.io/cxx-abi/abi.html#mangling) and writes
 * them in the notation of LLVM. Template arguments that are expressions and decltype are not supported.
 */

/** Element of a parameter pack that is printed now. */
type PackIndex = number | undefined;

interface Node {
  /** Text in front of a declarator, such as `void (*` for a function pointer. */
  left(index: PackIndex): string;
  right(index: PackIndex): string;
  /** A pointer to a function or an array needs parentheses. */
  readonly shape?: 'function' | 'array';
  readonly pack?: readonly Node[];
  readonly reference?: '&' | '&&';
  /** Name for constructors and destructors. */
  readonly base?: string;
}

class InvalidName extends Error {}

function text(value: string, base = value): Node {
  return { left: () => value, right: () => '', base };
}

function show(node: Node, index?: PackIndex): string {
  return node.left(index) + node.right(index);
}

/** A list of types or template arguments. An empty pack leaves no comma. */
function list(nodes: readonly Node[], index: PackIndex): string {
  return nodes.map((node) => show(node, index)).filter((part) => part !== '').join(', ');
}

function parameterPack(pack: readonly Node[]): Node {
  const element = (index: PackIndex): Node | undefined => index === undefined ? undefined : pack[index];
  return {
    pack,
    left: (index) => index === undefined ? list(pack, undefined) : element(index)?.left(undefined) ?? '',
    right: (index) => element(index)?.right(undefined) ?? '',
  };
}

const BUILTIN: Readonly<Record<string, string>> = {
  v: 'void', w: 'wchar_t', b: 'bool', c: 'char', a: 'signed char', h: 'unsigned char', s: 'short', t: 'unsigned short',
  i: 'int', j: 'unsigned int', l: 'long', m: 'unsigned long', x: 'long long', y: 'unsigned long long', n: '__int128',
  o: 'unsigned __int128', f: 'float', d: 'double', e: 'long double', g: '__float128', z: '...',
  Dd: 'decimal64', De: 'decimal128', Df: 'decimal32', Dh: 'half', Di: 'char32_t', Ds: 'char16_t', Du: 'char8_t',
  Da: 'auto', Dc: 'decltype(auto)', Dn: 'std::nullptr_t',
};

const STANDARD: Readonly<Record<string, readonly [name: string, base: string, expanded?: string]>> = {
  a: ['std::allocator', 'allocator'], b: ['std::basic_string', 'basic_string'],
  s: ['std::string', 'basic_string', 'std::basic_string<char, std::char_traits<char>, std::allocator<char>>'],
  i: ['std::istream', 'basic_istream', 'std::basic_istream<char, std::char_traits<char>>'],
  o: ['std::ostream', 'basic_ostream', 'std::basic_ostream<char, std::char_traits<char>>'],
  d: ['std::iostream', 'basic_iostream', 'std::basic_iostream<char, std::char_traits<char>>'],
};

const OPERATORS: Readonly<Record<string, string>> = {
  nw: ' new', na: ' new[]', dl: ' delete', da: ' delete[]', aw: ' co_await', ps: '+', ng: '-', ad: '&', de: '*', co: '~',
  pl: '+', mi: '-', ml: '*', dv: '/', rm: '%', an: '&', or: '|', eo: '^', aS: '=', pL: '+=', mI: '-=', mL: '*=', dV: '/=',
  rM: '%=', aN: '&=', oR: '|=', eO: '^=', ls: '<<', rs: '>>', lS: '<<=', rS: '>>=', eq: '==', ne: '!=', lt: '<', gt: '>',
  le: '<=', ge: '>=', ss: '<=>', nt: '!', aa: '&&', oo: '||', pp: '++', mm: '--', cm: ',', pm: '->*', pt: '->', cl: '()',
  ix: '[]', qu: '?',
};

const SPECIAL: Readonly<Record<string, string>> = {
  TV: 'vtable for ', TT: 'VTT for ', TI: 'typeinfo for ', TS: 'typeinfo name for ',
};
const SPECIAL_NAMES: Readonly<Record<string, string>> = {
  GV: 'guard variable for ', TW: 'thread-local wrapper routine for ', TH: 'thread-local initialization routine for ',
};

const INTEGER_SUFFIX: Readonly<Record<string, string>> = { i: '', j: 'u', l: 'l', m: 'ul', x: 'll', y: 'ull' };

interface NameState {
  /** The last part is a template instance, so a function type starts with the return type. */
  template: boolean;
  /** Constructors, destructors and conversions have no return type. */
  noReturnType: boolean;
  qualifiers: string;
}

class Demangler {
  private position = 0;
  private readonly substitutions: Node[] = [];
  private templateArguments: Node[] = [];

  constructor(private readonly input: string) {}

  run(): string {
    const prefix = /^_{1,2}Z/.exec(this.input)?.[0];
    if (prefix === undefined) {
      const type = show(this.type());
      if (this.position < this.input.length) throw new InvalidName();
      return type;
    }
    this.position = prefix.length;
    const result = this.encoding();
    const rest = this.input.slice(this.position);
    if (rest === '') return result;
    if (rest.startsWith('.')) return `${result} (${rest})`;
    throw new InvalidName();
  }

  private peek(text: string): boolean {
    return this.input.startsWith(text, this.position);
  }

  private consume(text: string): boolean {
    if (!this.peek(text)) return false;
    this.position += text.length;
    return true;
  }

  private expect(text: string): void {
    if (!this.consume(text)) throw new InvalidName();
  }

  private unsupported(): never {
    throw new ClickHouseError('NOT_IMPLEMENTED', `Unsupported C++ symbol: ${this.input}`);
  }

  private match(pattern: RegExp): RegExpExecArray {
    pattern.lastIndex = this.position;
    const match = pattern.exec(this.input);
    if (match === null) throw new InvalidName();
    this.position = pattern.lastIndex;
    return match;
  }

  private remember(node: Node): Node {
    this.substitutions.push(node);
    return node;
  }

  /** `_` is 0, `0_` is 1 and so on. */
  private sequence(radix: 10 | 36): number {
    const digits = this.match(radix === 10 ? /(\d*)_/y : /([\dA-Z]*)_/y)[1]!;
    return digits === '' ? 0 : Number.parseInt(digits, radix) + 1;
  }

  private encoding(): string {
    const code = this.input.slice(this.position, this.position + 2);
    if (SPECIAL[code] !== undefined) {
      this.position += 2;
      return `${SPECIAL[code]}${show(this.type())}`;
    }
    if (SPECIAL_NAMES[code] !== undefined) {
      this.position += 2;
      return `${SPECIAL_NAMES[code]}${show(this.name())}`;
    }
    if (this.consume('GR')) {
      const name = show(this.name());
      this.sequence(36);
      return `reference temporary for ${name}`;
    }
    if (this.consume('TC')) {
      const type = show(this.type());
      this.match(/\d+_/y);
      return `construction vtable for ${show(this.type())}-in-${type}`;
    }
    if (this.consume('Tc')) {
      this.callOffset();
      this.callOffset();
      return `covariant return thunk to ${this.encoding()}`;
    }
    if (this.peek('Th') || this.peek('Tv')) {
      const virtual = this.peek('Tv');
      this.position += 1;
      this.callOffset();
      return `${virtual ? 'virtual' : 'non-virtual'} thunk to ${this.encoding()}`;
    }
    const outer = this.templateArguments;
    const state: NameState = { template: false, noReturnType: false, qualifiers: '' };
    const name = show(this.name(state));
    let result = name;
    if (this.position < this.input.length && !this.peek('E') && !this.peek('.')) {
      const returned = state.template && !state.noReturnType ? this.type() : undefined;
      const parameters = this.parameters();
      const left = returned === undefined ? '' : `${returned.left(undefined)}${returned.right(undefined) === '' ? ' ' : ''}`;
      result = `${left}${name}(${list(parameters, undefined)})${returned?.right(undefined) ?? ''}${state.qualifiers}`;
    }
    this.templateArguments = outer;
    return result;
  }

  private callOffset(): void {
    this.match(/hn?\d+_|vn?\d+_n?\d+_/y);
  }

  private parameters(): Node[] {
    if (this.consume('v')) return [];
    const nodes: Node[] = [];
    while (this.position < this.input.length && !this.peek('E') && !this.peek('.') &&
        !/^[RO]E/.test(this.input.slice(this.position))) {
      nodes.push(this.type());
    }
    if (nodes.length === 0) throw new InvalidName();
    return nodes;
  }

  private name(state?: NameState): Node {
    if (this.consume('N')) return this.nestedName(state);
    if (this.consume('Z')) return this.localName(state);
    if (this.peek('S') && !this.peek('St')) {
      const base = this.substitution();
      if (!this.peek('I')) throw new InvalidName();
      return this.instantiate(base, state);
    }
    const scope = this.consume('St') ? 'std::' : '';
    const part = this.unqualifiedName(state, undefined);
    const node = text(`${scope}${show(part)}`, part.base);
    if (!this.peek('I')) return node;
    return this.instantiate(this.remember(node), state);
  }

  private instantiate(base: Node, state?: NameState): Node {
    const args = this.templateArgumentList(state !== undefined);
    if (state !== undefined) state.template = true;
    const name = show(base);
    return { left: (index) => `${name}<${list(args, index)}>`, right: () => '', base: base.base ?? name };
  }

  private nestedName(state?: NameState): Node {
    const qualifiers = this.qualifiers();
    const reference = this.consume('O') ? ' &&' : this.consume('R') ? ' &' : '';
    if (state !== undefined) state.qualifiers = `${qualifiers}${reference}`;
    let current: Node | undefined;
    while (!this.consume('E')) {
      if (this.position >= this.input.length) throw new InvalidName();
      if (this.peek('I')) {
        if (current === undefined) throw new InvalidName();
        current = this.instantiate(current, state);
      } else if (this.peek('S') && !this.peek('St')) {
        if (current !== undefined) throw new InvalidName();
        const special = STANDARD[this.input[this.position + 1] ?? ''];
        current = this.substitution();
        // A constructor of a standard abbreviation shows the full type.
        if (special?.[2] !== undefined && /^(?:C|D\d)/.test(this.input.slice(this.position))) {
          current = text(special[2], special[1]);
        }
        continue;
      } else if (this.peek('St')) {
        this.position += 2;
        current = text('std');
        continue;
      } else if (this.peek('T')) {
        current = this.templateParameter();
      } else if (this.peek('Dt') || this.peek('DT')) {
        this.unsupported();
      } else {
        if (state !== undefined) state.template = false;
        const scope: Node | undefined = current;
        const part = this.unqualifiedName(state, scope);
        current = scope === undefined ? part :
          { left: (index) => `${show(scope, index)}::${show(part, index)}`, right: () => '', base: part.base ?? show(part) };
      }
      if (!this.peek('E')) this.remember(current);
    }
    if (current === undefined) throw new InvalidName();
    return current;
  }

  private localName(state?: NameState): Node {
    const scope = this.encoding();
    this.expect('E');
    if (this.consume('s')) {
      this.discriminator();
      return text(`${scope}::string literal`);
    }
    if (this.consume('d')) this.match(/\d*_/y);
    const entity = this.name(state);
    this.discriminator();
    return { left: (index) => `${scope}::${show(entity, index)}`, right: () => '',
      ...(entity.base === undefined ? {} : { base: entity.base }) };
  }

  private discriminator(): void {
    if (this.peek('_')) this.match(/_\d|__\d+_/y);
  }

  private qualifiers(): string {
    const [, restrict, volatile, constant] = this.match(/(r?)(V?)(K?)/y);
    return `${constant === '' ? '' : ' const'}${volatile === '' ? '' : ' volatile'}${restrict === '' ? '' : ' restrict'}`;
  }

  private sourceName(): string {
    const length = Number(this.match(/[1-9]\d*/y)[0]);
    const name = this.input.slice(this.position, this.position + length);
    if (name.length < length) throw new InvalidName();
    this.position += length;
    return name.startsWith('_GLOBAL__N') ? '(anonymous namespace)' : name;
  }

  private unqualifiedName(state: NameState | undefined, scope: Node | undefined): Node {
    this.consume('L');
    const next = this.input[this.position] ?? '';
    let result: Node;
    if (/\d/.test(next)) result = text(this.sourceName());
    else if (this.consume('Ut')) {
      result = text(`'unnamed${this.match(/(\d*)_/y)[1]!}'`);
    } else if (this.consume('Ul')) {
      const parameters = this.parameters();
      this.expect('E');
      result = text(`'lambda${this.match(/(\d*)_/y)[1]!}'(${list(parameters, undefined)})`);
    } else if (this.consume('DC')) {
      const names: string[] = [];
      while (!this.consume('E')) names.push(this.sourceName());
      result = text(`[${names.join(', ')}]`);
    } else if (next === 'C' || /^D[0-5]/.test(this.input.slice(this.position))) {
      if (scope === undefined) throw new InvalidName();
      const [, kind, inherited] = this.match(/(C(I?)|D)[1-5]|D0/y);
      if (inherited === 'I') this.type();
      if (state !== undefined) state.noReturnType = true;
      result = text(`${kind?.startsWith('C') === true ? '' : '~'}${scope.base ?? show(scope)}`);
    } else result = this.operatorName(state);
    while (this.consume('B')) result = text(`${show(result)}[abi:${this.sourceName()}]`, result.base);
    return result;
  }

  private operatorName(state: NameState | undefined): Node {
    if (this.consume('cv')) {
      // The type can use template arguments that only follow later.
      if (this.peek('T')) this.unsupported();
      if (state !== undefined) state.noReturnType = true;
      return text(`operator ${show(this.type())}`);
    }
    if (this.consume('li')) return text(`operator"" ${this.sourceName()}`);
    const operator = OPERATORS[this.input.slice(this.position, this.position + 2)];
    if (operator === undefined) throw new InvalidName();
    this.position += 2;
    return text(`operator${operator}`);
  }

  private substitution(): Node {
    this.expect('S');
    const standard = STANDARD[this.input[this.position] ?? ''];
    if (standard !== undefined) {
      this.position += 1;
      return text(standard[0], standard[1]);
    }
    const node = this.substitutions[this.sequence(36)];
    if (node === undefined) throw new InvalidName();
    return node;
  }

  private templateParameter(): Node {
    this.expect('T');
    if (this.peek('L')) this.unsupported();
    const index = this.sequence(10);
    const node = this.templateArguments[index];
    if (node === undefined) throw new InvalidName();
    return node;
  }

  private templateArgumentList(outermost: boolean): Node[] {
    this.expect('I');
    const args: Node[] = [];
    if (outermost) this.templateArguments = args;
    while (!this.consume('E')) args.push(this.templateArgument());
    return args;
  }

  private templateArgument(): Node {
    if (this.consume('J')) {
      const pack: Node[] = [];
      while (!this.consume('E')) pack.push(this.templateArgument());
      return parameterPack(pack);
    }
    if (/^(?:X|T[tnkpy])/.test(this.input.slice(this.position, this.position + 2))) this.unsupported();
    return this.consume('L') ? this.literal() : this.type();
  }

  private literal(): Node {
    if (this.consume('_Z')) {
      const outer = this.templateArguments;
      const encoding = this.encoding();
      this.templateArguments = outer;
      this.expect('E');
      return text(encoding);
    }
    if (this.match(/(DnE|Dn0E)?/y)[0] !== '') return text('nullptr');
    if (this.match(/(b[01]E)?/y)[0] !== '') return text(this.input[this.position - 2] === '1' ? 'true' : 'false');
    const code = this.input[this.position]!;
    if (code === 'f' || code === 'd' || code === 'e' || code === 'A') this.unsupported();
    const type = show(this.type());
    const [, negative, digits] = this.match(/(n?)(\d+)E/y);
    const number = `${negative === '' ? '' : '-'}${digits!}`;
    const suffix = INTEGER_SUFFIX[code];
    return text(suffix === undefined || BUILTIN[code] !== type ? `(${type})${number}` : `${number}${suffix}`);
  }

  private type(): Node {
    const rest = this.input.slice(this.position, this.position + 2);
    if (/^[rVK]/.test(rest)) {
      const qualifiers = this.qualifiers();
      if (/^(?:Do|F)/.test(this.input.slice(this.position))) return this.remember(this.functionType(qualifiers));
      const inner = this.type();
      const qualified = (node: Node): Node => ({ ...node, left: (index) => `${node.left(index)}${qualifiers}` });
      return this.remember(inner.pack === undefined ? qualified(inner) : parameterPack(inner.pack.map(qualified)));
    }
    const builtin = BUILTIN[rest] ?? BUILTIN[rest[0] ?? ''];
    if (builtin !== undefined) {
      this.position += BUILTIN[rest] === undefined ? 1 : 2;
      return text(builtin);
    }
    switch (rest[0]) {
      case 'P':
        this.position += 1;
        return this.remember(this.declarator(this.type(), '*'));
      case 'R':
        this.position += 1;
        return this.remember(this.referenceType(this.type(), '&'));
      case 'O':
        this.position += 1;
        return this.remember(this.referenceType(this.type(), '&&'));
      case 'F':
        return this.remember(this.functionType(''));
      case 'A': {
        this.position += 1;
        if (!/^\d*_/.test(this.input.slice(this.position))) this.unsupported();
        const size = this.match(/(\d*)_/y)[1]!;
        const element = this.type();
        return this.remember({
          shape: 'array', left: (index) => element.left(index),
          right: (index) => `${element.shape === 'array' ? `[${size}]` : ` [${size}]`}${element.right(index).trimStart()}`,
        });
      }
      case 'M': {
        this.position += 1;
        const owner = this.type();
        const member = this.type();
        const nested = member.shape !== undefined;
        return this.remember({
          left: (index) => `${member.left(index)}${nested ? '(' : ' '}${show(owner, index)}::*`,
          right: (index) => `${nested ? ')' : ''}${member.right(index)}`,
        });
      }
      case 'u':
        this.position += 1;
        return this.remember(text(this.sourceName()));
      case 'T': {
        if (/^T[sue]/.test(rest)) {
          this.position += 2;
          const kind = { s: 'struct', u: 'union', e: 'enum' }[rest[1]!]!;
          return this.remember(text(`${kind} ${show(this.name())}`));
        }
        const parameter = this.remember(this.templateParameter());
        return this.peek('I') ? this.remember(this.instantiate(parameter)) : parameter;
      }
      case 'S': {
        if (rest === 'St') break;
        const base = this.substitution();
        return this.peek('I') ? this.remember(this.instantiate(base)) : base;
      }
      case 'D': return this.extendedType(rest);
      case 'C': case 'G': case 'U': return this.unsupported();
      default:
    }
    if (!/^(?:\d|N|Z|St)/.test(rest)) throw new InvalidName();
    return this.remember(this.name());
  }

  private extendedType(code: string): Node {
    if (code === 'Do') return this.remember(this.functionType(''));
    if (code === 'Dp') {
      this.position += 2;
      const pattern = this.type();
      const pack = this.lastPack(pattern);
      return this.remember({
        left: () => pack === undefined ? `${show(pattern)}...` :
          pack.map((_, index) => show(pattern, index)).filter((part) => part !== '').join(', '),
        right: () => '',
      });
    }
    if (code === 'DF') {
      this.position += 2;
      return text(`_Float${this.match(/(\d+)_/y)[1]!}`);
    }
    if (/^D[tTvwbBUOx]/.test(code)) this.unsupported();
    throw new InvalidName();
  }

  /** The pack that an expansion repeats: the last template argument pack in the pattern. */
  private lastPack(pattern: Node): readonly Node[] | undefined {
    if (pattern.pack !== undefined) return pattern.pack;
    const packs = this.templateArguments.filter((argument) => argument.pack !== undefined);
    return packs.length === 1 ? packs[0]!.pack : packs.length === 0 ? undefined : this.unsupported();
  }

  private declarator(inner: Node, symbol: string): Node {
    if (inner.pack !== undefined) return parameterPack(inner.pack.map((element) => this.declarator(element, symbol)));
    const nested = inner.shape !== undefined;
    return {
      left: (index) => `${inner.left(index)}${inner.shape === 'array' ? ' ' : ''}${nested ? '(' : ''}${symbol}`,
      right: (index) => `${nested ? ')' : ''}${inner.right(index)}`,
    };
  }

  /** References to references collapse. */
  private referenceType(inner: Node, symbol: '&' | '&&'): Node {
    if (inner.pack !== undefined) {
      return parameterPack(inner.pack.map((element) => this.referenceType(element, symbol)));
    }
    if (inner.reference !== undefined) {
      return inner.reference === '&' || symbol === '&&' ? inner : { ...inner, ...this.referenceTo(inner) };
    }
    return { ...this.declarator(inner, symbol), reference: symbol };
  }

  private referenceTo(inner: Node): Node {
    return { left: (index) => inner.left(index).replace(/&&$/, '&'), right: inner.right, reference: '&' };
  }

  private functionType(qualifiers: string): Node {
    const noexcept = this.consume('Do') ? ' noexcept' : '';
    this.expect('F');
    this.consume('Y');
    const returned = this.type();
    const parameters = this.parameters();
    const reference = this.consume('R') ? ' &' : this.consume('O') ? ' &&' : '';
    this.expect('E');
    return {
      shape: 'function',
      left: (index) => `${returned.left(index)} `,
      right: (index) => `(${list(parameters, index)})${returned.right(index)}${qualifiers}${reference}${noexcept}`,
    };
  }
}

/** The C++ name of a symbol. A text that is not a mangled name stays as it is. */
export function demangleSymbol(symbol: string): string {
  try {
    return new Demangler(symbol).run();
  } catch (error) {
    if (error instanceof InvalidName) return symbol;
    throw error;
  }
}
