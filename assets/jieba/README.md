# Jieba data

The dictionary comes from [Jieba-CPP at 6b1d177](https://github.com/amosbird/Jieba-CPP/tree/6b1d1776f0c09a17a6fd4d2e1efcb876f1bf7834), the revision used by ClickHouse 26.10. The dictionary is Brotli-compressed locally. Its decompressed bytes match the upstream dictionary. The compressed HMM emission table contains the same values as that revision’s model. The dictionary and model are distributed under the accompanying MIT license.

The SHA-256 checksums are

- dict_le.dat.br: 222876ca0fddd988873d7ef74bbb36d648942a54a7ae9fa5b1e224d754f55742
- hmm_emit_le.dat.zst: 4e7d6cecafc96af2054e20da183897ceae781a19d6daa0d3bf2e9d0e9bfb57ed
