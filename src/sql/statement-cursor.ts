import type { DataType, PartitionValue } from '../storage/types.js';
import type { PartitionReference } from './alter-commands.js';
import type { Expression, QuerySetting, SelectStatement, SelectTableFunction } from './ast.js';
import type { Token } from './lexer.js';

export interface QualifiedName {
  readonly database?: string;
  readonly name: string;
}

/** The part of the SQL parser that the parsers of data definition statements use. */
export interface StatementCursor {
  /** The token that is `offset` tokens after the next one. */
  peek(offset?: number): Token;
  /** Moves on if the next token is this word, in any letter case. */
  word(text: string): boolean;
  /** Moves on if all these words follow. */
  words(...texts: readonly string[]): boolean;
  expectWord(text: string): void;
  symbol(text: string): boolean;
  expectSymbol(text: string): void;
  operator(text: string): boolean;
  identifier(): string;
  string(): string;
  number(): number;
  qualifiedName(): QualifiedName;
  expression(): Expression;
  dataType(): DataType;
  settings(): QuerySetting[];
  partition(): PartitionValue;
  /** Reads the rest of ALTER TABLE ... UPDATE or DELETE and returns its partition. */
  mutation(update: boolean): PartitionReference | undefined;
  /** Reads a query, with or without parentheses. */
  select(): SelectStatement;
  source(): { readonly database?: string; readonly name: string; readonly tableFunction?: SelectTableFunction;
    readonly subquery?: SelectStatement };
  /** The text of the statement from a position to the next token. */
  text(start: number): string;
  /** Moves back to a token that `mark` returned. */
  mark(): number;
  reset(mark: number): void;
  error(message: string): Error;
}
