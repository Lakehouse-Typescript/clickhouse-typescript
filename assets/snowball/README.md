# Snowball stemming algorithms

Each text file has the tables and rules of one algorithm of the [Snowball project](https://snowballstem.org/) in a compact notation, which `src/sql/functions/stemmer.ts` explains and runs. The files were made from the Python stemmers that Snowball 3.1.1 generates. The Danish, English, Estonian, Finnish, German, Italian, Lithuanian and Norwegian rules were changed to give the results of the older version in ClickHouse 26.10.

The algorithms are distributed under the accompanying BSD license.
