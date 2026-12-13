/**
 * Text-level persona replacement inside a profile patch file.
 *
 * Kept in its own module so it can be unit-tested without a Cordis context, and
 * so the Host half stays readable.
 *
 * The rule this module enforces: it either rewrites exactly the persona block of
 * exactly one `preset-<id>` row, or it reports why it refused. It never
 * re-serializes the document, so the user's comments, quoting style, ordering,
 * and `!!js` expressions survive untouched.
 */
import { existsSync } from 'node:fs';
import { readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

/**
 * How many `.bak-personamanager-*` copies of one patch file to keep.
 *
 * Writing a copy on every save is what makes a bad save recoverable, but an
 * unbounded pile of full-profile copies is its own problem: after a few months
 * of edits the profile directory is mostly backups, and the newest one is the
 * only one anyone can actually pick out. Five keeps a short history — enough to
 * step back past a save you only noticed was wrong two edits later — while
 * bounding the directory.
 */
const BACKUP_KEEP = 5;

/**
 * Keep only the newest `keep` backups of `file`, deleting the rest.
 *
 * Only names this module itself writes (`<file>.bak-personamanager-<stamp>`) are
 * considered, so a hand-made `cordis.patch.yml.bak-before-something` is never
 * touched. A name without a numeric stamp sorts as 0 and is pruned first.
 *
 * @returns {Promise<string[]>} the names that were removed
 */
async function pruneBackups(file, keep) {
  const directory = dirname(file);
  const prefix = `${basename(file)}.bak-personamanager-`;
  let names;
  try {
    names = (await readdir(directory)).filter((name) => name.startsWith(prefix));
  } catch {
    return [];
  }
  if (names.length <= keep) return [];
  const stamped = names
    .map((name) => ({ name, at: Number.parseInt(name.slice(prefix.length), 10) || 0 }))
    .sort((a, b) => a.at - b.at || a.name.localeCompare(b.name));
  const removed = [];
  for (const item of stamped.slice(0, stamped.length - keep)) {
    try {
      await unlink(join(directory, item.name));
      removed.push(item.name);
    } catch {
      // A backup that cannot be removed is not worth failing the save over.
    }
  }
  return removed;
}

/**
 * Replace a file's contents through a temporary file in the same directory.
 *
 * Writing straight to the target means a crash, a full disk or a process kill
 * mid-write leaves the user's hand-written `cordis.patch.yml` truncated. The
 * backup written before the edit is a recovery aid, not a guarantee: between
 * "write started" and "write finished" the file on disk is not a valid patch.
 *
 * The temporary file is a sibling, so the final rename stays on one volume and
 * is therefore atomic on both POSIX and NTFS. Windows can still refuse the
 * replace while another handle holds the target open, so it is retried briefly
 * before giving up; the target is never written to directly.
 *
 * @param {string} file - the file to replace.
 * @param {string} contents - the complete new contents.
 */
async function replaceFileAtomically(file, contents) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, contents, 'utf8');
  const delays = [40, 120, 400];
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(tmp, file);
      return;
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
      const retryable = code === 'EPERM' || code === 'EACCES' || code === 'EEXIST';
      if (!retryable || attempt >= delays.length) {
        await unlink(tmp).catch(() => {});
        throw new Error(
          `${file} could not be replaced (${code || (error instanceof Error ? error.message : String(error))}). `
            + 'The file was left exactly as it was.',
        );
      }
      await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
    }
  }
}

/**
 * Write the pre-edit copy of `file`, then trim the backup history.
 *
 * The copy is written first and is never skipped: if trimming throws, the save
 * still has its backup and the caller still reports success. Two saves landing in
 * the same millisecond must not overwrite each other's copy, so a `-1`, `-2`…
 * suffix is added until the name is free.
 *
 * @returns {Promise<{backup: string, pruned: string[]}>}
 */
async function writeBackup(file, original) {
  const base = `${file}.bak-personamanager-${Date.now()}`;
  let backup = base;
  for (let n = 1; existsSync(backup); n += 1) backup = `${base}-${n}`;
  await writeFile(backup, original, 'utf8');
  const pruned = await pruneBackups(file, BACKUP_KEEP);
  return { backup, pruned };
}

/** Indentation of a line, in spaces. Tabs are treated as one column. */
function indentOf(line) {
  return line.match(/^[ \t]*/)[0].length;
}

/**
 * Find the line range of one `- id: preset-<id>` row.
 *
 * A row ends at the next non-blank line indented no deeper than the row's own
 * `- id:` line, which is how the loader itself nests these lists.
 */
function findRow(lines, presetId) {
  const wanted = `preset-${presetId}`;
  for (let i = 0; i < lines.length; i += 1) {
    const match = lines[i].match(/^[ \t]*-[ \t]*id:[ \t]*(\S+)[ \t]*$/);
    if (match === null || match[1] !== wanted) continue;
    const rowIndent = indentOf(lines[i]);
    let end = lines.length;
    for (let j = i + 1; j < lines.length; j += 1) {
      if (lines[j].trim() === '') continue;
      if (indentOf(lines[j]) <= rowIndent) {
        end = j;
        break;
      }
    }
    return { start: i, end, indent: rowIndent };
  }
  return null;
}

/**
 * Find the `prefix:` block of the persona plugin inside one row.
 *
 * Only the persona row is considered: a `prefix:` that belongs to another plugin
 * would rewrite the wrong text, so the walk stops at the next sibling row.
 *
 * Returns the block style alongside the line range. The style matters: a `|-`
 * block keeps newlines as newlines, while a `>` block folds them into spaces.
 * Writing ordinary lines under a `>` would silently collapse the user's
 * paragraphs, so the caller must refuse rather than proceed.
 */
function findPersonaPrefix(lines, row) {
  let insidePersona = false;
  for (let i = row.start; i < row.end; i += 1) {
    const line = lines[i];
    const idMatch = line.match(/^[ \t]*-[ \t]*id:[ \t]*(\S+)[ \t]*$/);
    if (idMatch !== null) {
      const depth = indentOf(line);
      if (depth > row.indent) insidePersona = idMatch[1] === 'persona';
      continue;
    }
    if (!insidePersona) continue;
    // A block scalar: `prefix: |`, `prefix: |-`, `prefix: >`, `prefix: >-` …
    const block = line.match(/^([ \t]*)prefix:[ \t]*([|>])([+-]?)[ \t]*$/);
    if (block !== null) {
      const prefixIndent = block[1].length;
      // The body is every following line indented deeper than `prefix:`.
      let bodyEnd = i + 1;
      while (bodyEnd < row.end) {
        const candidate = lines[bodyEnd];
        if (candidate.trim() === '') {
          bodyEnd += 1;
          continue;
        }
        if (indentOf(candidate) <= prefixIndent) break;
        bodyEnd += 1;
      }
      // Trailing blank lines belong to the document's spacing, not to the value:
      // including them made an identical rewrite look like a change.
      while (bodyEnd > i + 1 && lines[bodyEnd - 1].trim() === '') bodyEnd -= 1;
      return {
        line: i,
        bodyStart: i + 1,
        bodyEnd,
        prefixIndent,
        indicator: block[2],
        chomp: block[3],
      };
    }
    // A `prefix:` that is not a block scalar — an inline value, or nothing at
    // all. Writing a block body under it would change the meaning of the line,
    // so record it and let the caller refuse.
    const inline = line.match(/^([ \t]*)prefix:[ \t]*(\S.*)$/);
    if (inline !== null) {
      return {
        line: i,
        bodyStart: i + 1,
        bodyEnd: i + 1,
        prefixIndent: inline[1].length,
        indicator: null,
        chomp: '',
        inlineValue: inline[2].trim(),
      };
    }
  }
  return null;
}

/** Indent every non-empty line of the replacement body by `indent` spaces. */
function indentBody(text, indent) {
  const pad = ' '.repeat(indent);
  return text
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => (line.trim() === '' ? '' : pad + line));
}

/**
 * Replace one preset's persona text in one patch file.
 *
 * @returns {{status: 'written'|'unchanged'|'no-row'|'no-persona'|'unsupported-scalar', backup?: string, detail?: string}}
 *
 * `unsupported-scalar` is a refusal, not a failure: the row is found, but its
 * `prefix:` uses a form this module cannot rewrite without changing what the
 * text means (a `>` folded scalar, or an inline value). Refusing leaves the file
 * bytes untouched, which is the only safe outcome — a "successful" write there
 * would silently collapse the user's paragraphs.
 */
export async function replacePersonaInFile(file, presetId, personaText) {
  if (!existsSync(file)) return { status: 'no-row' };
  const original = await readFile(file, 'utf8');
  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  const lines = original.split(/\r?\n/);

  const row = findRow(lines, presetId);
  if (row === null) return { status: 'no-row' };

  const prefix = findPersonaPrefix(lines, row);
  if (prefix === null) return { status: 'no-persona' };

  if (prefix.indicator === null) {
    return {
      status: 'unsupported-scalar',
      detail: `the persona uses an inline value instead of a block ("prefix: ${prefix.inlineValue}"), so rewriting it as a block would change its meaning`,
    };
  }
  if (prefix.indicator === '>') {
    return {
      status: 'unsupported-scalar',
      detail: 'the persona is a ">" folded block, which joins every newline into a space; writing it back would collapse the paragraphs',
    };
  }

  const body = indentBody(personaText, prefix.prefixIndent + 2);
  const next = [
    ...lines.slice(0, prefix.bodyStart),
    ...body,
    ...lines.slice(prefix.bodyEnd),
  ].join(eol);

  if (next === original) return { status: 'unchanged' };

  const { backup, pruned } = await writeBackup(file, original);
  await replaceFileAtomically(file, next);
  return { status: 'written', backup, pruned };
}

/** Read one preset's current persona text without modifying anything. */
export async function readPersonaFromFile(file, presetId) {
  if (!existsSync(file)) return null;
  const lines = (await readFile(file, 'utf8')).split(/\r?\n/);
  const row = findRow(lines, presetId);
  if (row === null) return null;
  const prefix = findPersonaPrefix(lines, row);
  if (prefix === null) return null;
  const bodyIndent = Math.min(
    ...lines.slice(prefix.bodyStart, prefix.bodyEnd)
      .filter((line) => line.trim() !== '')
      .map((line) => indentOf(line)),
  );
  if (!Number.isFinite(bodyIndent)) return '';
  return lines
    .slice(prefix.bodyStart, prefix.bodyEnd)
    .map((line) => (line.trim() === '' ? '' : line.slice(bodyIndent)))
    .join('\n')
    .replace(/\n+$/, '');
}

/* -------------------------------------------------------- metadata fields */

/**
 * Split a scalar's raw text into its value and a trailing `# comment`.
 *
 * Only an unquoted value may carry a trailing comment, and only when the `#`
 * starts a token — `a#b` is part of the value, `a #b` is a comment. Quoted
 * values are returned whole, because a `#` inside quotes belongs to the string.
 *
 * @param {string} raw - the text after `key:`, already right-trimmed.
 * @returns {{value: string, comment: string}} the value and the ` # …` suffix,
 *   or an empty comment when there is none.
 */
function splitTrailingComment(raw) {
  const text = raw.replace(/\s+$/, '');
  if (text === '') return { value: '', comment: '' };
  const first = text[0];
  if (first === '"' || first === "'") {
    // Walk to the closing quote, honouring backslash escapes inside double
    // quotes, then treat whatever follows as the comment.
    let i = 1;
    while (i < text.length) {
      if (first === '"' && text[i] === '\\') { i += 2; continue; }
      if (text[i] === first) {
        if (first === "'" && text[i + 1] === "'") { i += 2; continue; }
        break;
      }
      i += 1;
    }
    const end = Math.min(i + 1, text.length);
    return { value: text.slice(0, end), comment: text.slice(end) };
  }
  const match = text.match(/^(.*?)\s+(#.*)$/);
  if (match === null) return { value: text, comment: '' };
  return { value: match[1], comment: ` ${match[2]}` };
}

/**
 * Render a scalar YAML value so it reads back as the same string.
 *
 * A plain value is written bare — that is how a hand-written patch looks — but
 * anything containing a colon, a leading indicator character, a `#`, or leading
 * or trailing space has to be quoted, or the loader would parse it differently
 * than what the user typed.
 */
function yamlScalar(value) {
  const text = String(value);
  const plain = /^[^\s\-?:,[\]{}#&*!|>'"%@`][^:#]*$/.test(text)
    && !/\s$/.test(text)
    && !/^(true|false|null|yes|no|on|off|~)$/i.test(text);
  return plain ? text : JSON.stringify(text);
}

/**
 * Find the preset's `config:` block, which is where its display fields live.
 *
 * These keys are ambiguous: the row has its own `name:` (the plugin package) and
 * the config block has another one (the display name). Only the config block is
 * the preset's identity, so the search starts there and stops at the first
 * dedent, which is how the loader nests these mappings.
 */
function findConfigBlock(lines, row) {
  for (let i = row.start + 1; i < row.end; i += 1) {
    const match = lines[i].match(/^([ \t]*)config:[ \t]*$/);
    if (match === null) continue;
    const configIndent = match[1].length;
    let end = row.end;
    for (let j = i + 1; j < row.end; j += 1) {
      if (lines[j].trim() === '') continue;
      if (indentOf(lines[j]) <= configIndent) {
        end = j;
        break;
      }
    }
    return { start: i, end, indent: configIndent };
  }
  return null;
}

/**
 * Find one scalar field that is a *direct* child of the config block.
 *
 * Only direct children count: a deeper `name:` belongs to a plugin row inside
 * `plugins:` (`- id: persona` / `name: '@deepseek-ai/dsh-persona'`), and
 * rewriting that would repoint the plugin at a different package.
 */
function findRowField(lines, row, key) {
  const block = findConfigBlock(lines, row);
  if (block === null) return null;

  // The indent of direct children: the shallowest non-blank line in the block.
  let childIndent = Infinity;
  for (let i = block.start + 1; i < block.end; i += 1) {
    if (lines[i].trim() === '') continue;
    childIndent = Math.min(childIndent, indentOf(lines[i]));
  }
  if (!Number.isFinite(childIndent)) return null;

  const pattern = new RegExp('^([ \\t]*)' + key + ':[ \\t]*(.*)$');
  for (let i = block.start + 1; i < block.end; i += 1) {
    if (indentOf(lines[i]) !== childIndent) continue;
    const match = lines[i].match(pattern);
    if (match === null) continue;
    if (match[2].trim() === '') {
      // An empty value is only a scalar slot if nothing is nested under it; a
      // `plugins:`-style block must never be flattened into text.
      const next = i + 1 < block.end ? lines[i + 1] : '';
      if (next.trim() !== '' && indentOf(next) > match[1].length) return null;
    }
    return { line: i, indent: match[1].length, value: match[2].trim() };
  }
  return null;
}

/**
 * Rewrite the preset's own scalar fields (`name`, `description`, `order`) in
 * place, as text.
 *
 * Only lines that already exist are touched: a field the row does not declare is
 * left alone rather than inserted, because guessing the right indentation and
 * neighbour would risk producing a patch the loader reads differently.
 *
 * @returns {{status: 'written'|'unchanged'|'no-row'|'not-found', changed: string[], backup?: string}}
 */
export async function updateRowFieldsInFile(file, presetId, fields) {
  if (!existsSync(file)) return { status: 'no-row', changed: [] };
  const original = await readFile(file, 'utf8');
  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  const lines = original.split(/\r?\n/);

  const row = findRow(lines, presetId);
  if (row === null) return { status: 'no-row', changed: [] };

  const changed = [];
  const missing = [];
  for (const [key, raw] of Object.entries(fields)) {
    if (raw === undefined) continue;
    const found = findRowField(lines, row, key);
    if (found === null) {
      missing.push(key);
      continue;
    }
    const next = yamlScalar(raw);
    // Keep the line's own trailing comment. It is the user's annotation about
    // that field ("我自己的备注"), not part of the value, and dropping it would
    // make this plugin quietly destroy something it promises to preserve.
    const { value: previousValue, comment } = splitTrailingComment(found.value);
    if (previousValue === next) continue;
    lines[found.line] = `${' '.repeat(found.indent)}${key}: ${next}${comment}`;
    changed.push(key);
  }

  if (changed.length === 0) {
    return { status: 'unchanged', changed, missing };
  }

  const { backup, pruned } = await writeBackup(file, original);
  await replaceFileAtomically(file, lines.join(eol));
  return { status: 'written', changed, missing, backup, pruned };
}

/**
 * Rewrite one preset row's persona body AND its display fields in a single pass.
 *
 * Saving a profile-declared preset used to be two independent file writes: the
 * persona first, then name/description/order. If the second one failed, the file
 * was left with a new body and the old metadata while the page reported failure —
 * a half-applied save the user has to reason about. Both edits are text
 * operations on the same line array, so they are applied here and written once.
 *
 * The refusal rules are unchanged and still come first: an inline or folded
 * `prefix:` aborts before anything is touched.
 *
 * @returns {{
 *   status: 'written'|'unchanged'|'no-row'|'no-persona'|'unsupported-scalar',
 *   changed?: string[], missing?: string[], backup?: string, pruned?: string[], detail?: string
 * }}
 */
export async function updatePresetRowInFile(file, presetId, personaText, fields = {}) {
  if (!existsSync(file)) return { status: 'no-row' };
  const original = await readFile(file, 'utf8');
  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  const lines = original.split(/\r?\n/);

  const row = findRow(lines, presetId);
  if (row === null) return { status: 'no-row' };

  const prefix = findPersonaPrefix(lines, row);
  if (prefix === null) return { status: 'no-persona' };
  if (prefix.indicator === null) {
    return {
      status: 'unsupported-scalar',
      detail: `the persona uses an inline value instead of a block ("prefix: ${prefix.inlineValue}"), so rewriting it as a block would change its meaning`,
    };
  }
  if (prefix.indicator === '>') {
    return {
      status: 'unsupported-scalar',
      detail: 'the persona is a ">" folded block, which joins every newline into a space; writing it back would collapse the paragraphs',
    };
  }

  // Body first: it changes the line count, so the field scan has to happen on
  // the array that already holds the new body.
  const body = indentBody(personaText, prefix.prefixIndent + 2);
  const withBody = [
    ...lines.slice(0, prefix.bodyStart),
    ...body,
    ...lines.slice(prefix.bodyEnd),
  ];
  const bodyChanged = withBody.join(eol) !== original;

  // Re-find the row: the body edit moved every line after it.
  const shiftedRow = findRow(withBody, presetId);
  if (shiftedRow === null) return { status: 'no-row' };

  const changed = bodyChanged ? ['persona'] : [];
  const missing = [];
  for (const [key, raw] of Object.entries(fields)) {
    if (raw === undefined) continue;
    const found = findRowField(withBody, shiftedRow, key);
    if (found === null) {
      missing.push(key);
      continue;
    }
    const next = yamlScalar(raw);
    const { value: previousValue, comment } = splitTrailingComment(found.value);
    if (previousValue === next) continue;
    withBody[found.line] = `${' '.repeat(found.indent)}${key}: ${next}${comment}`;
    changed.push(key);
  }

  if (changed.length === 0) return { status: 'unchanged', changed, missing };

  const next = withBody.join(eol);
  if (next === original) return { status: 'unchanged', changed: [], missing };

  const { backup, pruned } = await writeBackup(file, original);
  await replaceFileAtomically(file, next);
  return { status: 'written', changed, missing, backup, pruned };
}

/** Read the preset's own scalar fields, for building a diff. */
export function readRowFieldsFromText(text, presetId) {
  const lines = text.split(/\r?\n/);
  const row = findRow(lines, presetId);
  if (row === null) return null;
  const out = {};
  for (const key of ['name', 'description', 'order']) {
    const found = findRowField(lines, row, key);
    if (found !== null) out[key] = found.value;
  }
  return out;
}
