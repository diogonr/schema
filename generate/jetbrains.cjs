// Schemas of a JetBrains IDE, read from its jars without running it: registry keys and advanced settings (which the
// IDE keeps as XML, so these describe them as a JSON object) and the JSON Schemas the IDE ships for its own files.
// IDE_HOME reads an installed IDE instead of downloading the Linux build. Needs `tar` when it downloads.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFileSync, spawnSync } = require('node:child_process');
const JSZip = require('jszip');
const { DIALECT, download, save, write, metadata } = require('../lib/schema.cjs');

const FEED = 'https://data.services.jetbrains.com/products/releases';
// Schema files inside the jars, by the name they are published under.
const BUNDLED = {
  qodana: /qodana-yaml-schema\.json$/,
  'http-client-env': /http-client\.env-schema\.json$/,
  'http-client-private-env': /http-client\.private\.env-schema\.json$/,
};

async function releases(code) {
  const list = JSON.parse(await download(`${FEED}?code=${code}&type=eap,rc,release&latest=false`));
  return Object.values(list)[0];
}
// Releases and early-access builds published since `since`, else the newest release.
async function recent(code, since) {
  const all = await releases(code);
  const found = all.filter(r => Date.parse(r.date) >= since);
  return (found.length ? found : [all.find(r => r.type === 'release')]).map(r => ({
    version: r.build,
    prerelease: r.type !== 'release',
  }));
}

const properties = text =>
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
          .replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16))),
      ]),
  );

const entities = { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' };
// The attributes of every `<tag …>` in a plugin descriptor.
const elements = (xml, tag) =>
  [
    ...xml.replace(/<!--[\s\S]*?-->/g, '').matchAll(new RegExp(`<${tag}\\b((?:\\s+[\\w.-]+="[^"]*")*)\\s*/?>`, 'g')),
  ].map(([, attributes]) =>
    Object.fromEntries(
      [...attributes.matchAll(/([\w.-]+)="([^"]*)"/g)].map(([, key, value]) => [
        key,
        value.replace(/&(lt|gt|quot|apos|amp);/g, (_, name) => entities[name]),
      ]),
    ),
  );

// A registry or setting value is text; its default tells what kind. `[a|b*|c]` is a choice, `*` marking the default.
function typed(value) {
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

function convert({ registry, keys, settings, messages }) {
  const object = (title, entries) => ({
    $schema: DIALECT,
    title,
    type: 'object',
    properties: Object.fromEntries(entries.sort(([a], [b]) => (a < b ? -1 : 1))),
  });
  const fromFile = [...registry]
    .filter(([key]) => !/\.(description|restartRequired)$/.test(key))
    .map(([key, value]) => [
      key,
      {
        ...typed(value),
        ...(registry.has(`${key}.description`) && { description: registry.get(`${key}.description`) }),
      },
    ]);
  const fromPlugins = keys.map(({ key, defaultValue, description }) => [
    key,
    { ...typed(defaultValue), ...(description && { description }) },
  ]);
  const advanced = settings.map(({ id, default: value, enumClass }) => {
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

// The published table of platform properties: [key, default, description] per row.
const REFERENCE = 'https://www.jetbrains.com/help/pycharm/file-idea-properties.html';
const plain = html =>
  html
    .replace(/<[^>]*>/g, '')
    .replace(/&#(x?)([0-9a-f]+);/gi, (_, hex, code) => String.fromCodePoint(parseInt(code, hex ? 16 : 10)))
    .replace(/&(lt|gt|quot|apos|amp);/g, (_, name) => entities[name])
    .replace(/&nbsp;/g, ' ')
    .trim();
const reference = html =>
  [
    ...html.matchAll(
      /<tr\b[^>]*>\s*<td\b[^>]*>([\s\S]*?)<\/td>\s*<td\b[^>]*>([\s\S]*?)<\/td>\s*<td\b[^>]*>([\s\S]*?)<\/td>/g,
    ),
  ]
    .map(row => row.slice(1).map(plain))
    .filter(([key]) => /^[a-z][\w.]+$/i.test(key));

// idea.properties, from the file the IDE ships (commented-out keys included) and the reference page. Any Java system
// property may also be set there, so unknown keys are allowed. Values that are commented out are examples, not defaults.
function platform(file, rows) {
  const found = new Map(rows.map(([key, value, description]) => [key, { ...typed(value || undefined), description }]));
  let comment = [];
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
  return {
    $schema: DIALECT,
    title: 'idea.properties',
    type: 'object',
    properties: Object.fromEntries([...found].sort(([a], [b]) => (a < b ? -1 : 1))),
  };
}

async function scan(home) {
  const found = {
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
        .readdirSync(path.join(home, directory), { recursive: true })
        .filter(file => file.endsWith('.jar') && !/localization-/.test(file))
        .map(file => path.join(home, directory, file)),
    )
    .sort();
  for (const jar of jars) {
    const zip = await JSZip.loadAsync(fs.readFileSync(jar));
    for (const name of Object.keys(zip.files)) {
      const text = () => zip.files[name].async('string');
      if (/^(META-INF\/)?[^/]+\.xml$/.test(name)) {
        const xml = await text();
        found.keys.push(...elements(xml, 'registryKey').filter(e => e.key));
        found.settings.push(...elements(xml, 'advancedSetting').filter(e => e.id));
      } else if (name.endsWith('.class') && !name.startsWith('META-INF/')) {
        // A class that carries @State names the annotation in its constants, so no class needs parsing.
        if ((await zip.files[name].async('nodebuffer')).includes('Lcom/intellij/openapi/components/State;')) {
          found.stateClasses.add(name.slice(0, -6).replaceAll('/', '.'));
        }
      } else if (name === 'misc/registry.properties') {
        for (const entry of properties(await text())) found.registry.set(...entry);
      } else if (/^messages\/.*\.properties$/.test(name)) {
        for (const [key, value] of properties(await text()))
          if (key.startsWith('advanced.setting.')) found.messages.set(key, value);
      } else {
        for (const [published, pattern] of Object.entries(BUNDLED)) {
          if (pattern.test(name)) found.bundled[published] = JSON.parse(await text());
        }
      }
    }
  }
  return found;
}

// {storage file: {component: {option: …}}}: the JSON view of the XML files under `options/` and `.idea/`.
function options(components) {
  const files = {};
  for (const { component, files: storages, deprecated, options } of components) {
    for (const file of storages) {
      const views = (files[file] ||= {});
      const view = (views[component] ||= { type: 'object', properties: {}, ...(deprecated && { deprecated }) });
      for (const [name, { default: value, ...schema }] of Object.entries(options)) {
        view.properties[name] = { ...schema, ...(value !== undefined && { default: value }) };
      }
    }
  }
  const sorted = object => Object.fromEntries(Object.entries(object).sort(([a], [b]) => (a < b ? -1 : 1)));
  return {
    $schema: DIALECT,
    title: 'JetBrains option files',
    type: 'object',
    properties: sorted(
      Object.fromEntries(
        Object.entries(files).map(([file, views]) => [file, { type: 'object', properties: sorted(views) }]),
      ),
    ),
  };
}

// Runs options.groovy in the IDE (which needs a display, such as xvfb-run's), with every directory it may write to inside `work`.
function dump(home, info, work, classes) {
  const at = (...names) => path.join(work, ...names);
  const settings = ['config', 'system', 'plugins', 'log'].map(name => `idea.${name}.path=${at('profile', name)}`);
  fs.writeFileSync(at('idea.properties'), `${settings.join('\n')}\n`);
  const os_ = { linux: 'Linux', darwin: 'macOS' }[process.platform];
  const launch = info.launch.find(entry => entry.os === os_);
  if (!launch) throw new Error(`${home} has no ${os_} launcher`);
  const launcher = [path.join(home, launch.launcherPath), path.join(home, 'Resources', launch.launcherPath)].find(
    fs.existsSync,
  );
  const output = at('components.json');
  fs.writeFileSync(at('classes.txt'), [...classes].sort().join('\n'));
  // The first start of a new profile can sit idle without running the script; the next one runs it.
  let result;
  for (let attempt = 0; attempt < 3 && !fs.existsSync(output); attempt++) {
    result = spawnSync(launcher, ['ideScript', path.join(__dirname, 'jetbrains/options.groovy')], {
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
  if (!fs.existsSync(at('profile', 'log', 'idea.log')) || !fs.existsSync(output)) {
    throw new Error(`options.groovy failed (${result.status ?? result.signal}): ${String(result.stderr).slice(-2000)}`);
  }
  return JSON.parse(fs.readFileSync(output, 'utf8'));
}

async function main(code, version, out) {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'jetbrains-'));
  try {
    let home = process.env.IDE_HOME;
    if (!home) {
      const all = await releases(code);
      const release = version ? all.find(r => r.build === version) : all.find(r => r.type === 'release');
      if (!release) throw new Error(`No ${code} build ${version}`);
      const archive = path.join(work, 'ide.tar.gz');
      await save(release.downloads.linux.link, archive);
      const expected = (await download(release.downloads.linux.checksumLink)).split(/\s/)[0];
      const hash = createHash('sha256');
      for await (const chunk of fs.createReadStream(archive)) hash.update(chunk);
      if (hash.digest('hex') !== expected) throw new Error(`Checksum mismatch for ${code} ${release.build}`);
      home = path.join(work, 'ide');
      fs.mkdirSync(home);
      execFileSync('tar', ['-xzf', archive, '-C', home, '--strip-components=1']);
      fs.rmSync(archive);
    }
    const info = JSON.parse(
      fs.readFileSync(
        [path.join(home, 'product-info.json'), path.join(home, 'Resources/product-info.json')].find(fs.existsSync),
        'utf8',
      ),
    );
    if (info.productCode !== code.replace('IIU', 'IU')) throw new Error(`${home} is ${info.productCode}, not ${code}`);
    const found = await scan(home);
    const properties = platform(
      fs.readFileSync(path.join(home, 'bin/idea.properties'), 'utf8'),
      reference(await download(REFERENCE)),
    );
    if (Object.keys(properties.properties).length < 20) throw new Error('Incomplete idea.properties');
    const schemas = convert(found);
    const views = options(dump(home, info, work, found.stateClasses));
    if (Object.keys(views.properties).length < 100)
      throw new Error(`Incomplete option dump: ${Object.keys(views.properties).length} files`);
    const counts = Object.values(schemas).map(schema => Object.keys(schema.properties).length);
    if (counts[0] < 500 || counts[1] < 30) throw new Error(`Incomplete scan: ${counts}`);
    fs.rmSync(out, { recursive: true, force: true });
    // Shipped schemas are draft-04 or spell draft-07 several ways. Nothing in them differs between the two.
    for (const schema of Object.values(found.bundled)) {
      if (/draft-0[47]\/schema/.test(schema.$schema)) schema.$schema = DIALECT;
    }
    const files = Object.entries({
      ...schemas,
      'idea-properties': properties,
      options: views,
      ...found.bundled,
    }).flatMap(([name, schema]) => write(out, name, new Map([[name, schema]])));
    metadata(out, {
      version: info.buildNumber,
      release: info.version,
      product: code,
      source: `${FEED}?code=${code}`,
      files: files.sort(),
    });
    console.log(
      `${code} ${info.buildNumber}: ${counts[0]} registry keys, ${counts[1]} advanced settings, ${Object.keys(found.bundled).join(', ')}`,
    );
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}
module.exports = { main, recent, convert, platform, reference, options };
