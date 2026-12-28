# ClickHouse TypeScript — Analytical SQL and MergeTree storage

Run ClickHouse SQL in Node.js with a TypeScript database engine. Store tables on disk with MergeTree, query local files and serve results over HTTP or the ClickHouse Native TCP protocol.

Node.js 22.15+ · [`clickhouse-typescript` on npm](https://www.npmjs.com/package/clickhouse-typescript) · [Quick start](#quick-start) · [Features](https://github.com/Lakehouse-Typescript/clickhouse-typescript/blob/main/FEATURES.md) · [Guide](https://github.com/Lakehouse-Typescript/clickhouse-typescript/blob/main/GUIDE.md) · [Ecosystem](https://github.com/Lakehouse-Typescript/lakehouse-ecosystem-docs) · [Apache 2.0](LICENSE)

## Quick start

From the checkout, build the engine and start the local server.

```sh
npm ci
npm run build
npm start
```

In a second terminal, sum the integers from 0 through 9 over HTTP.

```sh
curl --fail --show-error --data-binary 'SELECT sum(number) FROM numbers(10)' http://127.0.0.1:8123/
```

The result is `45`. Use HTTP port `8123` for the curl examples and Native TCP
port `9000` for clients that speak the ClickHouse Native protocol. See [Development](https://github.com/Lakehouse-Typescript/clickhouse-typescript/blob/main/GUIDE.md#development) for the port and data directory settings.

To inspect individual rows, ask the server for a bounded result in
`JSONEachRow` format. This prints three lines with `number` values 0, 1 and 2.

```sh
curl --fail --show-error --data-binary \
  'SELECT number FROM numbers(10) ORDER BY number LIMIT 3 FORMAT JSONEachRow' \
  http://127.0.0.1:8123/
```

## Explore the engine

- [Create a MergeTree table](https://github.com/Lakehouse-Typescript/clickhouse-typescript/blob/main/GUIDE.md#standalone-mergetree-tables) and inspect how rows are stored.
- [Set query budgets](https://github.com/Lakehouse-Typescript/clickhouse-typescript/blob/main/GUIDE.md#choose-a-budget-for-each-operation) for time, rows and bytes.
- [Handle a streamed result](https://github.com/Lakehouse-Typescript/clickhouse-typescript/blob/main/GUIDE.md#handle-an-execution-result) and process its final batch.

[SQL and server guide](https://github.com/Lakehouse-Typescript/clickhouse-typescript/blob/main/GUIDE.md) · [Third-party licenses](https://github.com/Lakehouse-Typescript/clickhouse-typescript/blob/main/GUIDE.md#third-party-code)
