# ClickHouse TypeScript - Run analytical SQL on files and MergeTree tables

Run ClickHouse SQL over local files and MergeTree tables in Node.js. The TypeScript engine stores tables on disk and serves queries over HTTP or the ClickHouse Native TCP protocol.

Node.js 22.15+ · [`clickhouse-typescript` on npm](https://www.npmjs.com/package/clickhouse-typescript) · [Quick start](#quick-start) · [Install from source](#install-from-source) · [CLI](#command-line) · [Features](https://github.com/Lakehouse-Typescript/clickhouse-typescript/blob/main/FEATURES.md) · [Guide](https://github.com/Lakehouse-Typescript/clickhouse-typescript/blob/main/GUIDE.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE)

## Quick start

Sum the integers from 0 to 9 over HTTP, then request the first three rows as JSON. Start the server from the repository root in the first terminal.

```sh
npm ci
npm run build
npm start
```

In a second terminal, send a SQL query over HTTP. `numbers(10)` generates the integers 0–9.

```sh
curl --fail --show-error --data-binary 'SELECT sum(number) FROM numbers(10)' http://127.0.0.1:8123/
```

The sum is `45`. Use port `8123` for HTTP and port `9000` for the Native TCP protocol. See [Development](https://github.com/Lakehouse-Typescript/clickhouse-typescript/blob/main/GUIDE.md#development) for the port and data directory settings.

To see the first three numbers, add `LIMIT 3` and choose `JSONEachRow`. You’ll get one JSON object per line, with `number` set to `0`, `1` and `2` in order.

```sh
curl --fail --show-error --data-binary \
  'SELECT number FROM numbers(10) ORDER BY number LIMIT 3 FORMAT JSONEachRow' \
  http://127.0.0.1:8123/
```

## Explore the engine

- [Create a MergeTree table](https://github.com/Lakehouse-Typescript/clickhouse-typescript/blob/main/GUIDE.md#standalone-mergetree-tables) and inspect how rows are stored.
- [Set query budgets](https://github.com/Lakehouse-Typescript/clickhouse-typescript/blob/main/GUIDE.md#choose-a-budget-for-each-operation) for time, rows and bytes.
- [Handle a streamed result](https://github.com/Lakehouse-Typescript/clickhouse-typescript/blob/main/GUIDE.md#handle-an-execution-result) and process its final batch.

## Command line

Run `npm start -- --help` after building to check the server settings. Use `npm start -- --version` to identify the build. The [ledger example](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs/blob/main/docs/guides/ledger-search.md) passes a ClickHouse export to Doris and Lance for two different searches.

[SQL and server guide](https://github.com/Lakehouse-Typescript/clickhouse-typescript/blob/main/GUIDE.md) · [Third-party licenses](https://github.com/Lakehouse-Typescript/clickhouse-typescript/blob/main/GUIDE.md#third-party-code)

## Install from source

From the repository root, build the package and try it in a temporary project.

```sh
npm install
app=$(mktemp -d)
npm pack --silent --pack-destination "$app"
npm --prefix "$app" install "$app"/*.tgz
(cd "$app" && node --input-type=module -e "import { parseStatement } from 'clickhouse-typescript'; console.log(parseStatement('SELECT 1').kind)")
```

The parser identifies the query as a `select` statement.
