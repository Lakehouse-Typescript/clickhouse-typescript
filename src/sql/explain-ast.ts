import type { Statement } from './ast.js';
import { optimizeExplainAst, type ExplainAstAnalysis } from './explain-ast-optimizer.js';
import { resolveExplainAstParameters, type ExplainAstParameters } from './explain-ast-parameters.js';
import { parseExplainSql } from './explain-materialized.js';

type ExplainAstStatement = Extract<Statement, { readonly kind: 'explainAst' }>;

export function parseExplainAstHeader(sql: string): ExplainAstStatement | undefined {
  let position = 0;
  const skip = (): void => {
    for (;;) {
      const rest = sql.slice(position);
      const whitespace = /^(?:\s+|--[^\r\n]*(?:\r?\n|$)|#[^\r\n]*(?:\r?\n|$)|\/\*[\s\S]*?\*\/)/.exec(rest);
      if (whitespace === null) return;
      position += whitespace[0].length;
    }
  };
  const word = (): string | undefined => {
    skip();
    const match = /^[A-Za-z_][A-Za-z0-9_]*/.exec(sql.slice(position));
    if (match === null) return undefined;
    position += match[0].length;
    return match[0];
  };
  if (word()?.toUpperCase() !== 'EXPLAIN' || word()?.toUpperCase() !== 'AST') return undefined;
  const settings = new Map<string, boolean>();
  for (;;) {
    const start = position;
    const name = word();
    if (name === undefined) { position = start; break; }
    skip();
    if (sql[position] !== '=') { position = start; break; }
    position += 1;
    skip();
    const value = /^(?:\d+|true\b|false\b|[-+]?\d+\.\d+|'[^']*')/i.exec(sql.slice(position))?.[0];
    if (value === undefined || !/^[01]$/.test(value)) throw new Error(`Invalid value for setting ${name}`);
    if (name !== 'graph' && name !== 'optimize') throw new Error(`Unknown setting ${name} for EXPLAIN AST`);
    settings.set(name, value === '1');
    position += value.length;
    skip();
    if (sql[position] !== ',') {
      const next = position;
      const nextWord = word();
      skip();
      const hasUnseparatedSetting = nextWord !== undefined && sql[position] === '=';
      position = next;
      if (hasUnseparatedSetting) throw new Error('EXPLAIN AST settings must be separated by commas');
      break;
    }
    position += 1;
    const next = position;
    const nextName = word();
    skip();
    if (nextName === undefined || sql[position] !== '=') throw new Error('Expected an EXPLAIN AST setting after comma');
    position = next;
  }
  skip();
  const querySql = sql.slice(position).trim();
  if (querySql === '') throw new Error('EXPLAIN AST requires a query');
  return { kind: 'explainAst', querySql, graph: settings.get('graph') ?? false, optimize: settings.get('optimize') ?? false };
}

export async function renderExplainAst(
  sql: string, graph: boolean, parameters: ExplainAstParameters, analysis?: ExplainAstAnalysis,
): Promise<readonly string[]> {
  const { parse, formatExplain } = await import('@clickhouse/parser');
  const statements = parseExplainSql(sql, parse);
  if (statements.length !== 1) throw new Error('EXPLAIN AST requires exactly one query');
  const input = analysis === undefined ? statements : resolveExplainAstParameters(statements, parameters, true).statements;
  const optimized = analysis === undefined ? input : await optimizeExplainAst(input, analysis, parameters);
  const resolved = resolveExplainAstParameters(optimized, parameters);
  const redacted = redactExplainSecrets(resolved.statements);
  let tree = formatExplain(redacted as typeof statements).trimEnd()
    .replace(/^(\s*)CreateFunctionQuery\b/gm, '$1CreateSQLFunctionQuery');
  if (analysis !== undefined) {
    let subquery = 0;
    tree = tree.replace(/^( *WithElement \(children 1\)\n *)(Subquery)(?= \(children 1\))/gm,
      (_, indent: string, label: string) => `${indent}${label} (alias _subquery${++subquery})`);
  }
  for (const [marker, label] of resolved.labels) tree = tree.replaceAll(`Literal '${marker}'`, `Literal ${label}`);
  if (tree === '') throw new Error('EXPLAIN AST requires a query');
  const lines = tree.split('\n');
  return graph ? renderAstGraph(lines) : lines;
}

function renderAstGraph(lines: readonly string[]): readonly string[] {
  const nodes: { readonly label: string; readonly children: number[] }[] = [];
  const ancestors: number[] = [];
  for (const line of lines) {
    const depth = /^ */.exec(line)![0].length;
    const index = nodes.length;
    nodes.push({ label: line.slice(depth), children: [] });
    if (depth > 0) nodes[ancestors[depth - 1]!]!.children.push(index);
    ancestors[depth] = index;
  }
  const output = ['digraph {', '    rankdir="UD";'];
  const emit = (index: number): void => {
    const { label, children } = nodes[index]!;
    output.push(`    n${index}[label=${JSON.stringify(label)}];`);
    children.forEach(emit);
    for (const child of children) output.push(`    n${index} -> n${child};`);
  };
  if (nodes.length > 0) emit(0);
  output.push('}');
  return output;
}

export function redactExplainSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactExplainSecrets);
  if (value === null || typeof value !== 'object') return value;
  const node = value as Record<string, unknown>;
  const result = Object.fromEntries(Object.entries(node).map(([key, child]) => [key, redactExplainSecrets(child)]));
  if (node.type !== 'Function' || typeof node.name !== 'string' || !Array.isArray(result.arguments)) return result;
  const name = node.name.toLowerCase();
  const args = result.arguments as unknown[];
  const hidden = (arg: unknown): unknown => {
    if (arg !== null && typeof arg === 'object' && 'type' in arg && 'alias' in arg) {
      return { type: 'Literal', value_type: 'String', value: '[HIDDEN]', alias: (arg as Record<string, unknown>).alias };
    }
    return { type: 'Literal', value_type: 'String', value: '[HIDDEN]' };
  };
  const hide = (index: number): void => { if (index < args.length) args[index] = hidden(args[index]); };
  if (['encrypt', 'decrypt', 'trydecrypt', 'aes_encrypt_mysql', 'aes_decrypt_mysql'].includes(name)) {
    for (let index = 1; index < args.length; index += 1) hide(index);
  } else if (name === 'remote' || name === 'remotesecure') {
    if (args.length >= 5) hide(4);
    else if (args.length === 4 && literalString(args[1])?.includes('.')) hide(3);
  } else if (['mysql', 'postgresql', 'mongodb'].includes(name)) {
    if (args.length >= 5) hide(4);
  } else if (['s3', 's3cluster', 'gcs', 'cosn', 'oss', 'azureblobstorage'].includes(name)) {
    const offset = name === 's3cluster' ? 1 : 0;
    if (args.length >= offset + 3) hide(offset + 2);
    redactUrl(args, offset, true);
  } else if (name === 'url') {
    redactUrl(args, 0, false);
  }
  return result;
}

function literalString(value: unknown): string | undefined {
  if (value === null || typeof value !== 'object') return undefined;
  const node = value as Record<string, unknown>;
  return node.type === 'Literal' && node.value_type === 'String' && typeof node.value === 'string' ? node.value : undefined;
}

function redactUrl(args: unknown[], index: number, hideUser: boolean): void {
  const value = literalString(args[index]);
  if (value === undefined) return;
  const masked = value.replace(/(https?:\/\/)([^/@\s]+)@/gi, (match, scheme: string, credentials: string) => {
    const separator = credentials.indexOf(':');
    return separator < 0 ? match : `${scheme}${hideUser ? '[HIDDEN]' : credentials.slice(0, separator) + ':[HIDDEN]'}@`;
  }).replace(/([?&](?:password|secret|token|access_key|x-amz-signature|x-amz-credential)=)[^&#]*/gi, '$1[HIDDEN]');
  if (masked !== value) args[index] = { ...(args[index] as Record<string, unknown>), value: masked };
}
