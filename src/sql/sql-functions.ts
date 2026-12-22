import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { normalizeAggregateFunctionAlias } from '../storage/types.js';
import type { ColumnValue } from '../storage/types.js';
import type { Expression, Statement } from './ast.js';
import { functionCatalogRows, isBuiltinFunctionName } from './function-catalog.js';
import { parseExpression } from './parser.js';

type Lambda = Extract<Expression, { readonly kind: 'lambda' }>;
type Definition = { readonly name: string; readonly sql: string; readonly lambda: Lambda };

let higherOrderFunctions: ReadonlySet<string> | undefined;
let builtinNames: { readonly exact: ReadonlyMap<string, string>; readonly insensitive: ReadonlyMap<string, string> } | undefined;

function canonicalBuiltinName(name: string): string {
  if (builtinNames === undefined) {
    const exact = new Map<string, string>();
    const insensitive = new Map<string, string>();
    for (const row of functionCatalogRows()) {
      if (row.origin !== 0 || typeof row.name !== 'string') continue;
      const canonical = typeof row.alias_to === 'string' && row.alias_to !== '' ? row.alias_to : row.name;
      exact.set(row.name, canonical);
      if (row.case_insensitive === 1) insensitive.set(row.name.toLowerCase(), canonical);
    }
    builtinNames = { exact, insensitive };
  }
  return builtinNames.exact.get(name) ?? builtinNames.insensitive.get(name.toLowerCase()) ?? name;
}

function normalizeSqlLambda(lambda: Lambda): Lambda {
  const normalize = (value: unknown): unknown => {
    if (Array.isArray(value)) return mapArray(value, normalize);
    if (!isRecord(value)) return value;
    const mapped = mapRecord(value, normalize);
    if (mapped.kind !== 'function' || typeof mapped.name !== 'string' || mapped.arrayLiteral === true) return mapped;
    const name = typeof mapped.originalName === 'string' ? mapped.originalName :
      typeof mapped.displayName === 'string' ? mapped.displayName : mapped.name;
    const canonical = canonicalBuiltinName(name);
    const { displayName: _displayName, ...rest } = mapped;
    return { ...rest, name: normalizeAggregateFunctionAlias(canonical), originalName: canonical };
  };
  return normalize(lambda) as Lambda;
}

function isHigherOrderFunction(name: string): boolean {
  higherOrderFunctions ??= new Set(functionCatalogRows().filter((row) => row.higher_order === 1)
    .map((row) => String(row.name).toLowerCase()));
  return higherOrderFunctions.has(name.toLowerCase());
}

export class SqlFunctionStore {
  private readonly directory: string;
  private definitions: ReadonlyMap<string, Definition> = new Map();
  private opening: Promise<void> | undefined;
  private writes: Promise<void> = Promise.resolve();

  constructor(root: string) {
    this.directory = join(root, '.sql-functions');
  }

  async snapshot(): Promise<ReadonlyMap<string, Definition>> {
    this.opening ??= this.load();
    await this.opening;
    return this.definitions;
  }

  async create(name: string, sql: string, lambda: Lambda, ifNotExists: boolean, replace: boolean): Promise<void> {
    validateSqlFunctionName(name);
    await this.mutate((definitions) => {
      if (isBuiltinFunctionName(name, true) || functionCatalogRows().some((row) => row.name === name && row.origin === 0)) {
        throw new Error(`The function '${name}' already exists`);
      }
      if (definitions.has(name) && !replace) {
        if (ifNotExists) return definitions;
        throw new Error(`The function '${name}' already exists`);
      }
      return new Map(definitions).set(name, { name, sql, lambda: normalizeSqlLambda(lambda) });
    });
  }

  async drop(name: string, ifExists: boolean): Promise<void> {
    validateSqlFunctionName(name);
    await this.mutate((definitions) => {
      if (isBuiltinFunctionName(name, true) || functionCatalogRows().some((row) => row.name === name && row.origin === 0)) {
        throw new Error(`Cannot drop system function '${name}'`);
      }
      if (!definitions.has(name)) {
        if (ifExists) return definitions;
        throw new Error(`User-defined function '${name}' does not exist`);
      }
      const next = new Map(definitions);
      next.delete(name);
      return next;
    });
  }

  private async load(): Promise<void> {
    let content: string;
    try {
      content = await readFile(join(this.directory, 'functions.json'), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    const stored: unknown = JSON.parse(content);
    if (!Array.isArray(stored)) throw new Error('Invalid SQL function catalog');
    const definitions = new Map<string, Definition>();
    for (const entry of stored as unknown[]) {
      if (!isRecord(entry) || typeof entry.name !== 'string' || typeof entry.sql !== 'string') {
        throw new Error('Invalid SQL function definition');
      }
      const name = validateSqlFunctionName(entry.name);
      const lambda = parseExpression(entry.sql);
      if (lambda.kind !== 'lambda' || definitions.has(name)) throw new Error('Invalid SQL function definition');
      definitions.set(name, { name, sql: entry.sql, lambda: normalizeSqlLambda(lambda) });
    }
    this.definitions = definitions;
  }

  private async mutate(operation: (definitions: ReadonlyMap<string, Definition>) => ReadonlyMap<string, Definition>): Promise<void> {
    await this.snapshot();
    const previous = this.writes;
    let release: () => void = () => undefined;
    this.writes = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try {
      const next = operation(this.definitions);
      if (next === this.definitions) return;
      await mkdir(this.directory, { recursive: true });
      const path = join(this.directory, 'functions.json');
      const temporary = `${path}.${randomUUID()}.tmp`;
      try {
        await writeFile(temporary, JSON.stringify([...next.values()].map(({ name, sql }) => ({ name, sql }))),
          { flag: 'wx', mode: 0o600 });
        await rename(temporary, path);
      } finally {
        await rm(temporary, { force: true });
      }
      this.definitions = next;
    } finally {
      release();
    }
  }
}

export function sqlFunctionCatalogRows(definitions: ReadonlyMap<string, Definition>): readonly Readonly<Record<string, ColumnValue>>[] {
  return [...definitions.values()].map(({ name, lambda }) => ({
    name, is_aggregate: 0, case_insensitive: 0, alias_to: '',
    create_query: `CREATE FUNCTION ${quoteFunctionIdentifier(name)} AS ${formatExpression(lambda)}`, origin: 1,
    description: '', syntax: '', arguments: '', parameters: '', returned_value: '', examples: '',
    introduced_in: '', categories: '', deterministic: null, higher_order: null,
  }));
}

function validateSqlFunctionName(name: string): string {
  if (name.length === 0 || name.includes('\0')) throw new Error('SQL function name must be nonempty');
  return name;
}

function quoteFunctionIdentifier(name: string): string {
  const reserved = new Set(['SELECT', 'FROM', 'TRUE', 'FALSE', 'NULL', 'AS', 'WITH', 'CASE', 'WHEN', 'THEN',
    'ELSE', 'END', 'NOT', 'AND', 'OR', 'IN', 'BETWEEN', 'LIKE', 'ILIKE']);
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && !reserved.has(name.toUpperCase()) ? name :
    '`' + name.replaceAll('\\', '\\\\').replaceAll('`', '\\`') + '`';
}

function quoteFunctionName(name: string): string {
  canonicalBuiltinName(name);
  return builtinNames?.exact.has(name) === true ? name : quoteFunctionIdentifier(name);
}

export function expandSqlFunctions<T extends Statement | Expression>(
  statement: T,
  definitions: ReadonlyMap<string, Definition>,
  expressionName: (expression: Expression) => string,
): T {
  if (definitions.size === 0 || statement.kind === 'createFunction') return statement;
  let expansions = 0;
  const expand = (value: unknown, stack: readonly string[]): unknown => {
    if (Array.isArray(value)) return mapArray(value, (item) => expand(item, stack));
    if (!isRecord(value)) return value;
    if (value.kind === 'apply' && typeof value.functionName === 'string') {
      const name = typeof value.originalName === 'string' ? value.originalName : value.functionName;
      const definition = definitions.get(name);
      if (definition !== undefined) {
        if (stack.includes(name)) throw new Error(`Recursive lambda ${name}`);
        if (++expansions > 10_000 || stack.length >= 100) throw new Error('SQL function expansion limit exceeded');
        if (definition.lambda.parameters.length !== 1) throw new Error(`SQL function ${name} expects ${definition.lambda.parameters.length} arguments`);
        return { ...value, lambda: expand(definition.lambda, [...stack, name]) };
      }
    }
    if (value.kind === 'function' && typeof value.name === 'string' && Array.isArray(value.arguments)) {
      const name = typeof value.originalName === 'string' ? value.originalName : value.name;
      const definition = definitions.get(name);
      if (definition !== undefined) {
        if (stack.includes(name)) throw new Error(`Recursive lambda ${name}`);
        if (++expansions > 10_000 || stack.length >= 100) throw new Error('SQL function expansion limit exceeded');
        if (value.parameters !== undefined) throw new Error(`SQL function ${name} does not accept parameters`);
        const args = value.arguments.map((argument: Expression) => expand(argument, stack) as Expression);
        if (args.length !== definition.lambda.parameters.length) {
          throw new Error(`Lambda ${formatExpression(definition.lambda)} expect ${definition.lambda.parameters.length} arguments. Actual: ${args.length}`);
        }
        const substitutions = new Map(definition.lambda.parameters.map((parameter, index) => [parameter, args[index]!]));
        return expand(substituteSqlFunction(definition.lambda.body, substitutions), [...stack, name]);
      }
      const first: unknown = value.arguments[0];
      if (isHigherOrderFunction(value.name) && isRecord(first) && first.kind === 'identifier' && typeof first.name === 'string') {
        const referenced = definitions.get(first.name);
        if (referenced !== undefined) {
          if (stack.includes(first.name)) throw new Error(`Recursive lambda ${first.name}`);
          if (++expansions > 10_000 || stack.length >= 100) throw new Error('SQL function expansion limit exceeded');
          const args = [expand(referenced.lambda, [...stack, first.name]),
            ...value.arguments.slice(1).map((argument: unknown) => expand(argument, stack))];
          return { ...value, arguments: args };
        }
      }
    }
    const mapped = mapRecord(value, (child) => expand(child, stack));
    if (value.kind === 'select' && Array.isArray(value.items) && mapped !== value && Array.isArray(mapped.items)) {
      const items = mapped.items.map((item: unknown, index: number) => {
        const original: unknown = value.items instanceof Array ? value.items[index] : undefined;
        if (!isRecord(item) || !isRecord(original) || item.expression === original.expression ||
            original.alias !== undefined || original.outputName !== undefined) return item;
        return { ...item, outputName: resultExpressionName(original.expression as Expression, definitions, expressionName) };
      });
      return { ...mapped, items };
    }
    return mapped;
  };
  return expand(statement, []) as T;
}

function resultExpressionName(
  expression: Expression,
  definitions: ReadonlyMap<string, Definition>,
  fallback: (expression: Expression) => string,
): string {
  const name = (item: Expression): string => resultExpressionName(item, definitions, fallback);
  switch (expression.kind) {
    case 'literal': return formatExpression(expression);
    case 'identifier': return expression.name;
    case 'tuple': return `(${expression.elements.map(name).join(', ')})`;
    case 'function': {
      if (expression.arrayLiteral) return `[${expression.arguments.map(name).join(', ')}]`;
      const original = expression.originalName ?? expression.displayName ?? expression.name;
      const functionName = definitions.has(original) ? original : canonicalBuiltinName(original);
      const parameters = expression.parameters === undefined ? '' : `(${expression.parameters.map(name).join(', ')})`;
      return `${functionName}${parameters}(${expression.arguments.map(name).join(', ')})`;
    }
    case 'unary': {
      if (expression.literalSign) return `${expression.operator}${name(expression.operand)}`;
      if (expression.operator === '+') return name(expression.operand);
      const operator = ({ '-': 'negate', NOT: 'not', 'IS NULL': 'isNull', 'IS NOT NULL': 'isNotNull' } as Record<string, string>)[expression.operator];
      return operator === undefined ? fallback(expression) : `${operator}(${name(expression.operand)})`;
    }
    case 'binary': {
      if ((expression.operator === 'BETWEEN' || expression.operator === 'NOT BETWEEN') && expression.right.kind === 'tuple' &&
          expression.right.elements.length === 2) {
        const [lower, upper] = expression.right.elements;
        const left = name(expression.left);
        return expression.operator === 'BETWEEN'
          ? `and(greaterOrEquals(${left}, ${name(lower!)}), lessOrEquals(${left}, ${name(upper!)}))`
          : `or(less(${left}, ${name(lower!)}), greater(${left}, ${name(upper!)}))`;
      }
      const operators: Readonly<Record<string, string>> = {
        '+': 'plus', '-': 'minus', '*': 'multiply', '/': 'divide', '%': 'modulo',
        '=': 'equals', '==': 'equals', '!=': 'notEquals', '<>': 'notEquals', '<': 'less',
        '<=': 'lessOrEquals', '>': 'greater', '>=': 'greaterOrEquals', AND: 'and', OR: 'or',
        LIKE: 'like', 'NOT LIKE': 'notLike', ILIKE: 'ilike', 'NOT ILIKE': 'notILike',
      };
      const operator = operators[expression.operator];
      if (operator === undefined) return fallback(expression);
      const parts: Expression[] = [];
      const collect = (item: Expression): void => {
        if ((expression.operator === 'AND' || expression.operator === 'OR') && item.kind === 'binary' && item.operator === expression.operator) {
          collect(item.left); collect(item.right);
        } else parts.push(item);
      };
      if (expression.operator === 'AND' || expression.operator === 'OR') collect(expression);
      else parts.push(expression.left, expression.right);
      return `${operator}(${parts.map(name).join(', ')})`;
    }
    case 'membership': {
      const operator = `${expression.global ? 'global' : ''}${expression.negated ? 'NotIn' : 'In'}`;
      const canonical = expression.global ? operator : operator[0]!.toLowerCase() + operator.slice(1);
      const values = expression.subquerySql ?? `(${expression.values.map(name).join(', ')})`;
      return `${canonical}(${name(expression.operand)}, ${values})`;
    }
    default: return fallback(expression);
  }
}

export function substituteSqlFunction(expression: Expression, substitutions: ReadonlyMap<string, Expression>): Expression {
  const used = new Set<string>();
  const collect = (value: unknown): void => {
    if (Array.isArray(value)) { value.forEach(collect); return; }
    if (!isRecord(value)) return;
    if (value.kind === 'identifier' && typeof value.name === 'string') used.add(value.name);
    if (value.kind === 'lambda' && Array.isArray(value.parameters)) {
      for (const parameter of value.parameters) if (typeof parameter === 'string') used.add(parameter);
    }
    for (const child of Object.values(value)) collect(child);
  };
  collect(expression);
  for (const argument of substitutions.values()) collect(argument);
  let sequence = 0;
  const replace = (value: unknown, bindings: ReadonlyMap<string, Expression>): unknown => {
    if (Array.isArray(value)) return mapArray(value, (child) => replace(child, bindings));
    if (!isRecord(value)) return value;
    if (value.kind === 'identifier' && typeof value.name === 'string') return bindings.get(value.name) ?? value;
    if (value.kind === 'lambda' && Array.isArray(value.parameters)) {
      const inner = new Map(bindings);
      const free = new Set<string>();
      for (const [name, argument] of bindings) {
        if (!(value.parameters as unknown[]).includes(name)) collectFreeIdentifiers(argument, free);
      }
      const parameters = (value.parameters as string[]).map((parameter) => {
        inner.delete(parameter);
        if (!free.has(parameter)) return parameter;
        let fresh: string;
        do fresh = `__sql_function_${++sequence}`; while (used.has(fresh));
        used.add(fresh);
        inner.set(parameter, { kind: 'identifier', name: fresh });
        return fresh;
      });
      return { ...value, parameters, body: replace(value.body, inner) };
    }
    return mapRecord(value, (child) => replace(child, bindings));
  };
  return replace(expression, substitutions) as Expression;
}

function collectFreeIdentifiers(value: unknown, result: Set<string>, bound: ReadonlySet<string> = new Set()): void {
  if (Array.isArray(value)) { value.forEach((child) => collectFreeIdentifiers(child, result, bound)); return; }
  if (!isRecord(value)) return;
  if (value.kind === 'identifier' && typeof value.name === 'string' && !bound.has(value.name)) result.add(value.name);
  if (value.kind === 'lambda' && Array.isArray(value.parameters)) {
    collectFreeIdentifiers(value.body, result, new Set([...bound, ...value.parameters as string[]]));
    return;
  }
  for (const child of Object.values(value)) collectFreeIdentifiers(child, result, bound);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function mapArray(values: unknown[], transform: (value: unknown) => unknown): unknown[] {
  const mapped = values.map(transform);
  return mapped.every((value, index) => value === values[index]) ? values : mapped;
}

function mapRecord(value: Record<string, unknown>, transform: (value: unknown) => unknown): Record<string, unknown> {
  let result = value;
  for (const [key, child] of Object.entries(value)) {
    const mapped = transform(child);
    if (mapped !== child) {
      if (result === value) result = { ...value };
      result[key] = mapped;
    }
  }
  return result;
}

function formatExpression(expression: Expression, nested = false): string {
  switch (expression.kind) {
    case 'identifier': return expression.name.split('.').map(quoteFunctionIdentifier).join('.');
    case 'queryParameter': return `{${expression.name}: ${expression.dataType}}`;
    case 'literal':
      if (typeof expression.value === 'string') return `'${expression.value.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`;
      if (expression.value === null) return 'NULL';
      if (typeof expression.value === 'boolean') return expression.value ? 'true' : 'false';
      return expression.numericText ?? String(expression.value);
    case 'star': return expression.qualifier === undefined ? '*' : `${expression.qualifier}.*`;
    case 'tuple': return `(${expression.elements.map((item) => formatExpression(item)).join(', ')})`;
    case 'lambda': {
      const names = expression.parameters.map(quoteFunctionIdentifier);
      const parameters = names.length === 1 ? names[0]! : `(${names.join(', ')})`;
      return `${parameters} -> ${formatExpression(expression.body, true)}`;
    }
    case 'binary': {
      let text: string;
      if ((expression.operator === 'BETWEEN' || expression.operator === 'NOT BETWEEN') && expression.right.kind === 'tuple' &&
          expression.right.elements.length === 2) {
        const left = formatExpression(expression.left, true);
        const [lower, upper] = expression.right.elements;
        text = `(${left} ${expression.operator === 'BETWEEN' ? '>=' : '<'} ${formatExpression(lower!, true)}) ` +
          `${expression.operator === 'BETWEEN' ? 'AND' : 'OR'} (${left} ${expression.operator === 'BETWEEN' ? '<=' : '>'} ${formatExpression(upper!, true)})`;
      } else if (expression.operator === 'AND' || expression.operator === 'OR') {
        const parts: Expression[] = [];
        const collect = (item: Expression): void => {
          if (item.kind === 'binary' && item.operator === expression.operator) { collect(item.left); collect(item.right); }
          else parts.push(item);
        };
        collect(expression);
        text = parts.map((part) => formatExpression(part, true)).join(` ${expression.operator} `);
      } else {
        text = `${formatExpression(expression.left, true)} ${expression.operator} ${formatExpression(expression.right, true)}`;
      }
      return nested ? `(${text})` : text;
    }
    case 'unary': {
      const text = expression.operator === 'IS NULL' || expression.operator === 'IS NOT NULL'
        ? `${formatExpression(expression.operand, true)} ${expression.operator}`
        : expression.operator === '-' || expression.operator === '+'
        ? `${expression.operator}${formatExpression(expression.operand, true)}`
        : `${expression.operator} ${formatExpression(expression.operand, true)}`;
      return nested ? `(${text})` : text;
    }
    case 'function': {
      const name = expression.originalName ?? expression.displayName ?? expression.name;
      if (expression.arrayLiteral) return `[${expression.arguments.map((item) => formatExpression(item)).join(', ')}]`;
      const parameters = expression.parameters === undefined ? '' : `(${expression.parameters.map((item) => formatExpression(item)).join(', ')})`;
      return `${quoteFunctionName(name)}${parameters}(${expression.arguments.map((item) => formatExpression(item)).join(', ')})`;
    }
    case 'case': {
      const args = [
        ...(expression.operand === undefined ? [] : [expression.operand]),
        ...expression.branches.flatMap(({ condition, result }) => [condition, result]),
        expression.elseExpression ?? { kind: 'literal' as const, value: null },
      ];
      return `${expression.operand === undefined ? 'multiIf' : 'caseWithExpression'}(${args.map((item) => formatExpression(item)).join(', ')})`;
    }
    case 'scalarSubquery': case 'existsSubquery': case 'windowFunction': return expression.displayName;
    case 'membership': {
      const values = expression.subquerySql ?? `(${expression.values.map((item) => formatExpression(item)).join(', ')})`;
      return `(${formatExpression(expression.operand, true)} ${expression.global ? 'GLOBAL ' : ''}${expression.negated ? 'NOT ' : ''}IN ${values})`;
    }
  }
}
