import { readFileSync } from 'node:fs';

/*
 * Runs the Snowball stemming algorithms (https://snowballstem.org/, BSD license, see assets/snowball/LICENSE).
 *
 * Each file in assets/snowball has the tables and routines of one algorithm. The lines are:
 *   group NAME LETTERS            a set of letters
 *   among NAME RESULT: WORDS      words with the number that a search returns; "RESULT ROUTINE" adds a condition
 *   strings NAME TEXT|TEXT        texts for pick()
 *   ROUTINE: STATEMENTS
 * Statements: "name=value", calls, "if condition statement else statement", "loop{}", "repeat 2 {}", "break", "next",
 * "@1{}" with "@1" to leave it, and "done", "fail" and "is condition" to leave the routine.
 * The variables c, begin, end, bra and ket are the cursor, its limits, and the slice.
 */

/** How a statement ended. Greater numbers leave the block with this number. */
const NORMAL = 0;
const FAIL = 1;
const DONE = 2;
const BREAK = 3;
const NEXT = 4;
const FIRST_LABEL = 5;

type Step = () => number;
type Value = () => number;

interface AmongWord {
  readonly result: number;
  readonly condition: Step | undefined;
}

interface Among {
  readonly words: Map<string, AmongWord>;
  /** Lengths of the words, the longest first. */
  readonly lengths: number[];
}

const TOKENS = /\s*("(?:[^"\\]|\\.)*"|@\d+|\w+|[<>=!]=|[<>=!+\-(){}])/gy;

class Stemmer {
  private text = '';
  private readonly numbers: number[] = [0, 0, 0, 0, 0];
  private readonly strings: string[] = [];
  private readonly slots = new Map([['c', 0], ['begin', 1], ['end', 2], ['bra', 3], ['ket', 4]]);
  private readonly groups = new Map<string, ReadonlySet<string>>();
  private readonly amongs = new Map<string, Among>();
  private readonly lists = new Map<string, readonly string[]>();
  private readonly routines = new Map<string, Step>();
  private tokens: string[] = [];
  private position = 0;
  private routine = '';

  constructor(source: string) {
    const code: [string, string][] = [];
    for (const line of source.replace(/\n +/g, ' ').split('\n')) {
      const [, kind, name, rest] = /^(group|among|strings) (\w+) (.*)$/.exec(line) ?? [];
      if (kind === 'group') this.groups.set(name!, new Set(rest));
      else if (kind === 'strings') this.lists.set(name!, rest!.split('|'));
      else if (kind === 'among') this.addAmong(name!, rest!);
      else if (/^\w+: /.test(line)) code.push([line.slice(0, line.indexOf(':')), line.slice(line.indexOf(':') + 1)]);
    }
    for (const { lengths, words } of this.amongs.values()) {
      lengths.push(...new Set([...words.keys()].map((word) => word.length)));
      lengths.sort((left, right) => right - left);
    }
    for (const [name, text] of code) {
      this.routine = name;
      this.tokens = [...text.matchAll(TOKENS)].map((match) => match[1]!);
      this.position = 0;
      this.routines.set(name, this.sequence(this.statements()));
    }
  }

  stem(word: string): string {
    this.text = word;
    this.numbers.fill(0);
    this.numbers[2] = this.numbers[4] = word.length;
    this.routines.get('stem')!();
    return this.text;
  }

  private addAmong(name: string, rest: string): void {
    const colon = rest.indexOf(':');
    const [result, routine] = rest.slice(0, colon).split(' ');
    const among = this.amongs.get(name) ?? { words: new Map<string, AmongWord>(), lengths: [] };
    this.amongs.set(name, among);
    const condition = routine === undefined ? undefined : this.call(routine);
    for (const word of rest.slice(colon + 2).split(' ')) {
      among.words.set(word === '""' ? '' : word, { result: Number(result), condition });
    }
  }

  private call(name: string): Step {
    let step: Step | undefined;
    return () => (step ??= this.routines.get(name)!)();
  }

  private next(expected?: string): string {
    const token = this.tokens[this.position];
    if (token === undefined || expected !== undefined && token !== expected) {
      throw new Error(`Wrong stemmer code in ${this.routine}: ${token}`);
    }
    this.position += 1;
    return token;
  }

  private statements(): Step[] {
    const steps: Step[] = [];
    while (this.position < this.tokens.length && this.tokens[this.position] !== '}') steps.push(this.statement());
    return steps;
  }

  private block(): Step {
    if (this.tokens[this.position] !== '{') return this.statement();
    this.next('{');
    const steps = this.statements();
    this.next('}');
    return this.sequence(steps);
  }

  private sequence(steps: readonly Step[]): Step {
    if (steps.length === 1) return steps[0]!;
    return () => {
      for (const step of steps) {
        const end = step();
        if (end !== NORMAL) return end;
      }
      return NORMAL;
    };
  }

  private statement(): Step {
    const token = this.next();
    if (token.startsWith('@')) {
      const label = Number(token.slice(1)) + FIRST_LABEL;
      if (this.tokens[this.position] !== '{') return () => label;
      const body = this.block();
      return () => {
        const end = body();
        return end === label ? NORMAL : end;
      };
    }
    switch (token) {
      case 'fail': return () => FAIL;
      case 'done': return () => DONE;
      case 'break': return () => BREAK;
      case 'next': return () => NEXT;
      case 'is': {
        const value = this.expression();
        return () => value() === 0 ? FAIL : DONE;
      }
      case 'if': {
        const condition = this.expression();
        const yes = this.block();
        if (this.tokens[this.position] !== 'else') return () => condition() === 0 ? NORMAL : yes();
        this.next('else');
        const no = this.block();
        return () => condition() === 0 ? no() : yes();
      }
      case 'loop': case 'repeat': {
        const count = token === 'repeat' ? Number(this.next()) : Infinity;
        const body = this.block();
        return () => {
          for (let index = 0; index < count; index += 1) {
            const end = body();
            if (end === BREAK) return NORMAL;
            if (end !== NORMAL && end !== NEXT) return end;
          }
          return NORMAL;
        };
      }
      default: break;
    }
    if (this.tokens[this.position] === '=') {
      this.next('=');
      const slot = this.slot(token);
      const { numbers, strings } = this;
      if (/^v?S_/.test(token)) {
        this.next('slice');
        this.next('(');
        this.next(')');
        return () => {
          strings[slot] = this.text.slice(numbers[3], numbers[4]);
          return NORMAL;
        };
      }
      const value = this.expression();
      return () => {
        numbers[slot] = value();
        return NORMAL;
      };
    }
    this.position -= 1;
    const value = this.expression();
    return () => {
      value();
      return NORMAL;
    };
  }

  /** Names that start with I_, B_ and S_ are shared. The others belong to the routine. No routine calls itself. */
  private slot(name: string): number {
    const key = this.slots.has(name) || /^[IBS]_/.test(name) ? name : `${this.routine}.${name}`;
    const slot = this.slots.get(key) ?? this.slots.size;
    this.slots.set(key, slot);
    this.numbers[slot] = 0;
    this.strings[slot] ??= '';
    return slot;
  }

  private expression(): Value {
    if (this.tokens[this.position] === '!') {
      this.next();
      const value = this.expression();
      return () => value() === 0 ? 1 : 0;
    }
    const left = this.sum();
    const operator = this.tokens[this.position];
    if (operator === undefined || !/^(?:[<>]=?|[=!]=)$/.test(operator)) return left;
    this.next();
    const right = this.sum();
    switch (operator) {
      case '<': return () => left() < right() ? 1 : 0;
      case '<=': return () => left() <= right() ? 1 : 0;
      case '>': return () => left() > right() ? 1 : 0;
      case '>=': return () => left() >= right() ? 1 : 0;
      case '==': return () => left() === right() ? 1 : 0;
      default: return () => left() !== right() ? 1 : 0;
    }
  }

  private sum(): Value {
    let result = this.operand();
    for (let operator = this.tokens[this.position]; operator === '+' || operator === '-'; operator = this.tokens[this.position]) {
      this.next();
      const left = result;
      const right = this.operand();
      result = operator === '+' ? () => left() + right() : () => left() - right();
    }
    return result;
  }

  private operand(): Value {
    const token = this.next();
    if (/^\d/.test(token)) {
      const value = Number(token);
      return () => value;
    }
    if (token === 'length') return () => this.text.length;
    if (this.tokens[this.position] === '(') return this.builtin(token);
    const slot = this.slot(token);
    const { numbers } = this;
    return () => numbers[slot]!;
  }

  private string(): () => string {
    const token = this.next();
    if (token.startsWith('"')) {
      const text = JSON.parse(token) as string;
      return () => text;
    }
    const slot = this.slot(token);
    return () => this.strings[slot]!;
  }

  private builtin(name: string): Value {
    this.next('(');
    const value = this.builtinValue(name);
    this.next(')');
    return value;
  }

  private builtinValue(name: string): Value {
    const { numbers } = this;
    switch (name) {
      case 'eq': case 'eqb': {
        const text = this.string();
        return name === 'eq' ? () => this.startsWith(text()) : () => this.endsWith(text());
      }
      case 'in': case 'out': case 'goin': case 'goout': {
        const group = this.groups.get(this.next())!;
        const wanted = name.endsWith('in');
        if (!name.startsWith('go')) {
          return () => numbers[0]! < numbers[2]! && group.has(this.text[numbers[0]!]!) === wanted ? (numbers[0]! += 1, 1) : 0;
        }
        return () => {
          for (; numbers[0]! < numbers[2]!; numbers[0]! += 1) if (group.has(this.text[numbers[0]!]!) !== wanted) return 1;
          return 0;
        };
      }
      case 'inb': case 'outb': case 'goinb': case 'gooutb': {
        const group = this.groups.get(this.next())!;
        const wanted = name.endsWith('inb');
        if (!name.startsWith('go')) {
          return () => numbers[0]! > numbers[1]! && group.has(this.text[numbers[0]! - 1]!) === wanted ? (numbers[0]! -= 1, 1) : 0;
        }
        return () => {
          for (; numbers[0]! > numbers[1]!; numbers[0]! -= 1) if (group.has(this.text[numbers[0]! - 1]!) !== wanted) return 1;
          return 0;
        };
      }
      case 'find': case 'findb': {
        const among = this.amongs.get(this.next())!;
        return () => this.find(among, name === 'findb');
      }
      case 'del': return () => this.setSlice('');
      case 'set': {
        const text = this.string();
        return () => this.setSlice(text());
      }
      case 'pick': {
        const list = this.lists.get(this.next())!;
        const slot = this.slot('x');
        return () => this.setSlice(list[numbers[slot]! - 1]!);
      }
      case 'insert': {
        this.next('c');
        this.next('c');
        const text = this.string();
        return () => this.insert(text());
      }
      default: {
        const step = this.call(name);
        return () => step() === DONE ? 1 : 0;
      }
    }
  }

  private startsWith(text: string): number {
    const cursor = this.numbers[0]!;
    if (cursor + text.length > this.numbers[2]! || !this.text.startsWith(text, cursor)) return 0;
    this.numbers[0] = cursor + text.length;
    return 1;
  }

  private endsWith(text: string): number {
    const cursor = this.numbers[0]!;
    if (cursor - text.length < this.numbers[1]! || !this.text.endsWith(text, cursor)) return 0;
    this.numbers[0] = cursor - text.length;
    return 1;
  }

  /** Finds the longest word at the cursor that fulfils its condition. */
  private find({ words, lengths }: Among, backward: boolean): number {
    const { numbers } = this;
    const [cursor, begin, end] = numbers as [number, number, number];
    for (const length of lengths) {
      const other = backward ? cursor - length : cursor + length;
      if (backward ? other < begin : other > end) continue;
      const word = words.get(backward ? this.text.slice(other, cursor) : this.text.slice(cursor, other));
      if (word === undefined) continue;
      numbers[0] = other;
      if (word.condition === undefined) return word.result;
      const matches = word.condition() === DONE;
      numbers[0] = other;
      if (matches) return word.result;
    }
    return 0;
  }

  private replace(begin: number, end: number, text: string): number {
    const { numbers } = this;
    const change = text.length - (end - begin);
    this.text = this.text.slice(0, begin) + text + this.text.slice(end);
    numbers[2]! += change;
    if (numbers[0]! >= end) numbers[0]! += change;
    else if (numbers[0]! > begin) numbers[0] = begin;
    return change;
  }

  private setSlice(text: string): number {
    this.replace(this.numbers[3]!, this.numbers[4]!, text);
    this.numbers[4] = this.numbers[3]! + text.length;
    return 1;
  }

  private insert(text: string): number {
    const cursor = this.numbers[0]!;
    const change = this.replace(cursor, cursor, text);
    if (cursor <= this.numbers[3]!) this.numbers[3]! += change;
    if (cursor <= this.numbers[4]!) this.numbers[4]! += change;
    return 1;
  }
}

const stemmers = new Map<string, Stemmer>();

export function stemWord(word: string, algorithm: string): string {
  let stemmer = stemmers.get(algorithm);
  if (stemmer === undefined) {
    stemmer = new Stemmer(readFileSync(new URL(`../../../assets/snowball/${algorithm}.txt`, import.meta.url), 'utf8'));
    stemmers.set(algorithm, stemmer);
  }
  return stemmer.stem(word);
}
