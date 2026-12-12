// A reader of Go source that is enough for Caddy's generator: packages, imports, type declarations with their doc
// comments, and the token ranges of function bodies. It reads text only; nothing is built or run.

// Tokens: identifiers, literals, operators and the line ends that Go turns into semicolons. Comments are dropped, and
// a line that holds only a `//` comment is kept by number, for doc comments.
function tokenize(source) {
  const tokens = [];
  const comments = new Map();
  let i = 0,
    line = 1,
    code = false;
  const push = (t, v) => {
    tokens.push({ t, v, line });
    code = true;
  };
  while (i < source.length) {
    const c = source[i];
    if (c === '\n') {
      if (tokens.length && tokens.at(-1).t !== 'nl') tokens.push({ t: 'nl', v: '\n', line });
      line++;
      code = false;
      i++;
    } else if (c === ' ' || c === '\t' || c === '\r') i++;
    else if (source.startsWith('//', i)) {
      const end = source.indexOf('\n', i);
      const stop = end < 0 ? source.length : end;
      if (!code) comments.set(line, source.slice(i + 2, stop));
      i = stop;
    } else if (source.startsWith('/*', i)) {
      const end = source.indexOf('*/', i + 2);
      const stop = end < 0 ? source.length : end + 2;
      line += (source.slice(i, stop).match(/\n/g) || []).length;
      i = stop;
    } else if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < source.length && source[j] !== c && source[j] !== '\n') j += source[j] === '\\' ? 2 : 1;
      const text = source.slice(i, j + 1);
      let value = text.slice(1, -1);
      if (c === '"') {
        try {
          value = JSON.parse(text.replace(/\\'/g, "'"));
        } catch {}
      }
      push(c === '"' ? 'str' : 'rune', value);
      i = j + 1;
    } else if (c === '`') {
      const end = source.indexOf('`', i + 1);
      const value = source.slice(i + 1, end);
      push('str', value);
      line += (value.match(/\n/g) || []).length;
      i = end + 1;
    } else if (/[\p{L}_]/u.test(c)) {
      const match = source.slice(i).match(/^[\p{L}\p{N}_]+/u)[0];
      push('id', match);
      i += match.length;
    } else if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(source[i + 1]))) {
      const match = source.slice(i).match(/^(0[xXbBoO][0-9a-fA-F_]+|[0-9_]*\.?[0-9_]*([eEpP][+-]?[0-9_]+)?i?)/)[0];
      push('num', match);
      i += match.length || 1;
    } else {
      const op = ['...', ':=', '<-', '&&', '||', '==', '!=', '<=', '>=', '++', '--', '+=', '-='].find(o =>
        source.startsWith(o, i),
      );
      push('op', op || c);
      i += (op || c).length;
    }
  }
  return { tokens, comments };
}

const OPEN = { '(': ')', '[': ']', '{': '}' };
// The index after the bracket that closes the one at `i`.
function skip(tokens, i) {
  const close = OPEN[tokens[i].v];
  for (let depth = 0; i < tokens.length; i++) {
    const v = tokens[i].t === 'op' ? tokens[i].v : '';
    if (OPEN[v]) depth++;
    else if (v === ')' || v === ']' || v === '}') {
      if (!--depth) {
        if (v !== close) throw new Error(`Unbalanced ${close} at line ${tokens[i].line}`);
        return i + 1;
      }
    }
  }
  throw new Error('Unbalanced brackets');
}
const is = (token, v) => token && token.t !== 'str' && token.v === v;

// A type expression starting at `i`: [node, next]. Nodes: name (pkg, name), ptr, slice, array, map, struct, interface,
// func, chan.
function type(tokens, i) {
  const token = tokens[i];
  if (is(token, '*')) {
    const [elem, next] = type(tokens, i + 1);
    return [{ kind: 'ptr', elem }, next];
  }
  if (is(token, '[')) {
    const end = skip(tokens, i);
    const [elem, next] = type(tokens, end);
    return [{ kind: end === i + 2 ? 'slice' : 'array', elem }, next];
  }
  if (is(token, 'map')) {
    const end = skip(tokens, i + 1);
    const [key] = type(tokens, i + 2);
    const [value, next] = type(tokens, end);
    return [{ kind: 'map', key, value }, next];
  }
  if (is(token, 'chan') || is(token, '<-')) {
    let j = i + 1;
    while (is(tokens[j], 'chan') || is(tokens[j], '<-')) j++;
    const [elem, next] = type(tokens, j);
    return [{ kind: 'chan', elem }, next];
  }
  if (is(token, 'struct')) {
    const end = skip(tokens, i + 1);
    return [{ kind: 'struct', fields: fields(tokens.slice(i + 2, end - 1)) }, end];
  }
  if (is(token, 'interface')) return [{ kind: 'interface' }, skip(tokens, i + 1)];
  if (is(token, 'func')) {
    let next = skip(tokens, i + 1);
    if (is(tokens[next], '(')) next = skip(tokens, next);
    else if (tokens[next] && (tokens[next].t === 'id' || is(tokens[next], '*') || is(tokens[next], '[')))
      next = type(tokens, next)[1];
    return [{ kind: 'func' }, next];
  }
  if (is(token, '(')) {
    const [inner] = type(tokens, i + 1);
    return [inner, skip(tokens, i)];
  }
  if (token?.t !== 'id') throw new Error(`Not a type at line ${token?.line}: ${token?.v}`);
  let node = { kind: 'name', name: token.v },
    next = i + 1;
  if (is(tokens[next], '.') && tokens[next + 1]?.t === 'id') {
    node = { kind: 'name', pkg: token.v, name: tokens[next + 1].v };
    next += 2;
  }
  if (is(tokens[next], '[')) next = skip(tokens, next); // type arguments
  return [node, next];
}

// Struct fields: [{ names, embedded, type, tag, line }], `names` empty for an embedded field.
function fields(tokens) {
  const out = [];
  let start = 0;
  const flush = end => {
    let part = tokens.slice(start, end);
    start = end + 1;
    if (!part.length) return;
    let tag = '';
    if (part.at(-1).t === 'str') {
      tag = part.at(-1).v;
      part = part.slice(0, -1);
    }
    const line = part[0].line;
    if (part[0].t === 'id' && is(part[1], ',')) {
      const names = [];
      let j = 0;
      while (part[j]?.t === 'id') {
        names.push(part[j].v);
        if (!is(part[j + 1], ',')) {
          j++;
          break;
        }
        j += 2;
      }
      out.push({ names, type: type(part, j)[0], tag, line });
    } else if (part[0].t === 'id' && part.length > 1 && !is(part[1], '.')) {
      out.push({ names: [part[0].v], type: type(part, 1)[0], tag, line });
    } else out.push({ names: [], embedded: true, type: type(part, 0)[0], tag, line });
  };
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].t === 'op' && OPEN[tokens[i].v]) i = skip(tokens, i) - 1;
    else if (tokens[i].t === 'nl' || is(tokens[i], ';')) flush(i);
  }
  flush(tokens.length);
  return out;
}

// The doc comment above `line`: the comment-only lines right before it, `//` and one space removed.
function doc(comments, line) {
  const lines = [];
  for (let l = line - 1; comments.has(l); l--) lines.unshift(comments.get(l).replace(/^ /, ''));
  return lines.join('\n');
}

// The package name a Go import path is known by, when the file gives no alias.
const alias = path =>
  path
    .split('/')
    .filter(part => !/^v\d+$/.test(part))
    .at(-1)
    .replace(/\.v\d+$/, '')
    .replace(/^go-/, '')
    .replace(/-go$/, '')
    .replace(/-/g, '');

// One file: package, imports, types, functions and methods. `dir` is its directory in the module.
function file(dir, source) {
  const { tokens, comments } = tokenize(source);
  const out = { dir, imports: {}, types: [], funcs: [], comments, tokens };
  const addImport = (i, name) => {
    const path = tokens[i].v;
    out.imports[name || alias(path)] = path;
  };
  for (let i = 0; i < tokens.length; ) {
    const token = tokens[i];
    if (token.t === 'nl' || is(token, ';')) {
      i++;
      continue;
    }
    if (is(token, 'package')) {
      out.package = tokens[i + 1].v;
      i += 2;
    } else if (is(token, 'import')) {
      if (is(tokens[i + 1], '(')) {
        const end = skip(tokens, i + 1);
        for (let j = i + 2; j < end - 1; j++) {
          if (tokens[j].t === 'str')
            addImport(j, tokens[j - 1].t === 'id' || is(tokens[j - 1], '.') ? tokens[j - 1].v : '');
        }
        i = end;
      } else {
        const j = tokens[i + 1].t === 'str' ? i + 1 : i + 2;
        addImport(j, j === i + 2 ? tokens[i + 1].v : '');
        i = j + 1;
      }
    } else if (is(token, 'type')) {
      const spec = j => {
        const name = tokens[j].v;
        let k = j + 1;
        // Type parameters, not an array type: `[T any]`.
        if (is(tokens[k], '[') && tokens[k + 1]?.t === 'id' && tokens[k + 2]?.t === 'id') k = skip(tokens, k);
        if (is(tokens[k], '=')) k++;
        const [node, next] = type(tokens, k);
        out.types.push({ name, type: node, doc: doc(comments, tokens[j].line), line: tokens[j].line });
        return next;
      };
      if (is(tokens[i + 1], '(')) {
        const end = skip(tokens, i + 1);
        for (let j = i + 2; j < end - 1; ) {
          if (tokens[j].t === 'id') j = spec(j);
          else j++;
        }
        i = end;
      } else i = spec(i + 1);
    } else if (is(token, 'func')) {
      let j = i + 1,
        receiver;
      if (is(tokens[j], '(')) {
        const end = skip(tokens, j);
        const names = [];
        for (let k = j + 1; k < end - 1; k++) {
          if (is(tokens[k], '[')) k = skip(tokens, k) - 1;
          else if (tokens[k].t === 'id') names.push(tokens[k].v);
        }
        receiver = names.at(-1);
        j = end;
      }
      const name = tokens[j].v;
      j++;
      if (is(tokens[j], '[')) j = skip(tokens, j);
      j = skip(tokens, j); // parameters
      // Results, which may hold `interface{}` or `struct{}`, up to the body.
      while (j < tokens.length && !is(tokens[j], '{') && tokens[j].t !== 'nl') {
        if ((is(tokens[j], 'interface') || is(tokens[j], 'struct')) && is(tokens[j + 1], '{')) j = skip(tokens, j + 1);
        else if (tokens[j].t === 'op' && OPEN[tokens[j].v] && tokens[j].v !== '{') j = skip(tokens, j);
        else j++;
      }
      if (!is(tokens[j], '{')) {
        i = j;
        continue;
      }
      const end = skip(tokens, j);
      out.funcs.push({ name, receiver, start: j, end, doc: doc(comments, token.line), line: token.line });
      i = end;
    } else if (is(token, 'var') || is(token, 'const')) {
      i++;
      // A grouped or single declaration ends at the line end outside brackets.
      while (i < tokens.length && tokens[i].t !== 'nl') {
        if (tokens[i].t === 'op' && OPEN[tokens[i].v]) i = skip(tokens, i);
        else i++;
      }
    } else if (token.t === 'op' && OPEN[token.v]) i = skip(tokens, i);
    else i++;
  }
  return out;
}

// Every package of a module. `files` maps paths in the module to their text; `module` is its path from go.mod.
// Returns { module, packages: Map dir → { name, types: Map, funcs: Map, methods: Map type → Map name → func } }.
function read(files, module) {
  const packages = new Map();
  for (const [path, source] of files) {
    if (!path.endsWith('.go') || path.endsWith('_test.go')) continue;
    const dir = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
    let parsed;
    try {
      parsed = file(dir, source);
    } catch (error) {
      throw new Error(`${path}: ${error.message}`);
    }
    if (!packages.has(dir))
      packages.set(dir, { dir, name: parsed.package, types: new Map(), funcs: new Map(), methods: new Map(), all: [] });
    const pkg = packages.get(dir);
    // Build-tagged copies of a declaration: the first one read wins.
    for (const declared of parsed.types)
      if (!pkg.types.has(declared.name)) pkg.types.set(declared.name, { ...declared, file: parsed });
    for (const func of parsed.funcs) {
      const entry = { ...func, file: parsed, body: parsed.tokens.slice(func.start, func.end) };
      pkg.all.push(entry);
      if (func.receiver) {
        if (!pkg.methods.has(func.receiver)) pkg.methods.set(func.receiver, new Map());
        if (!pkg.methods.get(func.receiver).has(func.name)) pkg.methods.get(func.receiver).set(func.name, entry);
      } else if (!pkg.funcs.has(func.name)) pkg.funcs.set(func.name, entry);
    }
  }
  return { module, packages };
}

// The package directory an identifier qualifier names in a file, or the import path when it is outside the module.
function where(index, parsed, qualifier) {
  if (!qualifier) return { dir: parsed.dir };
  const path = parsed.imports[qualifier];
  if (!path) return { external: qualifier };
  if (path === index.module) return { dir: '' };
  if (path.startsWith(`${index.module}/`)) return { dir: path.slice(index.module.length + 1) };
  return { external: path };
}

module.exports = { tokenize, read, where, skip, is, type, fields };
