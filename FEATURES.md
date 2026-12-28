# ClickHouse TypeScript features

[Quick start](README.md#quick-start) · [clickhouse-typescript](README.md)

## Store analytical data

- Create persistent MergeTree tables and query local files alongside them.
- Manage users, roles and access to stored data.

## Run and inspect SQL

- Execute analytical queries from TypeScript, over HTTP or through the native TCP protocol.
- Use `FORMAT Arrow` for IPC files and `FORMAT ArrowStream` for streaming results.
- Inspect parsed SQL and analyzed query trees with `EXPLAIN`.

## Control result delivery

- Set a budget for each operation and consume large results in parts.
- Distinguish commands, buffered rows and final streamed batches through the result kind.

[Quick start](README.md#quick-start) · [Choose a budget for each operation](GUIDE.md#choose-a-budget-for-each-operation) · [Handle an execution result](GUIDE.md#handle-an-execution-result) · [Local file tables](GUIDE.md#local-file-tables)
