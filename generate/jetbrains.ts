// Schemas of a JetBrains IDE, read from its jars without running it: registry keys and advanced settings (which the
// IDE keeps as XML, so these describe them as a JSON object) and the JSON Schemas the IDE ships for its own files.
// IDE_HOME reads an installed IDE instead of downloading the Linux build. Needs `tar` when it downloads.

import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import JSZip from 'jszip';
import { DIALECT, type Schema } from '../lib/emit.ts';
import { type Context, defineGenerator } from '../lib/generator.ts';
import { document, sorted } from '../lib/shape.ts';
import { download } from '../lib/upstream.ts';
import type { Release } from '../lib/versions.ts';
import { type Element, parse } from '../lib/xml.ts';

const FEED = 'https://data.services.jetbrains.com/products/releases';
// Schema files inside the jars, by the name they are published under.
const BUNDLED: Record<string, RegExp> = {
  qodana: /qodana-yaml-schema\.json$/,
  'http-client-env': /http-client\.env-schema\.json$/,
  'http-client-private-env': /http-client\.private\.env-schema\.json$/,
};
// The published table of platform properties: [key, default, description] per row.
const REFERENCE = 'https://www.jetbrains.com/help/pycharm/file-idea-properties.html';

interface FeedEntry {
  build: string;
  // `release`, `rc` or `eap`.
  type: string;
  date: string;
  downloads: { linux: { link: string; checksumLink: string } };
}

// The builds of a product, newest first.
async function feed(code: string): Promise<FeedEntry[]> {
  const list = JSON.parse(await download(`${FEED}?code=${code}&type=eap,rc,release&latest=false`));
  return Object.values<FeedEntry[]>(list)[0];
}

// The lines of a Java properties file as key and value. Continued lines are joined and `\uXXXX` read.
const properties = (text: string): Map<string, string> =>
  new Map(
    text
      .replace(/\\\r?\n\s*/g, '')
      .split(/\r?\n/)
      .filter(line => line && !/^\s*[#!]/.test(line) && line.includes('='))
      .map(line => [
        line.slice(0, line.indexOf('=')).trim(),
        line
          .slice(line.indexOf('=') + 1)
          .trim()
          .replace(/\\u([0-9a-fA-F]{4})/g, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16))),
      ]),
  );

// The attributes of every `<tag …>` in a plugin descriptor, and in the descriptors it carries as CDATA inside
// `<content><module name="…">`.
const elements = (root: Element, tag: string): Record<string, string>[] =>
  root.find([tag, 'module']).flatMap(element => {
    if (element.name === tag) return [element.attributes];
    return element.text.trim().startsWith('<') ? elements(parse(element.text), tag) : [];
  });

// A registry or setting value is text; its default tells what kind. `[a|b*|c]` is a choice, `*` marking the default.
function typed(value: string | undefined): Schema {
  if (value === undefined) return {};
  if (/^(true|false)$/.test(value)) return { type: 'boolean', default: value === 'true' };
  if (/^-?\d{1,15}$/.test(value)) return { type: 'integer', default: Number(value) };
  const choice = value.match(/^\[(.*\|.*)\]$/);
  if (choice) {
    const options = choice[1].split('|');
    const marked = options.find(option => option.endsWith('*'));
    return {
      type: 'string',
      enum: options.map(option => option.replace(/\*$/, '')),
      ...(marked && { default: marked.slice(0, -1) }),
    };
  }
  return { type: 'string', default: value };
}

// What the jars of an IDE hold.
interface Scan {
  // `misc/registry.properties`.
  registry: Map<string, string>;
  // `<registryKey>` and `<advancedSetting>` elements of the plugin descriptors.
  keys: Record<string, string>[];
  settings: Record<string, string>[];
  // The labels of the advanced settings.
  messages: Map<string, string>;
  // The JSON Schemas the IDE ships, by published name.
  bundled: Record<string, Schema>;
  // Classes that carry `@State`, which store the options.
  stateClasses: Set<string>;
}

const byKey = ([a]: [string, unknown], [b]: [string, unknown]) => (a < b ? -1 : 1);

export function convert({
  registry,
  keys,
  settings,
  messages,
}: Pick<Scan, 'registry' | 'keys' | 'settings' | 'messages'>): Record<'registry' | 'advanced-settings', Schema> {
  const object = (title: string, entries: [string, Schema][]) =>
    document({ title, properties: Object.fromEntries(entries.sort(byKey)) });
  const fromFile = [...registry]
    .filter(([key]) => !/\.(description|restartRequired)$/.test(key))
    .map(([key, value]): [string, Schema] => [
      key,
      {
        ...typed(value),
        ...(registry.has(`${key}.description`) && { description: registry.get(`${key}.description`) }),
      },
    ]);
  const fromPlugins = keys.map(({ key, defaultValue, description }): [string, Schema] => [
    key,
    { ...typed(defaultValue), ...(description && { description }) },
  ]);
  const advanced = settings.map(({ id, default: value, enumClass }): [string, Schema] => {
    // An enum's constants are in a class file: only its default name is known here.
    const schema = enumClass ? { type: 'string', default: value } : typed(value);
    const title = messages.get(`advanced.setting.${id}`);
    const description = messages.get(`advanced.setting.${id}.description`);
    return [id, { ...schema, ...(title && { title }), ...(description && { description }) }];
  });
  return {
    registry: object('Registry keys', [...fromFile, ...fromPlugins]),
    'advanced-settings': object('Advanced settings', advanced),
  };
}

// The page's `<head>` is not well-formed (a `</meta>` closing a tag HTML leaves open), and nothing is read from it.
export const reference = (html: string): string[][] =>
  parse(html.slice(Math.max(0, html.indexOf('<body'))), { html: true })
    .find('tr')
    .map(row => row.find('td').map(cell => cell.text.trim()))
    .filter(([key, , description]) => description !== undefined && /^[a-z][\w.]+$/i.test(key));

// idea.properties, from the file the IDE ships (commented-out keys included) and the reference page. Any Java system
// property may also be set there, so unknown keys are allowed. Values that are commented out are examples, not defaults.
export function platform(file: string, rows: string[][]): Schema {
  const found = new Map<string, Schema>(
    rows.map(([key, value, description]) => [key, { ...typed(value || undefined), description }]),
  );
  let comment: string[] = [];
  for (const line of file.split(/\r?\n/)) {
    const entry = line.match(/^(#?)\s?([a-z][\w.]*\.[\w.]+)=(.*)$/i);
    if (entry) {
      const [, commented, key, value] = entry;
      const schema = found.get(key) || (commented ? { type: typed(value.trim()).type } : typed(value.trim()));
      found.set(key, { ...schema, ...(comment.length && { description: comment.join(' ') }) });
      comment = [];
    } else if (/^#\s*-{5,}/.test(line) || !line.trim()) {
      if (!line.trim()) comment = [];
    } else if (line.startsWith('#')) comment.push(line.slice(1).trim());
  }
  return document({ title: 'idea.properties', properties: sorted(Object.fromEntries(found)) });
}

// The jars of an IDE, which hold registry keys, advanced settings, their labels and the schemas it ships.
async function scan(home: string): Promise<Scan> {
  const found: Scan = {
    registry: new Map(),
    keys: [],
    settings: [],
    messages: new Map(),
    bundled: {},
    stateClasses: new Set(),
  };
  const jars = ['lib', 'plugins', 'modules']
    .filter(directory => fs.existsSync(path.join(home, directory)))
    .flatMap(directory =>
      fs
        .readdirSync(path.join(home, directory), { recursive: true, encoding: 'utf8' })
        .filter(file => file.endsWith('.jar') && !/localization-/.test(file))
        .map(file => path.join(home, directory, file)),
    )
    .sort();
  for (const jar of jars) {
    const zip = await JSZip.loadAsync(fs.readFileSync(jar));
    for (const name of Object.keys(zip.files)) {
      const text = () => zip.files[name].async('string');
      if (/^(META-INF\/)?[^/]+\.xml$/.test(name)) {
        const xml = parse(await text());
        found.keys.push(...elements(xml, 'registryKey').filter(e => e.key));
        found.settings.push(...elements(xml, 'advancedSetting').filter(e => e.id));
      } else if (name.endsWith('.class') && !name.startsWith('META-INF/')) {
        // A class that carries @State names the annotation in its constants, so no class needs parsing.
        if ((await zip.files[name].async('nodebuffer')).includes('Lcom/intellij/openapi/components/State;'))
          found.stateClasses.add(name.slice(0, -6).replaceAll('/', '.'));
      } else if (name === 'misc/registry.properties') {
        for (const [key, value] of properties(await text())) found.registry.set(key, value);
      } else if (/^messages\/.*\.properties$/.test(name)) {
        for (const [key, value] of properties(await text()))
          if (key.startsWith('advanced.setting.')) found.messages.set(key, value);
      } else {
        for (const [published, pattern] of Object.entries(BUNDLED))
          if (pattern.test(name)) found.bundled[published] = JSON.parse(await text());
      }
    }
  }
  return found;
}

// A component of an option file, as options.groovy dumps it.
interface Component {
  component: string;
  // The storage files that hold it.
  files: string[];
  deprecated?: boolean;
  options: Record<string, Schema>;
}

// {storage file: {component: {option: …}}}: the JSON view of the XML files under `options/` and `.idea/`.
export function options(components: Component[]): Schema {
  const files: Record<string, Record<string, Schema>> = {};
  for (const { component, files: storages, deprecated, options } of components) {
    for (const file of storages) {
      const views = (files[file] ||= {});
      const view = (views[component] ||= { type: 'object', properties: {}, ...(deprecated && { deprecated }) });
      for (const [name, { default: value, ...schema }] of Object.entries(options))
        view.properties[name] = { ...schema, ...(value !== undefined && { default: value }) };
    }
  }
  return document({
    title: 'JetBrains option files',
    properties: sorted(
      Object.fromEntries(
        Object.entries(files).map(([file, views]) => [file, { type: 'object', properties: sorted(views) }]),
      ),
    ),
  });
}

// What product-info.json says of the IDE.
interface ProductInfo {
  productCode: string;
  buildNumber: string;
  version: string;
  envVarBaseName: string;
  launch: { os: string; launcherPath: string }[];
}

// Runs options.groovy in the IDE (which needs a display, such as xvfb-run's), with every directory it may write to
// inside `work`.
function dump(home: string, info: ProductInfo, work: string, classes: Set<string>): Component[] {
  const at = (...names: string[]) => path.join(work, ...names);
  const settings = ['config', 'system', 'plugins', 'log'].map(name => `idea.${name}.path=${at('profile', name)}`);
  fs.writeFileSync(at('idea.properties'), `${settings.join('\n')}\n`);
  const system = ({ linux: 'Linux', darwin: 'macOS' } as Record<string, string>)[process.platform];
  const launch = info.launch.find(entry => entry.os === system);
  if (!launch) throw new Error(`${home} has no ${system} launcher`);
  const launcher = [path.join(home, launch.launcherPath), path.join(home, 'Resources', launch.launcherPath)].find(
    fs.existsSync,
  ) as string;
  const output = at('components.json');
  fs.writeFileSync(at('classes.txt'), [...classes].sort().join('\n'));
  // The first start of a new profile can sit idle without running the script; the next one runs it.
  let result: ReturnType<typeof spawnSync> | undefined;
  for (let attempt = 0; attempt < 3 && !fs.existsSync(output); attempt++) {
    result = spawnSync(launcher, ['ideScript', path.join(import.meta.dirname, 'jetbrains/options.groovy')], {
      encoding: 'utf8',
      timeout: 240_000,
      env: {
        ...process.env,
        [`${info.envVarBaseName}_PROPERTIES`]: at('idea.properties'),
        SCHEMA_OUTPUT: output,
        SCHEMA_CLASSES: at('classes.txt'),
      },
    });
  }
  // Without its own log there, the IDE did not use the throwaway profile.
  if (!fs.existsSync(at('profile', 'log', 'idea.log')) || !fs.existsSync(output))
    throw new Error(
      `options.groovy failed (${result?.status ?? result?.signal}): ${String(result?.stderr).slice(-2000)}`,
    );
  return JSON.parse(fs.readFileSync(output, 'utf8'));
}

// The Linux build of a release, checked against its published digest, unpacked into `work`.
async function install(code: string, version: string, context: Context): Promise<string> {
  const release = (await feed(code)).find(entry => entry.build === version);
  if (!release) throw new Error(`No ${code} build ${version}`);
  const archive = path.join(context.work, 'ide.tar.gz');
  await context.save(release.downloads.linux.link, archive);
  const expected = (await context.download(release.downloads.linux.checksumLink)).split(/\s/)[0];
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(archive)) hash.update(chunk);
  if (hash.digest('hex') !== expected) throw new Error(`Checksum mismatch for ${code} ${version}`);
  const home = path.join(context.work, 'ide');
  fs.mkdirSync(home);
  execFileSync('tar', ['-xzf', archive, '-C', home, '--strip-components=1']);
  fs.rmSync(archive);
  return home;
}

// product-info.json sits beside the IDE's files, or under `Resources` in a macOS bundle.
function productInfo(home: string, code: string): ProductInfo {
  const file = [path.join(home, 'product-info.json'), path.join(home, 'Resources/product-info.json')].find(
    fs.existsSync,
  );
  const info: ProductInfo = JSON.parse(fs.readFileSync(file as string, 'utf8'));
  if (info.productCode !== code.replace('IIU', 'IU')) throw new Error(`${home} is ${info.productCode}, not ${code}`);
  return info;
}

// Shipped schemas are draft-04 or spell draft-07 several ways. Nothing in them differs between the two.
function draft07(schemas: Record<string, Schema>): void {
  for (const schema of Object.values(schemas)) if (/draft-0[47]\/schema/.test(schema.$schema)) schema.$schema = DIALECT;
}

// The generator of one JetBrains IDE: `code` is the product code the release feed knows it by.
export function jetbrains(app: string, code: string) {
  return defineGenerator<Release, 'reference'>({
    app,
    // Releases and early-access builds, newest first.
    async versions() {
      return (await feed(code)).map(entry => ({
        version: entry.build,
        prerelease: entry.type !== 'release',
        published: Date.parse(entry.date),
      }));
    },
    sources: { reference: REFERENCE },
    async convert({ reference: page }, context) {
      const home = process.env.IDE_HOME || (await install(code, context.release.version, context));
      const info = productInfo(home, code);
      const found = await scan(home);
      const schemas = convert(found);
      draft07(found.bundled);
      return {
        schemas: {
          ...schemas,
          'idea-properties': platform(fs.readFileSync(path.join(home, 'bin/idea.properties'), 'utf8'), reference(page)),
          options: options(dump(home, info, context.work, found.stateClasses)),
          ...found.bundled,
        },
        // An installed IDE is whatever build it is.
        details: { version: info.buildNumber, release: info.version, product: code },
      };
    },
    expect: {
      registry: { keys: 500 },
      'advanced-settings': { keys: 30 },
      'idea-properties': { keys: 20 },
      options: { keys: 100 },
    },
    source: () => `${FEED}?code=${code}`,
  });
}
