import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const vendor = join(root, 'vendor/special-math');
const output = join(root, 'src/sql/special-math.wasm');

if (process.argv[2] === 'copy') {
  copyFileSync(output, join(root, 'dist/sql/special-math.wasm'));
} else if (process.argv[2] === 'build') {
  const sdk = process.env.WASI_SDK_PATH;
  if (!sdk) throw new Error('Set WASI_SDK_PATH to the WASI SDK directory');
  const clang = join(sdk, 'bin/clang');
  const clangxx = join(sdk, 'bin/clang++');
  const temporary = mkdtempSync(join(tmpdir(), 'clickhouse-special-math-'));
  const common = ['-O2', '-ffp-contract=off', '-Wno-ignored-pragmas'];
  const compile = (compiler, flags, source, name) => {
    const object = join(temporary, name + '.o');
    execFileSync(compiler, [...common, ...flags, '-c', join(vendor, source), '-o', object], { stdio: 'inherit' });
    return object;
  };
  try {
    const objects = [
      compile(clang, [], 'core-math/erf.c', 'erf'),
      compile(clang, [], 'core-math/erfc.c', 'erfc'),
      compile(clang, ['-DFE_UNDERFLOW=0'], 'core-math/tgamma.c', 'tgamma'),
      compile(clang, ['-Dlgamma_r=cr_lgamma', '-Dlog=ch_log', '-Dsin=ch_sin'], 'lgamma.c', 'lgamma'),
      compile(clang, [], 'bridge.c', 'bridge'),
      compile(clangxx, [
        '-std=c++20', '-fno-exceptions', '-fno-rtti', '-DLIBC_NAMESPACE=__llvm_libc',
        '-DLIBC_TARGET_CPU_HAS_FMA', '-DLIBC_TARGET_CPU_HAS_FMA_DOUBLE', '-DLIBC_MATH_HAS_NO_EXCEPT',
        '-DLIBC_MATH_HAS_NO_ERRNO', '-DLIBC_MATH_HAS_ASSUME_ROUND_NEAREST_ONLY', '-I', join(vendor, 'llvm'),
      ], 'bridge.cpp', 'llvm'),
    ];
    const module = join(temporary, 'special-math.wasm');
    execFileSync(clang, [
      ...common, '-nostartfiles', '-Wl,--no-entry', '-Wl,--strip-all',
      ...['cr_erf', 'cr_erfc', 'ch_lgamma', 'ch_tgamma'].map((name) => '-Wl,--export=' + name),
      ...objects, '-lm', '-o', module,
    ], { stdio: 'inherit' });
    copyFileSync(module, output);
    chmodSync(output, 0o644);
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
} else {
  throw new Error('Use copy or build');
}
