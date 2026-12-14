// How lines that repeat a key of a unit file combine, asked of systemd itself. The release is built from its tag in a
// container and runs there as PID 1. For each key, units set it once to each of two values, then to both, then to
// both with an empty line between: one `daemon-reload` loads a batch of them, and `systemctl show` says what each
// holds. A unit with a setting it refuses (a mount whose name does not match Where=, a timer with no trigger) still
// shows what it parsed, so the units need nothing beside the key they try.
const os = require('node:os');
const { execFileSync, spawn, spawnSync } = require('node:child_process');

const IMAGE = 'schemas-systemd';
// The release, built over the libraries of a distribution that builds systemd itself, as PID 1.
const DOCKERFILE = `FROM fedora:42
ARG VERSION
RUN dnf -y install dnf-plugins-core git meson ninja-build gcc && dnf -y builddep systemd && dnf clean all
RUN git clone -q --depth=1 --branch=\${VERSION} https://github.com/systemd/systemd.git /src \\
 && cd /src && meson setup build -Dmode=release -Dtests=false -Dman=disabled -Dtranslations=false -Dinstall-tests=false \\
 && ninja -C build && rm -rf /usr/lib/systemd /etc/systemd && meson install -C build --no-rebuild --quiet \\
 && cd / && rm -rf /src
STOPSIGNAL SIGRTMIN+3
CMD ["/usr/lib/systemd/systemd"]
`;

const docker = (args, options = {}) =>
  execFileSync('docker', args, { encoding: 'utf8', maxBuffer: 1 << 30, stdio: ['pipe', 'pipe', 'pipe'], ...options });
const available = () => spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0;

// The image of a release, built once.
function image(version) {
  const tag = `${IMAGE}:${version}`;
  if (spawnSync('docker', ['image', 'inspect', tag], { stdio: 'ignore' }).status !== 0)
    docker(['build', '-q', '--build-arg', `VERSION=${version}`, '-t', tag, '-'], { input: DOCKERFILE, stdio: 'pipe' });
  return tag;
}

// A container running the release as PID 1, once it has booted.
async function boot(version) {
  const id = docker([
    'run',
    '-d',
    '--rm',
    '--privileged',
    '--cgroupns=private',
    '--tmpfs=/run',
    '--tmpfs=/run/lock',
    '--tmpfs=/tmp',
    image(version),
  ]).trim();
  // Runs a shell command in the container: its output.
  const exec = (command, input = '') =>
    new Promise((resolve, reject) => {
      const child = spawn('docker', ['exec', '-i', id, 'sh', '-c', command]);
      const out = [];
      const err = [];
      child.stdout.on('data', chunk => out.push(chunk));
      child.stderr.on('data', chunk => err.push(chunk));
      child.on('error', reject);
      child.on('close', code =>
        code === 0
          ? resolve(Buffer.concat(out).toString())
          : reject(new Error(`${command.slice(0, 80)}: ${Buffer.concat(err).toString().trim()}`)),
      );
      child.stdin.end(input);
    });
  for (let i = 0; i < 120; i++) {
    const state = spawnSync('docker', ['exec', id, 'systemctl', 'is-system-running'], { encoding: 'utf8' }).stdout;
    if (/^(running|degraded)/.test(state))
      return { exec, stop: () => spawnSync('docker', ['kill', id], { stdio: 'ignore' }) };
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  docker(['kill', id]);
  throw new Error(`systemd ${version} did not boot in its container`);
}

// Values a parser takes, in pairs, tried in this order after the schema's own. The first word of the two differs, so
// a key that keeps one value per first word shows both.
const SAMPLES = [
  ['/bin/true a', '/bin/true b'],
  ['/aa', '/bb'],
  ['aa', 'bb'],
  // cgroup controllers, before numbers: a key that takes a boolean or a list of them combines the lists.
  ['cpu', 'memory'],
  ['1', '2'],
  ['5s', '7s'],
  ['1M', '2M'],
  ['10%', '20%'],
  ['aa.service', 'bb.service'],
  ['aa.socket', 'bb.socket'],
  ['aa.slice', 'bb.slice'],
  ['A=1', 'B=2'],
  ['yes', 'no'],
  ['CAP_CHOWN', 'CAP_KILL'],
  ['0011', '0022'],
  ['/dev/null 1M', '/dev/zero 2M'],
  ['/dev/null 10', '/dev/zero 20'],
  ['/dev/null r', '/dev/zero w'],
  ['/dev/null 5ms', '/dev/zero 7ms'],
  ['tcp:80', 'udp:53'],
  ['/aa:/cc', '/bb:/dd'],
  ['aa:/aa', 'bb:/bb'],
  ['aa:x', 'bb:y'],
  ['AF_INET', 'AF_UNIX'],
  ['@clock', '@cpu-emulation'],
  ['ext4', 'btrfs'],
  ['eth0', 'eth1'],
  ['0', '1'],
  ['1h', '2h'],
  ['*-*-* 01:00:00', '*-*-* 02:00:00'],
  ['users', 'wheel'],
  ['root', 'nobody'],
  ['127.0.0.1:1', '127.0.0.2:2'],
  ['10.0.0.0/8', '192.168.0.0/16'],
  ['SIGUSR1', 'SIGUSR2'],
  ['x86-64', 'arm64'],
  ['/aa:ro', '/bb:rw'],
  ['70%', '80%'],
  ['500ms', '700ms'],
];

// Pairs of values the schema of a key lists: its words, booleans, and numbers in its range.
function schemaPairs(schema) {
  const values = [];
  const walk = node => {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'boolean') values.push('yes', 'no');
    for (const value of node.enum || [])
      if (value !== '') values.push(String(value === true ? 'yes' : value === false ? 'no' : value));
    if (node.type === 'integer') {
      const low = Math.max(node.minimum ?? 0, -1000);
      for (const value of [low + 1, low + 2])
        if (node.maximum === undefined || value <= node.maximum) values.push(String(value));
    }
    for (const part of node.anyOf || []) walk(part);
  };
  walk(schema);
  const distinct = [...new Set(values)];
  const pairs = [];
  for (let i = 0; i + 1 < distinct.length && pairs.length < 3; i += 2) pairs.push([distinct[i], distinct[i + 1]]);
  return pairs;
}

// A value with its first word replaced by another value's: `/dev/null 2M` from `/dev/null 1M` and `/dev/zero 2M`,
// `A=2` from `A=1` and `B=2`. Undefined when the values have no first word of their own.
function sameName(a, b) {
  const split = value => value.match(/^([^\s=:]+)([\s=:])(.+)$/);
  const [x, y] = [split(a), split(b)];
  if (!x || !y || x[2] !== y[2] || x[1] === y[1]) return;
  return `${x[1]}${x[2]}${y[3]}`;
}

// What `systemctl show` printed for each unit that tried a key, by the lines given. The keys are:
// none, a, b, ab (a then b), aeb (a, empty, b), and with `a2` (a's first word, b's value), a2 and aa2.
// Undefined when systemd took the pair as no change or the same change; otherwise the rule, whether an empty line
// resets, and for a list whose items are named by their first word, which line of a name counts.
//
// `valid` says both values are ones the key takes, as its schema's are: then one may be its default, which shows as
// nothing set, and a single value is told from the last of two. Otherwise such a value may have been refused.
function classify(seen, { valid = false } = {}) {
  const { none, a, b, ab, aeb } = seen;
  if (a === none || a === b) return;
  if (b === none) {
    if (!valid) return;
    if (ab === a) return { repeat: 'first-wins' };
    return ab === b ? { repeat: 'last-wins' } : undefined;
  }
  let repeat;
  if (ab === a) repeat = 'first-wins';
  else if (ab === b) repeat = 'last-wins';
  else repeat = 'append';
  const result = { repeat };
  if (repeat === 'append') {
    if (aeb === b) result.resets = true;
    else if (aeb !== ab) return { repeat: 'unclear' };
    if (seen.aa2 !== undefined && seen.a2 !== a && seen.a2 !== none) {
      if (seen.aa2 === seen.a2) result.keyed = 'last-wins';
      else if (seen.aa2 === a) result.keyed = 'first-wins';
    }
  }
  return result;
}

// The rule a format file writes: systemd's per-name rule where the format has a word for it.
function rule({ repeat, resets, keyed }) {
  if (keyed === 'first-wins' && !resets) return 'keyed-first-wins';
  if (keyed === 'last-wins' && resets) return 'keyed-last-wins';
  if (repeat === 'append' && resets) return 'append-empty-resets';
  return repeat;
}

// Properties of `systemctl show` that differ between two units for reasons other than the key: its load state (a unit
// may be refused for a missing setting), and what the machine has now. The units of each round add those that two
// units with nothing set show differently.
const VOLATILE = /^(LoadState|LoadError|InvocationID|MemoryAvailable|\w*Timestamp\w*)$/;
// A unit's properties as text that compares equal where systemd holds the same: its own name, `name`, written `@`,
// and the words of a value sorted, since sets print in no fixed order.
function normal(block, name, noisy = new Set()) {
  const own = new RegExp(`\\b${name}\\b`, 'g');
  return block
    .split('\n')
    .map(line => line.split(/=(.*)/s))
    .filter(([property]) => property && !VOLATILE.test(property) && !noisy.has(property))
    .map(([property, value = '']) => `${property}=${value.replace(own, '@').split(' ').sort().join(' ')}`)
    .sort()
    .join('\n');
}
// The properties two units print differently, each unit's own name read as the same.
function differing([one, two], names) {
  const values = (block, name) => new Map(block.split('\n').map(line => line.replaceAll(name, '@').split(/=(.*)/s)));
  const [a, b] = [values(one, names[0]), values(two, names[1])];
  return new Set([...a.keys(), ...b.keys()].filter(property => a.get(property) !== b.get(property)));
}

// Loads `groups` of units into `systems`, the containers, each holding a share of the batch: a unit is
// { unit, type, section, key, values }. Answers unit to what `systemctl show` printed for it, made comparable: its own
// name written `@`, and properties that change between two units with nothing set left out.
let counter = 0;
async function load(systems, groups) {
  // The units of a group are compared with each other, so they load in one container: no two boot the same.
  const shares = systems.map(() => []);
  groups.forEach((group, index) => shares[index % systems.length].push(...group));
  const shown = new Map();
  await Promise.all(
    systems.map(async (system, index) => {
      const share = shares[index];
      if (!share.length) return;
      const script = ['rm -rf /etc/systemd/system/zq*'];
      // Two units of each type with nothing set.
      const types = [...new Set(share.map(unit => unit.type))];
      const controls = types.flatMap(type => ['zqc1', 'zqc2'].map(name => ({ name, unit: `${name}.${type}`, type })));
      for (const { unit } of controls) script.push(`printf '[Unit]\\n' > /etc/systemd/system/${unit}`);
      for (const { unit, section, key, values } of share) {
        const lines = values.map(value => `${key}=${value}`).join('\n');
        script.push(`cat > /etc/systemd/system/${unit} <<'UNIT'\n[${section}]\n${lines}\nUNIT`);
      }
      await system.exec('sh', `${script.join('\n')}\nsystemctl daemon-reload\n`);
      const names = [...controls.map(({ unit }) => unit), ...share.map(({ unit }) => unit)];
      const raw = new Map();
      for (let i = 0; i < names.length; i += 500) {
        const chunk = names.slice(i, i + 500);
        const blocks = (await system.exec(`systemctl show --no-pager ${chunk.join(' ')}`)).split('\n\n');
        if (blocks.length !== chunk.length)
          throw new Error(`systemctl show printed ${blocks.length} of ${chunk.length}`);
        chunk.forEach((unit, j) => raw.set(unit, blocks[j]));
      }
      const noisy = new Map(
        types.map(type => [type, differing([raw.get(`zqc1.${type}`), raw.get(`zqc2.${type}`)], ['zqc1', 'zqc2'])]),
      );
      for (const { unit, type } of share) shown.set(unit, normal(raw.get(unit), unit.split('.')[0], noisy.get(type)));
    }),
  );
  return shown;
}
// A unit that sets an item's key to `values`, in a unit of its own type.
const unitOf = (item, values) => ({ ...item, unit: `zq${counter++}.${item.type}`, values });

// The values an item may take, and pairs of them, in the order they are tried: the schema's own, then the samples.
function candidates(item) {
  const pairs = [...schemaPairs(item.schema), ...SAMPLES];
  return { pairs, values: [...new Set(pairs.flat())] };
}

// Of the pairs an item may take, those whose values systemd took and holds differently, from what it showed for each
// value alone (`alone`, value to its unit's text) and for none (`none`).
function working(item, alone, none, skip = new Set()) {
  return candidates(item).pairs.filter(
    ([a, b]) =>
      !skip.has(`${a}\0${b}`) &&
      alone.has(a) &&
      alone.has(b) &&
      alone.get(a) !== none &&
      alone.get(b) !== none &&
      alone.get(a) !== alone.get(b),
  );
}

// What each item's single values show: the item (or the first item of each parser, standing for the others) is set to
// each value it may take. Answers item id to its working pairs.
async function discover(systems, items, skip = new Map()) {
  const units = [];
  const plans = items.map(item => {
    const none = unitOf(item, []);
    const alone = candidates(item).values.map(value => [value, unitOf(item, [value])]);
    units.push([none, ...alone.map(([, unit]) => unit)]);
    return { item, none, alone };
  });
  const shown = await load(systems, units);
  return new Map(
    plans.map(({ item, none, alone }) => [
      item.id,
      working(
        item,
        new Map(alone.map(([value, { unit }]) => [value, shown.get(unit)])),
        shown.get(none.unit),
        skip.get(item.id),
      ),
    ]),
  );
}

// Tries one pair per item: the units classify() reads. Answers item id to its result, or undefined.
async function attempt(systems, tries) {
  const units = [];
  const plans = tries.map(({ item, pair }) => {
    const [a, b] = pair;
    const a2 = sameName(a, b);
    const sets = { none: [], a: [a], b: [b], ab: [a, b], aeb: [a, '', b], ...(a2 && { a2: [a2], aa2: [a, a2] }) };
    const made = Object.fromEntries(Object.entries(sets).map(([tag, values]) => [tag, unitOf(item, values)]));
    units.push(Object.values(made));
    const valid = schemaPairs(item.schema).some(own => own.join('\0') === pair.join('\0'));
    return { item, made, valid };
  });
  const shown = await load(systems, units);
  return new Map(
    plans.map(({ item, made, valid }) => [
      item.id,
      classify(Object.fromEntries(Object.entries(made).map(([tag, { unit }]) => [tag, shown.get(unit)])), { valid }),
    ]),
  );
}

// `cases` are { id, type (the unit's suffix), section, key, parser, schema (of its value) }. Answers id to
// { repeat, resets, keyed, pair }, or { repeat: 'unclear', pair } where every pair that showed a change showed none of
// the rules. A key no pair of values changed is not in the answer.
//
// The values come in three steps, each one batch: the first key of each parser tries every sample value alone, and
// the pairs it holds apart are tried for every key of that parser; a key they decide nothing for tries every sample
// value itself; and a key whose pair showed no rule tries its next pairs.
async function observe(
  version,
  cases,
  { log = () => {}, containers = Math.max(1, Math.min(8, os.availableParallelism() - 2)) } = {},
) {
  const systems = await Promise.all(Array.from({ length: containers }, () => boot(version)));
  const found = new Map();
  const unclear = new Map();
  const tried = new Map(cases.map(item => [item.id, new Set()]));
  // Tries the next working pair of each item, until each is decided or out of pairs.
  const settle = async (pairs, rounds) => {
    for (let round = 0; round < rounds; round++) {
      const tries = [...pairs]
        .filter(([id]) => !found.has(id))
        .map(([id, list]) => ({
          item: cases.find(item => item.id === id),
          pair: list.find(pair => !tried.get(id).has(pair.join('\0'))),
        }))
        .filter(({ pair }) => pair);
      if (!tries.length) return;
      for (const { item, pair } of tries) tried.get(item.id).add(pair.join('\0'));
      const results = await attempt(systems, tries);
      for (const { item, pair } of tries) {
        const result = results.get(item.id);
        if (result?.repeat === 'unclear') unclear.set(item.id, { repeat: 'unclear', pair });
        else if (result) found.set(item.id, { ...result, pair });
      }
      log(`${tries.length} keys tried a pair, ${found.size} of ${cases.length} decided`);
    }
  };
  try {
    const byParser = new Map();
    for (const item of cases) if (!byParser.has(item.parser)) byParser.set(item.parser, item);
    const shared = await discover(systems, [...byParser.values()]);
    log(`${byParser.size} parsers tried their sample values`);
    // A key's own first pair, from its schema, comes before its parser's: keys of one parser may take different
    // values, and a pair the key does not take for what it is (`1` and `2` for a boolean) may show side effects.
    await settle(
      new Map(
        cases.map(item => [
          item.id,
          [...schemaPairs(item.schema).slice(0, 1), ...(shared.get(byParser.get(item.parser).id) || []).slice(0, 1)],
        ]),
      ),
      2,
    );
    const rest = cases.filter(item => !found.has(item.id));
    const own = await discover(systems, rest, new Map(rest.map(item => [item.id, tried.get(item.id)])));
    log(`${rest.length} keys tried their sample values`);
    await settle(own, 3);
  } finally {
    await Promise.all(systems.map(system => system.stop()));
  }
  for (const [id, result] of unclear) if (!found.has(id)) found.set(id, result);
  return found;
}

module.exports = { available, observe, classify, rule, sameName, schemaPairs, DOCKERFILE };
