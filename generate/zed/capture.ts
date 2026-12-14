// Stands in for json-language-server inside a throwaway Zed profile. Zed tells the server which
// `zed://schemas/…` URL applies to which file and serves each one on request; this saves them.
// Zed starts it with the node that runs the generator, so it needs no build step.
import fs from 'node:fs';
import path from 'node:path';
import { createMessageConnection, StreamMessageReader, StreamMessageWriter } from 'vscode-jsonrpc/node';

const out = process.env.SCHEMA_OUTPUT as string;
const seen = new Set<string>();
let waiting = 0;
const log = (message: string) => fs.appendFileSync(path.join(out, 'capture.log'), `${message}\n`);
const connection = createMessageConnection(
  new StreamMessageReader(process.stdin),
  new StreamMessageWriter(process.stdout),
);

// Saves one schema, then every schema it names. `idle` appears once none is left to fetch.
async function fetchSchema(url: string): Promise<void> {
  seen.add(url);
  waiting++;
  try {
    const result: unknown = await connection.sendRequest('vscode/content', url);
    const schema = typeof result === 'string' ? JSON.parse(result) : result;
    fs.writeFileSync(path.join(out, `${encodeURIComponent(url)}.json`), JSON.stringify(schema));
    log(`saved ${url}`);
    scan(schema);
  } catch (error) {
    log(`failed ${url} ${(error as Error).message}`);
  }
  if (!--waiting) fs.writeFileSync(path.join(out, 'idle'), '');
}

// Fetches the schema URLs anywhere in a message.
function scan(value: unknown): void {
  if (typeof value === 'string') {
    if (value.startsWith('zed://schemas/') && !seen.has(value)) void fetchSchema(value);
  } else if (value && typeof value === 'object') Object.values(value).forEach(scan);
}

connection.onRequest((method: string, params: unknown) => {
  scan(params);
  return method === 'initialize' ? { capabilities: {} } : null;
});
connection.onNotification((_method: string, params: unknown) => scan(params));
connection.listen();
