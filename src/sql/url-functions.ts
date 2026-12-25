import { readFileSync } from 'node:fs';
import { ClickHouseError } from '../error-definitions.js';
import { decodeByteString } from '../storage/byte-string.js';
import { cityHash64 } from '../storage/cityhash.js';
import { parseIPv6Address } from '../storage/address-types.js';

const aliases: Readonly<Record<string, string>> = {
  url_decode: 'decodeurlformcomponent', url_encode: 'encodeurlformcomponent',
  url_extract_host: 'domainrfc', url_extract_protocol: 'protocol',
};

const functions = new Set([
  'domain', 'domainrfc', 'domainwithoutwww', 'domainwithoutwwwrfc', 'protocol',
  'port', 'portrfc', 'path', 'pathfull', 'querystring', 'querystringandfragment', 'fragment', 'netloc',
  'cutfragment', 'cutquerystring', 'cutquerystringandfragment', 'cutwww', 'cuturlparameter', 'basename',
  'decodeurlcomponent', 'decodeurlformcomponent', 'encodeurlcomponent', 'encodeurlformcomponent',
  'extracturlparameter', 'extracturlparameternames', 'extracturlparameters', 'urlhierarchy', 'urlpathhierarchy', 'urlhash',
  'topleveldomain', 'topleveldomainrfc', 'firstsignificantsubdomain', 'firstsignificantsubdomainrfc',
  'firstsignificantsubdomaincustom', 'firstsignificantsubdomaincustomrfc',
  'cuttofirstsignificantsubdomain', 'cuttofirstsignificantsubdomainrfc',
  'cuttofirstsignificantsubdomainwithwww', 'cuttofirstsignificantsubdomainwithwwwrfc',
  'cuttofirstsignificantsubdomaincustom', 'cuttofirstsignificantsubdomaincustomrfc',
  'cuttofirstsignificantsubdomaincustomwithwww', 'cuttofirstsignificantsubdomaincustomwithwwwrfc',
]);

type DomainRule = 'regular' | 'any' | 'exclude';
export type TopLevelDomainLists = ReadonlyMap<string, ReadonlyMap<string, DomainRule>>;

export function compileTopLevelDomainLists(lists: Readonly<Record<string, readonly string[]>>): TopLevelDomainLists {
  const result = new Map<string, ReadonlyMap<string, DomainRule>>();
  for (const [name, lines] of Object.entries(lists)) {
    const rules = new Map<string, DomainRule>();
    for (let line of lines) {
      if (line.startsWith('//')) continue;
      line = line.replace(/[ \t\r\n\v\f]+$/, '');
      if (line === '') continue;
      const type: DomainRule = line.startsWith('*.') ? 'any' : line.startsWith('!') ? 'exclude' : 'regular';
      if (type === 'any') line = line.slice(2);
      else if (type === 'exclude') line = line.slice(1);
      const key = Buffer.from(line).toString('latin1');
      if (!rules.has(key)) rules.set(key, type);
    }
    result.set(name, rules);
  }
  return result;
}

let defaultSuffixes: ReadonlySet<string> | undefined;
function hasDefaultSuffix(suffix: string): boolean {
  if (defaultSuffixes === undefined) {
    const lines = readFileSync(new URL('./public-suffixes.txt', import.meta.url), 'utf8').split('\n');
    defaultSuffixes = new Set(lines.filter((line) => line !== '' && !line.startsWith('//'))
      .map((line) => Buffer.from(line).toString('latin1')));
  }
  return defaultSuffixes.has(suffix);
}

export function urlFunctionName(name: string): string {
  return aliases[name] ?? name;
}

export function isUrlFunction(name: string): boolean {
  return functions.has(urlFunctionName(name));
}

function alpha(c: string): boolean { return /^[A-Za-z]$/.test(c); }
function alphanumeric(c: string): boolean { return /^[A-Za-z0-9]$/.test(c); }
function schemeCharacter(c: string): boolean { return alphanumeric(c) || '+-.'.includes(c); }

function schemeLength(s: string): number {
  if (!alpha(s[0] ?? '')) return 0;
  let i = 1;
  while (i < s.length && schemeCharacter(s[i]!)) i++;
  return i;
}

function authorityStart(s: string, rfc: boolean, netloc = false): number {
  if (s.startsWith('//') && (!netloc || s.length > 2)) return 2;
  if (rfc && !alpha(s[0] ?? '')) return 0;
  const limit = Math.min(s.length, 16);
  const restricted = rfc ? ' \t<>%{}|\\^~];=&' : ' \t<>%{}|\\^~[];=&';
  let i = 1;
  for (; i < limit; i++) {
    const c = s[i]!;
    if (schemeCharacter(c)) continue;
    if (restricted.includes(c)) return -1;
    break;
  }
  return i + 2 < limit && s.slice(i, i + 3) === '://' ? i + 3 : 0;
}

interface Host { readonly start: number; readonly end: number; }

function checkedHost(s: string, end: number, dot: number, start: number): Host | undefined {
  if (dot < 0 || start >= end || end - dot === 1 || s[start] === '.' ||
      ':/?#'.includes(s[dot + 1] ?? '\0')) return undefined;
  return { start, end };
}

function hostOf(s: string, rfc: boolean): Host | undefined {
  if (s.length < (rfc ? 2 : 1)) return undefined;
  let i = authorityStart(s, rfc);
  if (i < 0) return undefined;
  let start = i;
  let dot = -1;
  if (!rfc) {
    for (; i < s.length; i++) {
      const c = s[i]!;
      if (c === '.') dot = i;
      else if (':/?#'.includes(c)) return checkedHost(s, i, dot, start);
      else if (c === '@') start = i + 1;
      else if (' \t<>%{}|\\^~[];=&'.includes(c)) return undefined;
    }
    return checkedHost(s, i, dot, start);
  }

  let open = s[i] === '[';
  if (open) start = ++i;
  let close = -1;
  let colon = -1;
  let subDelimiters = false;
  let at = false;
  let terminatorAfterColon = false;
  for (; i < s.length; i++) {
    const c = s[i]!;
    if (c === '.') {
      if (!open && colon < 0) dot = i;
    } else if (c === ':') {
      if (!open && colon < 0) colon = i;
    } else if ('/?#'.includes(c)) break;
    else if (c === '@') {
      if (open || close >= 0 || terminatorAfterColon || at) return undefined;
      subDelimiters = false;
      at = true;
      start = i + 1;
      colon = dot = -1;
      if (s[i + 1] === '[') { open = true; start = i + 2; i++; }
    } else if (';=&~%'.includes(c)) {
      if (!open) subDelimiters = true;
    } else if (c === ']' && open) {
      if (i + 1 < s.length && !':/?#'.includes(s[i + 1]!)) return undefined;
      close = i;
      open = false;
    } else if (' \t<>{}|\\^[]'.includes(c)) {
      if (colon < 0) return undefined;
      terminatorAfterColon = true;
    }
  }
  if (subDelimiters) return undefined;
  if (close >= 0) {
    const literal = s.slice(start, close);
    const future = /^[vV][0-9a-fA-F]+\.[A-Za-z0-9._~!$&'()*+,;=:-]+$/.test(literal);
    if (!future && parseIPv6Address(literal) === undefined) return undefined;
    return { start, end: close };
  }
  return checkedHost(s, colon < 0 ? i : colon, dot, start);
}

function netloc(s: string): string {
  let i = authorityStart(s, false, true);
  if (i < 0) return '';
  const start = i;
  let identified = false;
  let hostEnd = s.length;
  let question = s.length;
  let slash = s.length;
  for (; i < s.length; i++) {
    const c = s[i]!;
    if (c === '/' || c === '?') {
      if (identified) return s.slice(start, i);
      if (c === '/') slash = i;
      else question = i;
    } else if (c === '#') return s.slice(start, i);
    else if (c === '@') { identified = true; hostEnd = s.length; }
    else if (';=&~%'.includes(c) && !identified) hostEnd = i;
    else if (';=&~% \t<>{}|\\^[]'.includes(c)) return s.slice(start, Math.min(i, question, slash));
  }
  return identified ? s.slice(start) : s.slice(start, Math.min(i, question, slash, hostEnd));
}

function firstOf(s: string, chars: string, from = 0): number {
  for (let i = from; i < s.length; i++) if (chars.includes(s[i]!)) return i;
  return s.length;
}

function codeComponent(s: string, encode: boolean, form: boolean): string {
  if (encode) {
    let result = '';
    for (const c of s) {
      if (alphanumeric(c) || '-_.~'.includes(c)) result += c;
      else if (c === ' ' && form) result += '+';
      else result += '%' + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0');
    }
    return result;
  }
  let result = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (c === '+' && form) result += ' ';
    else if (c === '%') {
      const hex = s.slice(i + 1, i + 3);
      if (/^[0-9a-fA-F]{2}$/.test(hex)) result += String.fromCharCode(parseInt(hex, 16));
      else result += '%' + hex;
      i += hex.length;
    } else result += c;
  }
  return result;
}

function parameterCut(s: string, patterns: readonly string[]): string {
  const start = firstOf(s, '?#');
  if (start === s.length) return s;
  const cuts: [number, number][] = [];
  for (const pattern of patterns) {
    const needle = pattern + '=';
    let i = start + 1;
    while (i < s.length) {
      const pos = s.indexOf(needle, i);
      if (pos < 0) break;
      const previous = s[pos - 1];
      if (previous !== '?' && previous !== '#' && previous !== '&') { i = pos + needle.length; continue; }
      let end = firstOf(s, '&#', pos + needle.length);
      let begin = pos;
      if (s[end] === '&') end++;
      else if (previous === '&') begin--;
      cuts.push([begin, end]);
      break;
    }
  }
  cuts.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let result = '';
  let previous = 0;
  for (const [begin, end] of cuts) { result += s.slice(previous, Math.max(previous, begin)); previous = Math.max(previous, end); }
  return result + s.slice(previous);
}

function parameters(s: string, names: boolean): string[] {
  const result: string[] = [];
  let pos = firstOf(s, '?#');
  if (pos + 1 >= s.length) return result;
  pos++;
  while (pos < s.length) {
    let begin = pos;
    let end: number;
    while (true) {
      begin = pos;
      end = firstOf(s, '=&?#', pos);
      if (end === s.length) return result;
      if (s[end] !== '?') break;
      pos = end + 1;
    }
    if (names) {
      result.push(s.slice(begin, end));
      pos = end;
      pos = firstOf(s, '&#', pos);
      if (pos + 1 >= s.length) break;
      pos++;
    } else {
      if (s[end] === '&' || s[end] === '#') { result.push(s.slice(begin, end)); pos = end + 1; }
      else if (end + 1 >= s.length) { result.push(s.slice(begin)); break; }
      else {
        pos = firstOf(s, '&#', end + 1);
        result.push(s.slice(begin, pos));
        if (pos === s.length) break;
        pos++;
      }
    }
  }
  return result;
}

function hierarchy(s: string, pathOnly: boolean): string[] {
  if (s.length === 0) return [];
  let i = 0;
  while (i < s.length && /[a-z0-9]/.test(s[i]!)) i++;
  if (i === 0 || i + 3 >= s.length || s.slice(i, i + 3) !== '://') return pathOnly ? [] : [s];
  i = firstOf(s, '/?#', i + 3);
  const pathStart = i;
  if (i < s.length) i++;
  const result = pathOnly ? [] : [s.slice(0, i)];
  while (i < s.length) {
    while (i < s.length && '/?#'.includes(s[i]!)) i++;
    if (i === s.length) break;
    i = firstOf(s, '/?#', i);
    if (i < s.length) i++;
    result.push(s.slice(pathOnly ? pathStart : 0, i));
  }
  return result;
}

function hashUrl(s: string, level?: bigint): bigint {
  if (level !== undefined) {
    let i = 0;
    while (i < s.length && /[a-z0-9]/.test(s[i]!)) i++;
    if (i === 0 || i + 3 >= s.length || s.slice(i, i + 3) !== '://') {
      if (level !== 0n) s = '';
    } else {
      i = firstOf(s, '/?#', i + 3);
      if (i < s.length) i++;
      let current = 0n;
      while (current < level && i < s.length) {
        while (i < s.length && '/?#'.includes(s[i]!)) i++;
        if (i === s.length) break;
        i = firstOf(s, '/?#', i);
        if (i < s.length) i++;
        current++;
      }
      s = current === level ? s.slice(0, i) : '';
    }
  }
  if (s.length > 0 && '/?#'.includes(s[s.length - 1]!)) s = s.slice(0, -1);
  return cityHash64(Buffer.from(s, 'latin1'));
}

function significantDomain(s: string, name: string, rules?: ReadonlyMap<string, DomainRule>): string {
  const rfc = name.endsWith('rfc');
  const h = hostOf(s, rfc);
  if (h === undefined || rfc && s[h.start - 1] === '[' && s[h.end] === ']') return '';
  let domain = s.slice(h.start, h.end);
  if (!name.startsWith('topleveldomain') && !name.includes('withwww') && domain.length > 4 && domain.startsWith('www.')) {
    domain = domain.slice(4);
    if (domain[0] === '.') return '';
  }
  if (domain.endsWith('.')) domain = domain.slice(0, -1);
  if (name.startsWith('topleveldomain')) {
    const dot = domain.lastIndexOf('.');
    return dot < 0 || /[0-9]/.test(domain[dot + 1] ?? '') ? '' : domain.slice(dot + 1);
  }

  const cut = name.startsWith('cutto');
  let start = 0;
  let end = domain.length;
  const dots: number[] = [];
  for (let i = 0; i < domain.length; i++) if (domain[i] === '.') dots.push(i);
  if (rules === undefined || !cut) {
    if (dots.length === 1) end = dots[0]!;
    else if (dots.length > 1) {
      const last = dots[dots.length - 1]!;
      const previous = dots[dots.length - 2]!;
      const suffix = domain.slice(previous + 1);
      if (rules === undefined ? hasDefaultSuffix(suffix) : rules.has(suffix)) {
        start = (dots[dots.length - 3] ?? -1) + 1;
        end = previous;
      } else { start = previous + 1; end = last; }
    }
  } else {
    let previous = -1;
    let older: number | undefined;
    let excluded = '';
    let matched = false;
    for (const dot of dots) {
      const suffix = domain.slice(dot + 1);
      const rule = rules.get(suffix);
      if (rule === 'regular' || rule === 'any') {
        start = rule === 'any' && older !== undefined && excluded !== domain.slice(previous + 1) ? older + 1 : previous + 1;
        end = domain.length;
        matched = true;
        break;
      }
      if (rule === 'exclude') excluded = suffix;
      older = previous;
      previous = dot;
    }
    if (!matched && previous >= 0) {
      start = (older ?? -1) + 1;
      end = previous;
    }
  }
  return end === start ? '' : domain.slice(start, cut ? domain.length : end);
}

export function evaluateUrlFunction(
  name: string, input: Uint8Array, argument?: number | bigint | Uint8Array | readonly Uint8Array[],
  lists?: TopLevelDomainLists,
): unknown {
  name = urlFunctionName(name);
  const s = Buffer.from(input).toString('latin1');
  const decode = (value: string): string | Buffer => decodeByteString(Buffer.from(value, 'latin1'));
  const host = (): Host | undefined => hostOf(s, name.endsWith('rfc'));
  if (name === 'urlhash') {
    const level = typeof argument === 'number' || typeof argument === 'bigint' ? BigInt.asUintN(64, BigInt(argument)) : undefined;
    return hashUrl(s, level);
  }
  if (name.startsWith('topleveldomain') || name.startsWith('firstsignificantsubdomain') || name.startsWith('cuttofirstsignificantsubdomain')) {
    let rules: ReadonlyMap<string, DomainRule> | undefined;
    if (name.includes('custom')) {
      const listName = Buffer.from(argument as Uint8Array).toString('utf8');
      rules = lists?.get(listName);
      if (rules === undefined) throw new ClickHouseError('TLD_LIST_NOT_FOUND', `TLD list ${listName} does not exist`);
    }
    return decode(significantDomain(s, name, rules));
  }
  switch (name) {
    case 'domain': case 'domainrfc': case 'domainwithoutwww': case 'domainwithoutwwwrfc': {
      const h = host();
      if (h === undefined) return '';
      let value = s.slice(h.start, h.end);
      if (name.startsWith('domainwithoutwww') && value.length > 4 && value.startsWith('www.')) {
        value = value.slice(4);
        if (value[0] === '.') return '';
      }
      return decode(value);
    }
    case 'port': case 'portrfc': {
      const fallback = typeof argument === 'number' ? argument : 0;
      const h = host();
      if (h === undefined) return fallback;
      let i = h.end;
      if (name === 'portrfc' && s[i] === ']') i++;
      if (s[i++] !== ':') return fallback;
      let value = 0;
      let digits = 0;
      while (i < s.length && !'/?#'.includes(s[i]!)) {
        const c = s.charCodeAt(i++) - 48;
        if (c < 0 || c > 9 || (value = value * 10 + c) > 65535) return fallback;
        digits++;
      }
      return digits ? value : fallback;
    }
    case 'protocol': {
      const n = schemeLength(s);
      return n && s.length - n >= 4 && s[n] === ':' ? decode(s.slice(0, n)) : '';
    }
    case 'path': case 'pathfull': {
      let i = s.indexOf('/');
      if (i < 0) return '';
      if (s[i + 1] === '/') i = s.indexOf('/', i + 2);
      if (i < 0) return '';
      return decode(s.slice(i, name === 'pathfull' ? s.length : firstOf(s, '?#', i)));
    }
    case 'querystring': case 'cutquerystring': {
      const i = s.indexOf('?');
      if (i < 0) return name === 'querystring' ? '' : decode(s);
      const end = firstOf(s, '#', i);
      return decode(name === 'querystring' ? s.slice(i + 1, end) : s.slice(0, i) + s.slice(end));
    }
    case 'fragment': case 'cutfragment': {
      const i = s.indexOf('#');
      return decode(name === 'fragment' ? i < 0 ? '' : s.slice(i + 1) : i < 0 ? s : s.slice(0, i));
    }
    case 'querystringandfragment': case 'cutquerystringandfragment': {
      let i = s.indexOf('?');
      if (i < 0) i = s.indexOf('#');
      if (i < 0) return name === 'querystringandfragment' ? '' : decode(s);
      return decode(name === 'querystringandfragment' ? s.slice(i + (s[i] === '?' ? 1 : 0)) : s.slice(0, i));
    }
    case 'netloc': return decode(netloc(s));
    case 'basename': return decode(s.slice(Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\')) + 1));
    case 'cutwww': {
      const slash = s.indexOf('/');
      if (slash < 0 || slash !== 0 && slash !== schemeLength(s) + 1 || s[slash + 1] !== '/') return decode(s);
      if (slash !== 0 && (schemeLength(s) === 0 || s[schemeLength(s)] !== ':' || s.length - schemeLength(s) < 4)) return decode(s);
      let start = slash + 2;
      for (let i = start; i < s.length && !':/?#'.includes(s[i]!); i++) if (s[i] === '@') start = i + 1;
      return decode(start + 4 < s.length && s.slice(start, start + 4) === 'www.' ? s.slice(0, start) + s.slice(start + 4) : s);
    }
    case 'decodeurlcomponent': case 'decodeurlformcomponent': case 'encodeurlcomponent': case 'encodeurlformcomponent':
      return decode(codeComponent(s, name.startsWith('encode'), name.includes('form')));
    case 'extracturlparameter': {
      const needle = Buffer.from(argument as Uint8Array).toString('latin1') + '=';
      const start = firstOf(s, '?#');
      if (start === s.length) return '';
      let i = start + 1;
      while (i < s.length) {
        const pos = s.indexOf(needle, i);
        if (pos < 0) break;
        if ('?#&'.includes(s[pos - 1]!)) return decode(s.slice(pos + needle.length, firstOf(s, '&#', pos + needle.length)));
        i = pos + needle.length;
      }
      return '';
    }
    case 'cuturlparameter': {
      const patterns = Array.isArray(argument) ? argument : [argument as Uint8Array];
      return decode(parameterCut(s, patterns.map((p: Uint8Array) => Buffer.from(p).toString('latin1'))));
    }
    case 'extracturlparameternames': case 'extracturlparameters':
      return parameters(s, name === 'extracturlparameternames').map(decode);
    case 'urlhierarchy': case 'urlpathhierarchy': return hierarchy(s, name === 'urlpathhierarchy').map(decode);
  }
  throw new Error('Unknown URL function ' + name);
}
