import { isUtf8 } from 'node:buffer';
import { setContains, type Assertion, type CharacterSet, type RegexNode } from './regex-syntax.js';

const enum Op { Set, Split, Jump, Save, Assert, Match }

interface Program {
  readonly ops: Op[];
  /** The target of a jump, the first target of a split, the set, the capture slot, the assertion or the pattern. */
  readonly first: number[];
  /** The less preferred target of a split. */
  readonly second: number[];
  readonly sets: CharacterSet[];
  readonly assertions: Assertion[];
}

const MAX_PROGRAM = 500_000;

function emptyProgram(): Program {
  return { ops: [], first: [], second: [], sets: [], assertions: [] };
}

function emit(program: Program, op: Op, first = 0, second = 0): number {
  if (program.ops.length >= MAX_PROGRAM) throw new RangeError('Regular expression is too large');
  program.first.push(first);
  program.second.push(second);
  return program.ops.push(op) - 1;
}

function compile(program: Program, node: RegexNode, captures: boolean): void {
  const { ops, first, second, sets, assertions } = program;
  const split = (greedy: boolean): number => emit(program, Op.Split, greedy ? ops.length + 1 : 0, greedy ? 0 : ops.length + 1);
  const leave = (instruction: number, greedy: boolean): void => {
    if (greedy) second[instruction] = ops.length;
    else first[instruction] = ops.length;
  };
  switch (node.kind) {
    case 'empty': return;
    case 'set':
      emit(program, Op.Set, sets.push(node.set) - 1);
      return;
    case 'assert':
      emit(program, Op.Assert, assertions.push(node.type) - 1);
      return;
    case 'capture':
      if (captures) emit(program, Op.Save, node.index * 2);
      compile(program, node.item, captures);
      if (captures) emit(program, Op.Save, node.index * 2 + 1);
      return;
    case 'concat':
      for (const item of node.items) compile(program, item, captures);
      return;
    case 'alternate': {
      const ends: number[] = [];
      node.items.forEach((item, index) => {
        if (index === node.items.length - 1) {
          compile(program, item, captures);
          return;
        }
        const branch = split(true);
        compile(program, item, captures);
        ends.push(emit(program, Op.Jump));
        second[branch] = ops.length;
      });
      for (const end of ends) first[end] = ops.length;
      return;
    }
    case 'repeat': {
      for (let count = 0; count < node.min; count += 1) compile(program, node.item, captures);
      if (node.max === Infinity) {
        const loop = split(node.greedy);
        compile(program, node.item, captures);
        emit(program, Op.Jump, loop);
        leave(loop, node.greedy);
        return;
      }
      const branches: number[] = [];
      for (let count = node.min; count < node.max; count += 1) {
        branches.push(split(node.greedy));
        compile(program, node.item, captures);
      }
      for (const branch of branches) leave(branch, node.greedy);
    }
  }
}

const enum Before { Start, Word, Newline, Other }

const NEWLINE = 10;
const INVALID = -1;

function isWord(symbol: number): boolean {
  return symbol >= 48 && symbol <= 57 || symbol >= 65 && symbol <= 90 || symbol === 95 || symbol >= 97 && symbol <= 122;
}

function kindBefore(symbol: number): Before {
  return symbol === NEWLINE ? Before.Newline : isWord(symbol) ? Before.Word : Before.Other;
}

/** `after` is the next symbol, or undefined at the end. `last` tells whether it is the last one. */
function holds(type: Assertion, before: Before, after: number | undefined, last: boolean): boolean {
  switch (type) {
    case 'textStart': return before === Before.Start;
    case 'textEnd': return after === undefined;
    case 'textEndOrNewline': return after === undefined || last && after === NEWLINE;
    case 'lineStart': return before === Before.Start || before === Before.Newline;
    case 'lineEnd': return after === undefined || after === NEWLINE;
    case 'word': return (before === Before.Word) !== (after !== undefined && isWord(after));
    case 'notWord': return (before === Before.Word) === (after !== undefined && isWord(after));
  }
}

/** Code points of a text with the byte offset of each one. Bytes that are not valid UTF-8 match no character set. */
export function decodeSymbols(bytes: Uint8Array): { readonly symbols: Int32Array; readonly offsets: Int32Array } {
  const symbols = new Int32Array(bytes.length);
  const offsets = new Int32Array(bytes.length + 1);
  let count = 0;
  for (let index = 0; index < bytes.length;) {
    const lead = bytes[index]!;
    const length = lead < 0x80 ? 1 : lead < 0xc2 || lead > 0xf4 ? 0 : lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : 4;
    offsets[count] = index;
    if (length === 1) symbols[count] = lead;
    else if (length === 0 || index + length > bytes.length || !isUtf8(bytes.subarray(index, index + length))) {
      symbols[count] = INVALID;
      count += 1;
      index += 1;
      continue;
    } else {
      let code = lead & 0xff >> length + 1;
      for (let part = 1; part < length; part += 1) code = code << 6 | bytes[index + part]! & 0x3f;
      symbols[count] = code;
    }
    count += 1;
    index += length;
  }
  offsets[count] = bytes.length;
  return { symbols: symbols.subarray(0, count), offsets: offsets.subarray(0, count + 1) };
}

/** Leftmost match with the positions of all groups, which the RE2 module does not report. */
export class CapturingMatcher {
  private readonly program = emptyProgram();
  private readonly slots: number;

  constructor(node: RegexNode, captures: number, private readonly utf8: boolean) {
    compile(this.program, node, true);
    emit(this.program, Op.Match);
    this.slots = captures * 2 + 2;
  }

  /** Byte positions [start, end) of the match and of each group, with -1 for a group that took no part. */
  exec(bytes: Uint8Array, start = 0): readonly number[] | undefined {
    const { symbols, offsets } = this.utf8 ? decodeSymbols(bytes.subarray(start)) :
      { symbols: bytes.subarray(start), offsets: undefined };
    const { ops, first, second, sets, assertions } = this.program;
    const visited = new Int32Array(ops.length).fill(-1);
    let threads: { readonly pc: number; readonly slots: readonly number[] }[] = [];
    let found: readonly number[] | undefined;
    let before = start === 0 ? Before.Start : kindBefore(bytes[start - 1]!);
    for (let index = 0; index <= symbols.length; index += 1) {
      const symbol = index < symbols.length ? symbols[index]! : undefined;
      const ready: typeof threads = [];
      const add = (root: number, rootSlots: readonly number[]): void => {
        const stack: [number, readonly number[]][] = [[root, rootSlots]];
        while (stack.length > 0) {
          const [pc, slots] = stack.pop()!;
          if (visited[pc] === index) continue;
          visited[pc] = index;
          switch (ops[pc]!) {
            case Op.Jump: stack.push([first[pc]!, slots]); break;
            case Op.Split: stack.push([second[pc]!, slots], [first[pc]!, slots]); break;
            case Op.Save: {
              const saved = slots.slice();
              saved[first[pc]!] = index;
              stack.push([pc + 1, saved]);
              break;
            }
            case Op.Assert:
              if (holds(assertions[first[pc]!]!, before, symbol, index === symbols.length - 1)) stack.push([pc + 1, slots]);
              break;
            default: ready.push({ pc, slots });
          }
        }
      };
      for (const thread of threads) add(thread.pc, thread.slots);
      if (found === undefined) add(0, Array.from({ length: this.slots }, (_, slot) => slot === 0 ? index : -1));
      threads = [];
      for (const { pc, slots } of ready) {
        if (ops[pc] === Op.Match) {
          const match = slots.slice();
          match[1] = index;
          found = match;
          break;
        }
        if (symbol !== undefined && setContains(sets[first[pc]!]!, symbol)) threads.push({ pc: pc + 1, slots });
      }
      if (threads.length === 0 && found !== undefined) break;
      if (symbol !== undefined) before = kindBefore(symbol);
    }
    return found?.map((position) => position < 0 ? -1 : (offsets?.[position] ?? position) + start);
  }
}

interface State {
  /** Pending program positions, each one times (distance + 1) plus the edits that it took to get there. */
  readonly positions: readonly number[];
  readonly before: Before;
  readonly next: (State | undefined)[];
  readonly hits: (readonly number[] | undefined)[];
}

const MAX_STATES = 4000;

/**
 * Finds which patterns match somewhere in a text, optionally within an edit distance. It runs all patterns in one
 * pass over the text with a deterministic automaton that is built on demand, and reports a pattern where its first
 * match ends, like Hyperscan does.
 */
export class MultiPatternMatcher {
  private readonly program = emptyProgram();
  private readonly starts: number[] = [];
  private readonly costs: number;
  /** First symbol of each class of symbols that no pattern tells apart. */
  private readonly classStarts: number[];
  private readonly directClasses = new Uint16Array(256);
  private states = new Map<string, State>();
  private initial: State;
  private readonly endClass: number;
  private readonly invalidClass: number;
  private readonly finalNewlineClass: number;

  constructor(nodes: readonly RegexNode[], private readonly utf8: boolean, private readonly distance = 0) {
    this.costs = distance + 1;
    nodes.forEach((node, index) => {
      this.starts.push(this.program.ops.length * this.costs);
      compile(this.program, node, false);
      emit(this.program, Op.Match, index + 1);
    });
    const boundaries = new Set([0]);
    const sets = this.program.assertions.length === 0 ? this.program.sets :
      [...this.program.sets, [10, 10], [48, 57], [65, 90], [95, 95], [97, 122]];
    for (const set of sets) {
      for (let index = 0; index < set.length; index += 2) {
        boundaries.add(set[index]!);
        boundaries.add(set[index + 1]! + 1);
      }
    }
    this.classStarts = [...boundaries].sort((left, right) => left - right);
    this.endClass = this.classStarts.length;
    this.invalidClass = this.endClass + 1;
    this.finalNewlineClass = this.endClass + 2;
    for (let symbol = 0; symbol < 256; symbol += 1) this.directClasses[symbol] = this.searchClass(symbol);
    this.initial = this.state([], Before.Start);
  }

  private searchClass(symbol: number): number {
    let low = 0;
    let high = this.classStarts.length - 1;
    while (low < high) {
      const middle = low + high + 1 >> 1;
      if (this.classStarts[middle]! <= symbol) low = middle;
      else high = middle - 1;
    }
    return low;
  }

  private state(positions: readonly number[], before: Before): State {
    const key = `${before}:${positions.join()}`;
    let state = this.states.get(key);
    if (state === undefined) {
      if (this.states.size >= MAX_STATES) {
        this.states = new Map();
        if (this.initial !== undefined) this.initial = this.state([], Before.Start);
      }
      state = { positions, before, next: [], hits: [] };
      this.states.set(key, state);
    }
    return state;
  }

  private step(state: State, symbolClass: number): State {
    const { ops, first, second, sets, assertions } = this.program;
    const atEnd = symbolClass === this.endClass;
    const symbol = atEnd ? undefined : symbolClass === this.invalidClass ? INVALID :
      symbolClass === this.finalNewlineClass ? NEWLINE : this.classStarts[symbolClass]!;
    const seen = new Set<number>();
    const next = new Set<number>();
    /** Positions behind an assertion for the end. Hyperscan reports their matches after all others. */
    const late: number[] = [];
    const run = (stack: number[], deferred: boolean): number[] => {
      const hits = new Set<number>();
      while (stack.length > 0) {
        const position = stack.pop()!;
        if (seen.has(position)) continue;
        seen.add(position);
        const pc = Math.trunc(position / this.costs);
        const edits = position % this.costs;
        const edit = edits < this.distance;
        switch (ops[pc]!) {
          case Op.Jump: stack.push(first[pc]! * this.costs + edits); break;
          case Op.Split: stack.push(first[pc]! * this.costs + edits, second[pc]! * this.costs + edits); break;
          case Op.Save: stack.push(position + this.costs); break;
          case Op.Assert: {
            const type = assertions[first[pc]!]!;
            if (holds(type, state.before, symbol, symbolClass === this.finalNewlineClass)) {
              (deferred && type.startsWith('textEnd') ? late : stack).push(position + this.costs);
            }
            if (edit && symbol !== undefined) next.add(position + 1);
            break;
          }
          case Op.Match: hits.add(first[pc]!); break;
          case Op.Set:
            if (edit) stack.push(position + this.costs + 1);
            if (symbol === undefined) break;
            if (symbol !== INVALID && setContains(sets[first[pc]!]!, symbol)) next.add(position + this.costs);
            if (edit) next.add(position + this.costs + 1).add(position + 1);
        }
      }
      return [...hits].sort((left, right) => left - right);
    };
    const hits = run([...this.starts, ...state.positions], atEnd);
    if (late.length > 0) hits.push(...run(late, false));
    state.hits[symbolClass] = hits.length === 0 ? undefined : hits;
    const result = symbol === undefined ? state :
      this.state([...next].sort((left, right) => left - right), kindBefore(symbol));
    state.next[symbolClass] = result;
    return result;
  }

  /** Calls `report` with the number of each matching pattern until it returns true. */
  private scan(text: string | Uint8Array, report: (pattern: number) => boolean): void {
    let state = this.initial;
    const accept = (symbolClass: number): boolean => {
      const following = state.next[symbolClass] ?? this.step(state, symbolClass);
      const hits = state.hits[symbolClass];
      state = following;
      return hits !== undefined && hits.some(report);
    };
    if (typeof text === 'string' && this.utf8) {
      const last = text.length - 1;
      for (let index = 0; index <= last; index += 1) {
        let symbol = text.charCodeAt(index);
        if (symbol >= 0xd800 && symbol < 0xdc00) {
          symbol = text.codePointAt(index)!;
          index += 1;
        }
        if (accept(symbol === NEWLINE && index === last ? this.finalNewlineClass :
          symbol < 256 ? this.directClasses[symbol]! : this.searchClass(symbol))) return;
      }
    } else {
      const bytes = typeof text === 'string' ? Buffer.from(text) : text;
      const symbols = this.utf8 ? decodeSymbols(bytes).symbols : bytes;
      const last = symbols.length - 1;
      for (let index = 0; index <= last; index += 1) {
        const symbol = symbols[index]!;
        if (accept(symbol === NEWLINE && index === last ? this.finalNewlineClass : symbol < 0 ? this.invalidClass :
          symbol < 256 ? this.directClasses[symbol]! : this.searchClass(symbol))) return;
      }
    }
    accept(this.endClass);
  }

  /** The number of the pattern whose match ends first, or 0. */
  first(text: string | Uint8Array): number {
    let result = 0;
    this.scan(text, (pattern) => { result = pattern; return true; });
    return result;
  }

  all(text: string | Uint8Array): number[] {
    const result: number[] = [];
    const seen = new Set<number>();
    this.scan(text, (pattern) => {
      if (!seen.has(pattern)) {
        seen.add(pattern);
        result.push(pattern);
      }
      return seen.size === this.starts.length;
    });
    return result;
  }
}
