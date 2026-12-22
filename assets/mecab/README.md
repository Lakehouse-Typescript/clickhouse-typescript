# MeCab character tables

The Brotli file contains the little-endian CP932, EUC-JP, and EUC-JP supplementary
character tables from [MeCab's pinned source](https://github.com/taku910/mecab/blob/61b90ba6e669dc2d7d533d4a80d206f3b31d52b1/mecab/src/ucstable.h).
The tables are covered by [LICENSE](LICENSE).

The decompressed SHA-256 is
d5f55d232d4ac65704db6c32b62dd2e3b810591fbf30f16097d8af4565b5fa6d.

To reproduce the file, run node scripts/mecab-charset.mjs /path/to/ucstable.h
from the repository root.
