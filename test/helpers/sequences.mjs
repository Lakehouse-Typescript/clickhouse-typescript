/** Runs statements one after the other in a database of their own. An answer is the text, or the code of an error. */
export async function runSequence(server, database, statements) {
  const send = async (statement, useDatabase = true) => {
    const url = new URL(server);
    url.searchParams.set('default_format', 'TabSeparatedWithNamesAndTypes');
    url.searchParams.set('session_timezone', 'UTC');
    url.searchParams.set('session_id', database);
    if (useDatabase) url.searchParams.set('database', database);
    const response = await fetch(url, { method: 'POST', body: statement });
    const text = await response.text();
    return response.ok ? text : Number(/^Code: (\d+)/.exec(text)?.[1]);
  };
  await send(`CREATE DATABASE ${database}`, false);
  try {
    const answers = [];
    for (const statement of statements) answers.push([statement, await send(statement)]);
    return answers;
  } finally {
    await send(`DROP DATABASE ${database}`, false);
  }
}
