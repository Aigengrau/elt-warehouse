/**
 * A deliberately tiny YAML reader.
 *
 * `schema.yml` is the dbt idiom and a data engineer reads it without being
 * told what it is, so the project keeps the format. Pulling in a YAML library
 * for it would mean this repository could not run from a clean clone without
 * `npm install`, which is a worse trade.
 *
 * SUPPORTED SUBSET — everything schema.yml actually needs:
 *   · nested mappings by indentation
 *   · sequences with "- ", including sequences of mappings
 *   · scalars: plain, 'single' and "double" quoted, integers, floats,
 *     true/false/null
 *   · flow sequences of scalars — `tests: [not_null, unique]` — because that
 *     short form is what real schema.yml files are written in
 *   · full-line and trailing "#" comments
 *
 * NOT SUPPORTED, and it throws rather than guessing: anchors, aliases, tags,
 * multi-line block scalars (| and >), flow MAPPINGS ({}), nested flow
 * sequences, multiple documents. If a file uses one, that is a clear error at
 * parse time instead of a silently wrong config — which is the only property
 * that makes a hand-written parser defensible.
 */

export class YamlError extends Error {
  constructor(message, line) {
    super(line == null ? message : `${message} (line ${line + 1})`);
    this.name = 'YamlError';
    this.line = line;
  }
}

const UNSUPPORTED = [
  // An anchor or alias normally follows a key ("a: &name 1"), so anchoring
  // this to the start of the line would miss every real use of one.
  [/(?:^|\s)[&*][A-Za-z0-9_]/, 'anchors and aliases'],
  [/(?:^|\s)!!?[A-Za-z]/, 'tags'],
  [/:\s*[|>][-+]?\s*$/, 'block scalars (| and >)'],
  [/^\s*---\s*$/, 'multiple documents'],
];

/** Strips a trailing comment, respecting quotes. */
function stripComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i);
    }
  }
  return line;
}

function scalar(raw) {
  const text = raw.trim();
  if (text === '') return null;
  if ((text.startsWith('"') && text.endsWith('"') && text.length > 1) ||
      (text.startsWith("'") && text.endsWith("'") && text.length > 1)) {
    return text.slice(1, -1);
  }
  if (text === 'true') return true;
  if (text === 'false') return false;
  if (text === 'null' || text === '~') return null;
  if (/^-?\d+$/.test(text)) return Number(text);
  if (/^-?\d*\.\d+$/.test(text)) return Number(text);
  if (text.startsWith('{')) {
    throw new YamlError('flow mappings ({}) are not supported by this parser');
  }
  if (text.startsWith('[')) {
    if (!text.endsWith(']')) throw new YamlError(`unterminated flow sequence: ${text}`);
    return flowSequence(text.slice(1, -1));
  }
  return text;
}

/** `not_null, unique` → ['not_null', 'unique']. Splits on commas outside quotes. */
function flowSequence(inner) {
  if (!inner.trim()) return [];
  const items = [];
  let current = '';
  let quote = null;

  for (const ch of inner) {
    if (quote) {
      current += ch;
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      current += ch;
      quote = ch;
    } else if (ch === ',') {
      items.push(current);
      current = '';
    } else if (ch === '[' || ch === '{') {
      throw new YamlError('nested flow collections are not supported by this parser');
    } else {
      current += ch;
    }
  }
  items.push(current);

  return items.map((item) => {
    const value = item.trim();
    if (value === '') throw new YamlError(`empty item in flow sequence: [${inner}]`);
    return scalar(value);
  });
}

export function parse(source) {
  // Tokenise into { indent, text, line } first, so the recursive descent below
  // never has to think about blanks or comments.
  const tokens = [];
  source.split(/\r?\n/).forEach((rawLine, line) => {
    for (const [pattern, what] of UNSUPPORTED) {
      if (pattern.test(rawLine)) throw new YamlError(`${what} are not supported by this parser`, line);
    }
    const stripped = stripComment(rawLine);
    if (!stripped.trim()) return;
    if (/^\t/.test(stripped)) throw new YamlError('tabs are not valid YAML indentation', line);
    tokens.push({ indent: stripped.match(/^ */)[0].length, text: stripped.trim(), line });
  });

  if (!tokens.length) return null;

  let i = 0;

  function parseBlock(indent) {
    if (i >= tokens.length) return null;
    return tokens[i].text.startsWith('- ') || tokens[i].text === '-'
      ? parseSequence(indent)
      : parseMapping(indent);
  }

  function parseSequence(indent) {
    const out = [];
    while (i < tokens.length && tokens[i].indent === indent) {
      const token = tokens[i];
      if (!token.text.startsWith('- ') && token.text !== '-') break;
      const inline = token.text === '-' ? '' : token.text.slice(2).trim();
      i++;

      if (!inline) {
        // "-" alone: the item is the indented block beneath it.
        out.push(i < tokens.length && tokens[i].indent > indent ? parseBlock(tokens[i].indent) : null);
        continue;
      }

      // "- key: value" starts a mapping whose remaining keys are indented to
      // where the key itself began.
      const colon = splitKey(inline);
      if (colon) {
        const itemIndent = indent + 2;
        const item = {};
        assign(item, colon.key, colon.value, itemIndent, token.line);
        while (i < tokens.length && tokens[i].indent >= itemIndent && !tokens[i].text.startsWith('- ')) {
          if (tokens[i].indent !== itemIndent) break;
          const next = splitKey(tokens[i].text);
          if (!next) throw new YamlError(`expected "key: value"`, tokens[i].line);
          const at = tokens[i].line;
          i++;
          assign(item, next.key, next.value, itemIndent, at);
        }
        out.push(item);
        continue;
      }

      out.push(scalar(inline));
    }
    return out;
  }

  function parseMapping(indent) {
    const out = {};
    while (i < tokens.length && tokens[i].indent === indent) {
      if (tokens[i].text.startsWith('- ')) break;
      const parsed = splitKey(tokens[i].text);
      if (!parsed) throw new YamlError(`expected "key: value"`, tokens[i].line);
      const at = tokens[i].line;
      i++;
      assign(out, parsed.key, parsed.value, indent, at);
    }
    return out;
  }

  /** Attaches a key, descending into the indented block when the value is empty. */
  function assign(target, key, inlineValue, indent, line) {
    if (Object.hasOwn(target, key)) {
      throw new YamlError(`duplicate key "${key}"`, line);
    }
    if (inlineValue !== '') {
      // scalar() has no idea which line it is reading. Attaching the line
      // here is the difference between "flow mappings are not supported" and
      // a message that says where to look.
      try {
        target[key] = scalar(inlineValue);
      } catch (err) {
        throw err instanceof YamlError && err.line == null
          ? new YamlError(err.message, line)
          : err;
      }
      return;
    }
    if (i < tokens.length && tokens[i].indent > indent) {
      target[key] = parseBlock(tokens[i].indent);
      return;
    }
    // A sequence may sit at the same indent as its key, which is legal YAML.
    if (i < tokens.length && tokens[i].indent === indent && tokens[i].text.startsWith('- ')) {
      target[key] = parseSequence(indent);
      return;
    }
    target[key] = null;
  }

  /** Splits "key: value" outside quotes. Returns null when there is no key. */
  function splitKey(text) {
    let quote = null;
    for (let n = 0; n < text.length; n++) {
      const ch = text[n];
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === ':' && (n + 1 === text.length || /\s/.test(text[n + 1]))) {
        return { key: scalar(text.slice(0, n)), value: text.slice(n + 1).trim() };
      }
    }
    return null;
  }

  const result = parseBlock(tokens[0].indent);
  if (i < tokens.length) {
    throw new YamlError('unexpected indentation', tokens[i].line);
  }
  return result;
}
