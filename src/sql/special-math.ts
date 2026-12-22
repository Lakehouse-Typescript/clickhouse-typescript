import { readFileSync } from 'node:fs';

export type SpecialMathFunction = 'erf' | 'erfc' | 'lgamma' | 'tgamma';

type SpecialMathExports = Record<SpecialMathFunction, (value: number) => number>;

let functions: SpecialMathExports | undefined;

export function specialMath(name: SpecialMathFunction, value: number): number {
  if (functions === undefined) {
    const bytes = readFileSync(new URL('./special-math.wasm', import.meta.url));
    const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes));
    const exports = instance.exports as Record<string, WebAssembly.ExportValue>;
    functions = {
      erf: exports.cr_erf as SpecialMathExports['erf'],
      erfc: exports.cr_erfc as SpecialMathExports['erfc'],
      lgamma: exports.ch_lgamma as SpecialMathExports['lgamma'],
      tgamma: exports.ch_tgamma as SpecialMathExports['tgamma'],
    };
  }
  return functions[name](value);
}
