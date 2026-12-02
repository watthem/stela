// Split a stream on "\n" only. node:readline also breaks on \r, U+2028 and U+2029, which
// JSON.stringify leaves raw inside strings, so NDJSON read through it can cut a record in two.
export async function* lines(stream) {
  let buf = '';
  stream.setEncoding('utf8');
  for await (const chunk of stream) {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) { yield buf.slice(0, i).replace(/\r$/, ''); buf = buf.slice(i + 1); }
  }
  if (buf) yield buf;
}
