/** A small page to run queries in a browser, like the one that ClickHouse serves at /play. */
export const PLAY_PAGE = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>ClickHouse Query</title>
<style>
:root { color-scheme: light dark; --line: #8886; --accent: #c90; }
* { box-sizing: border-box; }
body { margin: 0; padding: 1rem; font: 15px/1.5 system-ui, sans-serif; }
.connection { display: flex; flex-wrap: wrap; gap: .5rem; margin-bottom: .5rem; }
input, textarea, button { font: inherit; padding: .4rem .6rem; border: 1px solid var(--line); border-radius: .3rem; }
textarea { width: 100%; min-height: 8rem; resize: vertical; font-family: ui-monospace, monospace; }
button { background: var(--accent); color: #000; border: 0; cursor: pointer; }
#status { margin-left: .75rem; }
#error { white-space: pre-wrap; font-family: ui-monospace, monospace; color: #d33; }
.result { overflow-x: auto; margin-top: 1rem; }
table { border-collapse: collapse; font-family: ui-monospace, monospace; font-size: 13px; }
th, td { border: 1px solid var(--line); padding: .25rem .5rem; text-align: left; white-space: pre; vertical-align: top; }
.number { text-align: right; }
.null { opacity: .5; font-style: italic; }
</style>
</head>
<body>
<form id="form">
<div class="connection">
<input id="user" aria-label="User" placeholder="user" value="default" autocomplete="username">
<input id="password" aria-label="Password" placeholder="password" type="password" autocomplete="current-password">
</div>
<textarea id="query" aria-label="Query" spellcheck="false" autofocus>SELECT * FROM system.tables LIMIT 10</textarea>
<p><button type="submit">Run (Ctrl+Enter)</button><span id="status" role="status"></span></p>
</form>
<div id="error" role="alert"></div>
<div class="result"><table id="table"></table></div>
<script>
const element = (id) => document.getElementById(id);
let running;
async function run(event) {
  event?.preventDefault();
  running?.abort();
  const current = running = new AbortController();
  element('error').textContent = '';
  element('table').replaceChildren();
  element('status').textContent = 'Running…';
  const started = performance.now();
  try {
    const response = await fetch('/?default_format=JSONCompact&max_result_rows=10000&result_overflow_mode=break', {
      method: 'POST', body: element('query').value, signal: current.signal,
      headers: { 'X-ClickHouse-User': element('user').value, 'X-ClickHouse-Key': element('password').value },
    });
    const text = await response.text();
    if (current !== running) return;
    const seconds = ((performance.now() - started) / 1000).toFixed(3);
    element('status').textContent = response.ok ? seconds + ' s' : '';
    if (!response.ok) element('error').textContent = text;
    else if (response.headers.get('X-ClickHouse-Format') === 'JSONCompact') show(JSON.parse(text), seconds);
    else if (text !== '') element('table').insertRow().insertCell().textContent = text;
  } catch (error) {
    if (current !== running) return;
    element('status').textContent = '';
    element('error').textContent = String(error);
  }
}
function show(result, seconds) {
  const table = element('table');
  const head = table.createTHead().insertRow();
  for (const { name, type } of result.meta) {
    const cell = document.createElement('th');
    cell.scope = 'col';
    cell.title = type;
    cell.textContent = name;
    head.append(cell);
  }
  const body = table.createTBody();
  for (const values of result.data) {
    const row = body.insertRow();
    values.forEach((value, index) => {
      const cell = row.insertCell();
      if (/^(U?Int|Float|Decimal)/.test(result.meta[index].type)) cell.className = 'number';
      if (value === null) cell.className = 'null';
      cell.textContent = value === null ? 'NULL' : typeof value === 'object' ? JSON.stringify(value) : String(value);
    });
  }
  element('status').textContent = result.rows + ' rows, ' + seconds + ' s';
}
element('form').addEventListener('submit', run);
element('query').addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) run(event);
});
</script>
</body>
</html>
`;
