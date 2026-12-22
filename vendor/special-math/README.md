# Special mathematics

The bundled WebAssembly module provides the Float64 implementations of `erf`,
`erfc`, `lgamma`, and `tgamma`. The TypeScript SQL layer handles argument types,
nullable values, and function names.

The sources combine [CORE-MATH](https://github.com/lntue/core-math/tree/e0a3599597503f2af90311c82e2ca92dc06c789a),
[LLVM libc](https://github.com/llvm/llvm-project/tree/68cfe8c439c0db14c04dc79a8773e10033e7101f/libc),
and an adaptation of [musl's logarithmic gamma](https://github.com/emscripten-core/emscripten/blob/0d3a560d7c1d65d0739517bbef5f28ad4398fae1/system/lib/libc/musl/src/math/lgamma_r.c).
The logarithmic gamma implementation uses the sine of the rounded product to
match the reference calculation. The LLVM headers are the dependencies of the
two functions used by the bridge.

To regenerate the module with WASI SDK 35, set `WASI_SDK_PATH` to the SDK
directory and run

```sh
npm run build:special-math
npm run build
```

The upstream licenses and copyright notices are in [licenses](licenses/).
