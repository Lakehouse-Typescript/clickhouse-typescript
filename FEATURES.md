# ClickHouse TypeScript features

[Project overview](README.md) · [Quick start](README.md#quick-start) · [CLI](README.md#command-line) · [Guide](GUIDE.md)

## Store analytical data

- Store recurring data in MergeTree tables and query it alongside local files.
- Manage users, roles and access to stored data.

## Run and inspect SQL

- Execute analytical queries from TypeScript, over HTTP or through the native TCP protocol.
- [Transfer Arrow batches over HTTP](GUIDE.md#transfer-arrow-batches-over-http) with `FORMAT Arrow` for IPC files and `FORMAT ArrowStream` for streams.
- Inspect parsed SQL and analyzed query trees with `EXPLAIN`.

## Control result delivery

- Set a budget for each operation and consume large results in parts.
- Distinguish commands, buffered rows and final streamed batches through the result kind.

[Quick start](README.md#quick-start) · [Choose a budget for each operation](GUIDE.md#choose-a-budget-for-each-operation) · [Handle an execution result](GUIDE.md#handle-an-execution-result) · [Local file tables](GUIDE.md#local-file-tables)
