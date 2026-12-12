// Stands in for json-language-server inside a throwaway Zed profile. Zed tells the server which
// `zed://schemas/…` URL applies to which file and serves each one on request; this saves them.
const fs = require('node:fs');
const path = require('node:path');
const { createMessageConnection, StreamMessageReader, StreamMessageWriter } = require('vscode-jsonrpc/node');

const out = process.env.SCHEMA_OUTPUT;
const seen = new Set();
let waiting = 0;
const log = message => fs.appendFileSync(path.join(out, 'capture.log'), `${message}\n`);
const connection = createMessageConnection(
  new StreamMessageReader(process.stdin),
  new StreamMessageWriter(process.stdout),
);

async function fetchSchema(url) {
  seen.add(url);
  waiting++;
  try {
    const result = await connection.sendRequest('vscode/content', url);
    const schema = typeof result === 'string' ? JSON.parse(result) : result;
    fs.writeFileSync(path.join(out, `${encodeURIComponent(url)}.json`), JSON.stringify(schema));
    log(`saved ${url}`);
    scan(schema);
  } catch (error) {
    log(`failed ${url} ${error.message}`);
  }
  if (!--waiting) fs.writeFileSync(path.join(out, 'idle'), '');
}
function scan(value) {
  if (typeof value === 'string') {
    if (value.startsWith('zed://schemas/') && !seen.has(value)) fetchSchema(value);
  } else if (value && typeof value === 'object') Object.values(value).forEach(scan);
}
connection.onRequest((method, params) => {
  scan(params);
  return method === 'initialize' ? { capabilities: {} } : null;
});
connection.onNotification((_method, params) => scan(params));
connection.listen();
