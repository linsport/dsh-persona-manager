/**
 * dsh-persona-manager — Host half.
 *
 * Manages the persona presets this plugin owns, and lists every other preset on
 * the machine read-only: the four the harness ships (standard, ptc, minimal,
 * cordis) and any an installed add-on declares.
 *
 * A preset becomes editable in exactly two ways:
 *
 *   - it was created here, so it lives in this plugin's own library file; or
 *   - it is a row the profile's own patch declares (a hand-written preset).
 *     Editing that one rewrites only its persona block, as text, so the file
 *     keeps its comments, quoting, ordering and loader expressions.
 *
 * Nothing else is ever written. In particular the bundled add-on presets belong
 * to their packages, so the page offers "Copy", not "Edit", for them.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { readPersonaFromFile, updatePresetRowInFile } from './profile-patch.js';

const PERSONA_PLUGIN_NAMES = new Set(['@deepseek-ai/dsh-persona', 'persona']);
/** The presets the harness ships; everything else is editable. */
const BUILTIN_PRESETS = new Set(['standard', 'chat', 'ptc', 'minimal', 'cordis']);

/**
 * Shipped presets that must not be offered as a base.
 *
 * A base supplies the tool surface, and `chat` supplies an unusual one: its
 * persona row sets `complete: true`, which makes the persona the ENTIRE system
 * prompt and suppresses every other section. Copying it would hand a user a
 * preset whose own persona text is the whole prompt, with no tool guidance
 * left — a failure they would only notice once the model stopped using tools.
 */
const NOT_A_BASE = new Set(['chat']);

/**
 * Which presets may serve as a base.
 *
 * The page only lists these in its selector, but the selector is a convenience,
 * not a rule: an imported JSON file names its own `basePreset`, and a hand-edited
 * file can name anything on the machine. The rule therefore lives here, where
 * every write path already goes through, and the page reads the same list back
 * from `state` instead of keeping a second copy.
 */
function isAllowedBase(id) {
  return BUILTIN_PRESETS.has(id) && !NOT_A_BASE.has(id);
}

/**
 * Display copy for the shipped presets.
 *
 * They publish no `name` or `description` of their own — the shipped page looks
 * the text up in its locale dictionaries instead. A plugin reading the roster
 * therefore sees nameless rows, so this table carries the same copy the
 * harness shows, in both languages.
 */
const BUILTIN_COPY = {
  standard: {
    zh: ['标准模式', '处理代码、文件和资料，适合大多数任务。Agent 会按需使用检索、编辑和终端等工具。'],
    en: ['Standard mode', 'Work with code, files, and information. Suitable for most tasks, with search, editing, terminal commands, and other tools available as needed.'],
  },
  chat: {
    zh: ['聊天模式', '接近 DeepSeek 网页端的对话体验：按需联网搜索、阅读链接后作答。不读写文件，也不运行命令。'],
    en: ['Chat mode', 'A conversation close to DeepSeek Chat on the web. It searches the web and reads links as needed, and does not read or change files or run commands.'],
  },
  ptc: {
    zh: ['PTC 模式', '包含标准模式的所有能力，更适合批量调用工具，并对结果进行筛选、整理、去重、统计或汇总的任务。'],
    en: ['PTC mode', 'Everything Standard mode does, tuned for calling tools in bulk and then filtering, tidying, de-duplicating, counting or summarising the results.'],
  },
  minimal: {
    zh: ['极简模式', 'Agent 使用终端和图片读取工具，并支持上下文压缩，适合测试和对比其基础表现。'],
    en: ['Minimal mode', 'The agent gets the terminal and image reading tools plus context compaction — useful for testing and comparing its baseline behaviour.'],
  },
  cordis: {
    zh: ['创造模式', '用对话定制 DSH：让 Agent 编写插件，添加新功能或界面；也能组合工具和提示词，创建自己的模式。'],
    en: ['Creator mode', 'Customise DSH by talking to it: have the agent write plugins, add features or UI, and compose tools and prompts into your own modes.'],
  },
};
const API_PREFIX = '/api/dsh-persona-manager';
const ACTIONS = ['state', 'export', 'create', 'update', 'delete', 'import', 'reload'];
const CSRF_HEADER = 'x-persona-manager';
const MAX_BODY_BYTES = 16 * 1024 * 1024;
const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;
const JS_TAG = 'tag:yaml.org,2002:js';

export const name = 'dsh-persona-manager';
export const inject = ['agentPresets', 'webServer'];

/* ------------------------------------------------------------------ paths */

function resolveDshHome() {
  const custom = process.env.DSH_HOME;
  if (typeof custom === 'string' && custom.trim() !== '') return custom.trim();
  return join(homedir(), '.dsh');
}

/**
 * Directories whose `node_modules` may hold the deployment's own packages.
 *
 * A Host plugin is linked into a profile, so a bare import resolves through the
 * plugin's checkout rather than the profile. `DSH_PROFILE_DIR` is set for shells
 * the profile spawns, not inside the Host process itself, so the profile
 * directory is also discovered from `$DSH_HOME/profiles/*`.
 */
function profileRoots() {
  const roots = [];
  const envProfile = process.env.DSH_PROFILE_DIR;
  if (typeof envProfile === 'string' && envProfile !== '') roots.push(envProfile);
  const home = resolveDshHome();
  const profilesDir = join(home, 'profiles');
  try {
    for (const entry of readdirSync(profilesDir, { withFileTypes: true })) {
      if (entry.isDirectory()) roots.push(join(profilesDir, entry.name));
    }
  } catch {
    /* no profiles directory: not a profile-launched Harness */
  }
  if (typeof process.execPath === 'string') roots.push(dirname(process.execPath));
  roots.push(join(home));
  return roots;
}

function libraryPath() {
  return join(resolveDshHome(), 'persona-manager', 'presets.json');
}

/* ------------------------------------------------------------------ store */

let writeQueue = Promise.resolve();

function enqueueWrite(task) {
  const next = writeQueue.then(task, task);
  writeQueue = next.then(
    () => {},
    () => {},
  );
  return next;
}

function emptyLibrary() {
  return { version: 1, presets: [], skipped: [], warnings: [] };
}

/**
 * The library file exists but cannot be read as a library.
 *
 * This must never be answered with an empty library. The page would then show
 * "no presets yet", the user would create one, and the write path — which
 * re-reads the file before saving — would persist only that new entry over
 * whatever the damaged file still held. Distinguishing "absent" from "damaged"
 * is the whole point: an absent file is a fresh install, a damaged one is data
 * to be rescued.
 */
class LibraryCorruptError extends Error {
  constructor(path, reason) {
    super(`the preset library at ${path} could not be read: ${reason}`);
    this.name = 'LibraryCorruptError';
    this.code = 'LIBRARY_CORRUPT';
    this.path = path;
    this.reason = reason;
  }
}

function normalizeEntry(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!ID_PATTERN.test(id)) return null;
  return {
    id,
    name: typeof raw.name === 'string' && raw.name.trim() !== '' ? raw.name.trim() : id,
    description: typeof raw.description === 'string' ? raw.description : '',
    order: Number.isFinite(raw.order) ? Number(raw.order) : 100,
    persona: typeof raw.persona === 'string' ? raw.persona : '',
    basePreset: typeof raw.basePreset === 'string' && raw.basePreset !== '' ? raw.basePreset : null,
    plugins: Array.isArray(raw.plugins) ? raw.plugins : [],
    createdAt: Number.isFinite(raw.createdAt) ? Number(raw.createdAt) : Date.now(),
    updatedAt: Number.isFinite(raw.updatedAt) ? Number(raw.updatedAt) : Date.now(),
  };
}

/**
 * Read the library.
 *
 * Three outcomes, deliberately distinct:
 *   - the file is absent: a fresh install, so an empty library is correct;
 *   - the file parses: its entries are normalised, and anything dropped is
 *     reported rather than silently discarded;
 *   - the file exists but does not parse or does not have the expected shape:
 *     throw, so no caller can mistake "unreadable" for "empty" and overwrite it.
 */
async function readLibrary() {
  const path = libraryPath();
  if (!existsSync(path)) return emptyLibrary();

  let text;
  try {
    text = await readFile(path, 'utf8');
  } catch (error) {
    // A missing file between the check and the read is still "fresh install";
    // anything else (permissions, a directory in the way) is a real failure.
    const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
    if (code === 'ENOENT') return emptyLibrary();
    throw new LibraryCorruptError(path, `the file could not be read (${code || errorMessage(error)})`);
  }

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new LibraryCorruptError(path, `it is not valid JSON (${errorMessage(error)})`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray(parsed.presets)) {
    throw new LibraryCorruptError(path, 'it has no "presets" array');
  }

  const presets = [];
  const skipped = [];
  const warnings = [];
  const seen = new Set();
  for (const [index, raw] of parsed.presets.entries()) {
    const entry = normalizeEntry(raw);
    if (entry === null) {
      // Report instead of dropping: a malformed record is still the user's
      // data, and telling them which one failed is the difference between a
      // recoverable mistake and a silent loss. It is also carried through to
      // the next write — reading is not licence to delete.
      const label = raw && typeof raw === 'object' && typeof raw.id === 'string' ? `"${raw.id}"` : `#${index}`;
      warnings.push(`preset ${label} in the library file has an unusable id and was skipped; the record is still in the file`);
      skipped.push(raw);
      continue;
    }
    if (seen.has(entry.id)) {
      warnings.push(`preset "${entry.id}" appears more than once in the library file; only the first copy is used`);
      skipped.push(raw);
      continue;
    }
    seen.add(entry.id);
    presets.push(entry);
  }
  return { version: 1, presets, skipped, warnings };
}

/**
 * Write the library atomically.
 *
 * Every save goes through a temporary file plus a rename. A rename that fails
 * on Windows (another handle holding the target open) is retried a few times
 * and then reported — it is never downgraded to a plain `writeFile`, because
 * that would leave a half-written library behind on a crash and turn a
 * recoverable failure into a destroyed file.
 */
async function writeLibrary(library) {
  const path = libraryPath();
  const dir = dirname(path);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const text = `${JSON.stringify({
    version: 1,
    // Records the reader could not normalise are written back untouched. A save
    // must not be the moment the plugin silently deletes something it merely
    // could not understand.
    presets: [...library.presets, ...(Array.isArray(library.skipped) ? library.skipped : [])],
  }, null, 2)}\n`;
  const nonce = randomUUID();
  const tmp = `${path}.${process.pid}.${nonce}.tmp`;
  await writeFile(tmp, text, 'utf8');
  const delays = [60, 200, 500];
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(tmp, path);
      return;
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
      const retryable = code === 'EPERM' || code === 'EACCES' || code === 'EEXIST';
      if (!retryable || attempt >= delays.length) {
        await unlink(tmp).catch(() => {});
        throw new Error(
          `the library file could not be replaced (${code || errorMessage(error)}). Nothing was written; the previous file is unchanged.`,
        );
      }
      // Windows can refuse a rename while another handle still holds the
      // target open. Wait briefly and try again rather than clobbering it.
      await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
    }
  }
}

/**
 * Keep a copy of a library file that could not be read, so a later repair (or
 * the user) still has the original bytes.
 *
 * Written next to the library rather than replacing it: the damaged file stays
 * exactly where it was, and this is a rescue copy beside it.
 */
async function preserveCorruptLibrary(path) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const rescue = `${path}.corrupt-${stamp}`;
  try {
    const original = await readFile(path, 'utf8');
    await writeFile(rescue, original, 'utf8');
    return rescue;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------ yaml loading */

let yamlModule;
let yamlLoadError;
let yamlAttempts = [];

/**
 * Resolve the `yaml` package the deployment already ships. A linked bundle
 * resolves to its checkout, so a bare import walks the wrong tree; ask the
 * deployment-provided roots explicitly instead of adding a dependency the user
 * would have to install.
 */
function loadYaml() {
  if (yamlModule !== undefined) return yamlModule;
  if (yamlLoadError !== undefined) throw yamlLoadError;
  const attempts = [];
  const tryResolve = (label, loader) => {
    try {
      const found = loader();
      attempts.push(`${label}: ok`);
      yamlModule = found;
      return true;
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : 'ERR';
      attempts.push(`${label}: ${code} ${errorMessage(error).split('\n')[0]}`);
      return false;
    }
  };

  const profileDir = process.env.DSH_PROFILE_DIR;
  const candidates = [];

  // Ask every discovered deployment root, profile first: the deployment ships
  // `yaml`, so this needs no dependency of the plugin's own.
  for (const root of profileRoots()) {
    candidates.push([`require@${root}`, () => createRequire(join(root, '__dsh_persona_manager__.cjs'))('yaml')]);
    candidates.push([
      `direct@${root}`,
      () => createRequire(join(root, 'node_modules', 'yaml', 'package.json'))('./dist/index.js'),
    ]);
  }
  // Last resort: the bundle's own resolution chain.
  candidates.push(['module', () => createRequire(import.meta.url)('yaml')]);

  for (const [label, loader] of candidates) {
    if (tryResolve(label, loader)) {
      yamlAttempts = attempts;
      return yamlModule;
    }
  }
  yamlAttempts = attempts;
  yamlLoadError = new Error(
    `The "yaml" package could not be resolved, so a base preset cannot be read. Tried ${attempts.join('; ')}`,
  );
  throw yamlLoadError;
}

/** Diagnostics for the settings page: which roots were tried for `yaml`. */
export function yamlDiagnostics() {
  return yamlAttempts.slice();
}

const JS_EXPR_TAG = {
  tag: JS_TAG,
  resolve: (source) => ({ __jsExpr: source }),
};

function parseDeclaredPlugins(text) {
  const mod = loadYaml();
  const YAML = mod.default ?? mod;
  const document = YAML.parse(text, { customTags: [JS_EXPR_TAG] });
  let list = null;
  if (Array.isArray(document)) list = document;
  else if (document !== null && typeof document === 'object' && Array.isArray(document.plugins)) {
    list = document.plugins;
  }
  if (list === null) throw new Error('the base preset document has no plugin list');
  return list;
}

function isJsExpr(value) {
  return value !== null && typeof value === 'object' && typeof value.__jsExpr === 'string';
}

/**
 * A read-only stand-in for the Loader context an `!!js` expression sees.
 *
 * The Loader evaluates these expressions against its own `ctx`, so common rows
 * read like `!!js "!ctx.get('profileContext')"`. Reproducing that needs a `get`
 * that resolves services; nothing else is exposed, so an expression cannot
 * reach a service method through this object.
 */
function expressionContext(ctx) {
  return {
    get(name) {
      try {
        return typeof ctx?.get === 'function' ? ctx.get(name) : undefined;
      } catch {
        // A service that refuses probe reads is the same as one that is absent
        // for the purpose of a boolean condition.
        return undefined;
      }
    },
  };
}

function evaluateJsExpr(source, ctx) {
  try {
    // Loader expressions see Node globals and the Loader context; a bare
    // `process.platform` check and a `ctx.get(...)` availability check are the
    // two common shapes. Anything needing loader-only helpers throws and the
    // caller decides what to do about it.
    const fn = new Function('ctx', `return (${source});`);
    return { ok: true, value: fn(expressionContext(ctx)) };
  } catch (error) {
    return { ok: false, error };
  }
}

/**
 * Turn a declared plugin list into a plain object list this plugin can register
 * dynamically. Loader `!!js` expressions cannot survive as functions, so each
 * one is evaluated once; a value that cannot be evaluated drops the row rather
 * than shipping a silently different tool surface.
 */
function materializePlugins(list, warnings, ctx) {
  const result = [];
  for (const raw of list) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const row = cloneJson(raw);
    let keep = true;
    if (isJsExpr(row.disabled)) {
      const evaluated = evaluateJsExpr(row.disabled.__jsExpr, ctx);
      if (evaluated.ok && typeof evaluated.value === 'boolean') row.disabled = evaluated.value;
      else if (evaluated.ok && evaluated.value === undefined) row.disabled = false;
      else {
        // A conditional row we cannot resolve: keep it disabled, never enabled.
        row.disabled = true;
        warnings.push(`row "${row.id ?? row.name ?? '?'}" has an unevaluated condition and was kept disabled`);
      }
    }
    if (row.config !== null && typeof row.config === 'object' && !Array.isArray(row.config)) {
      const cleaned = {};
      for (const [key, value] of Object.entries(row.config)) {
        if (isJsExpr(value)) {
          const evaluated = evaluateJsExpr(value.__jsExpr, ctx);
          if (evaluated.ok) cleaned[key] = evaluated.value;
          else {
            keep = false;
            warnings.push(`row "${row.id ?? row.name ?? '?'}" was dropped: config.${key} needs an expression this plugin cannot evaluate`);
            break;
          }
        } else {
          cleaned[key] = value;
        }
      }
      row.config = cleaned;
    }
    if (keep) result.push(row);
  }
  return result;
}

/* --------------------------------------------------------- plugin builders */

function cloneJson(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function isPersonaRow(row) {
  if (row === null || typeof row !== 'object') return false;
  if (typeof row.id === 'string' && row.id === 'persona') return true;
  return typeof row.name === 'string' && PERSONA_PLUGIN_NAMES.has(row.name);
}

function personaOf(plugins) {
  if (!Array.isArray(plugins)) return '';
  const row = plugins.find(isPersonaRow);
  if (row === undefined || row === null || typeof row !== 'object') return '';
  if (row.config === null || typeof row.config !== 'object') return '';
  return typeof row.config.prefix === 'string' ? row.config.prefix : '';
}

/** Replace (or add) the persona body inside a plugin list. */
function withPersona(plugins, personaText) {
  const list = cloneJson(Array.isArray(plugins) ? plugins : []);
  const index = list.findIndex(isPersonaRow);
  if (index >= 0) {
    const row = list[index];
    row.config = { ...(row.config && typeof row.config === 'object' ? row.config : {}) };
    row.config.prefix = personaText;
    return list;
  }
  list.unshift({ id: 'persona', name: '@deepseek-ai/dsh-persona', config: { prefix: personaText } });
  return list;
}

function errorMessage(error) {
  if (error instanceof Error) return error.message;
  return String(error);
}

function normalizePersona(text) {
  if (typeof text !== 'string') return '';
  return text.replace(/\r\n/g, '\n');
}

/* ------------------------------------------------------------------ plugin */

export function apply(ctx) {
  const agentPresets = ctx.agentPresets;
  const webServer = ctx.webServer;
  const log = typeof ctx.logger?.warn === 'function' ? (m) => ctx.logger.warn(m) : () => {};

  const state = {
    /** id -> disposer returned by agentPresets.register */
    registrations: new Map(),
    library: emptyLibrary(),
    warnings: [],
    ready: false,
    fatal: null,
    /** Non-null while the library file exists but cannot be read. */
    corrupt: null,
    /** Short-lived cache of the profile patch text used for origin detection. */
    patchText: undefined,
  };

  async function declaredPresets() {
    try {
      const rows = await agentPresets.list();
      return Array.isArray(rows) ? rows : [];
    } catch (error) {
      log(`persona-manager: cannot list presets: ${errorMessage(error)}`);
      return [];
    }
  }

  /* ---------------------------------------------------- profile declarations */

  /**
   * The profile patch files that carry this user's own declarations.
   *
   * A profile launched from a packaged app may not export `DSH_PROFILE_DIR`, so
   * the profiles directory is walked as well.
   */
  function profilePatchFiles() {
    const files = [];
    const profileDir = process.env.DSH_PROFILE_DIR;
    if (typeof profileDir === 'string' && profileDir !== '') {
      files.push(join(profileDir, 'cordis.patch.yml'));
    }
    const home = resolveDshHome();
    try {
      for (const entry of readdirSync(join(home, 'profiles'), { withFileTypes: true })) {
        if (entry.isDirectory()) files.push(join(home, 'profiles', entry.name, 'cordis.patch.yml'));
      }
    } catch {
      /* no profiles directory */
    }
    return files;
  }

  /**
   * The patch file this plugin is allowed to WRITE to.
   *
   * Reading may span every profile on the machine — that is how the page lists
   * what exists. Writing may not: with two profiles both declaring
   * `preset-whale`, "the first file that matches" is whichever the directory
   * listing happened to return, so an edit made in the desktop app could land
   * in another profile's config.
   *
   * The only trustworthy signal is `DSH_PROFILE_DIR`, which the Harness sets for
   * the profile it launched. When it is absent this refuses rather than guessing.
   */
  function activeProfilePatchFile() {
    const profileDir = process.env.DSH_PROFILE_DIR;
    if (typeof profileDir !== 'string' || profileDir.trim() === '') {
      throw new Error(
        'this Harness did not report which profile it is running (DSH_PROFILE_DIR is unset), so this plugin cannot tell '
          + 'which cordis.patch.yml belongs to it. Nothing was written. With more than one profile on this machine, '
          + 'guessing could edit the wrong one — edit that row by hand, or launch the desktop app from its own profile.',
      );
    }
    const file = join(profileDir.trim(), 'cordis.patch.yml');
    if (!existsSync(file)) {
      throw new Error(`this profile has no patch file at ${file}, so there is nothing to write into. Nothing was written.`);
    }
    return file;
  }

  /**
   * Does this profile's own patch declare `preset-<id>`?
   *
   * Matches the row form only, so a preset id that merely appears inside someone's
   * persona text is not mistaken for a declaration.
   */
  function profileDeclares(presetId) {
    const needle = 'preset-' + presetId;
    const rowPattern = new RegExp('^\\s*-\\s*id:\\s*' + needle + '\\s*$', 'm');
    const cache = state.patchText;
    if (cache !== undefined && Date.now() - cache.at < 2000) {
      return rowPattern.test(cache.text);
    }
    const parts = [];
    for (const file of profilePatchFiles()) {
      try {
        parts.push(readFileSync(file, 'utf8'));
      } catch {
        /* absent file: nothing declared there */
      }
    }
    const text = parts.join('\n');
    state.patchText = { at: Date.now(), text };
    return rowPattern.test(text);
  }

  /**
   * Publish library entries through `agentPresets`.
   *
   * An entry that the profile itself declares (or that a bundle declares) is
   * already live; registering a second one under the same id would collide. Such
   * an entry only registers when no declaration currently claims its id, which is
   * the case for presets created here and for bundle presets this plugin shadows.
   */
  async function registerAll() {
    const declared = await declaredPresets();
    const declaredIds = new Set();
    for (const row of declared) {
      const id = typeof row === 'string' ? row : row?.id;
      if (typeof id === 'string') declaredIds.add(id);
    }
    for (const [id, dispose] of state.registrations) {
      try {
        await dispose();
      } catch {
        /* a failed teardown must not block the rest */
      }
      // `declaredIds` is a Set: `delete obj[key]` would silently do nothing and
      // leave the id marked as declared, so the entry would never re-register.
      declaredIds.delete(id);
    }
    state.registrations = new Map();

    const failures = [];
    for (const entry of state.library.presets) {
      if (declaredIds.has(entry.id) && state.registrations.has(entry.id) === false) {
        // The declaration itself is the live one; nothing to publish.
        continue;
      }
      try {
        const dispose = await agentPresets.register({
          id: entry.id,
          name: entry.name,
          description: entry.description,
          order: entry.order,
          plugins: withPersona(entry.plugins, entry.persona),
        });
        state.registrations.set(entry.id, typeof dispose === 'function' ? dispose : async () => {});
      } catch (error) {
        failures.push({ id: entry.id, error: errorMessage(error) });
      }
    }
    state.fatal = null;
    return failures;
  }

  /**
   * Reload the library and republish every entry.
   *
   * A damaged library file must not become an empty one. When the read fails
   * the plugin goes into a read-only degraded state instead: nothing is
   * registered from the file, every write is refused, and the page says what
   * happened and where the rescue copy is. Rescuing beats guessing — a write on
   * top of an unreadable file is what turns "damaged" into "gone".
   */
  async function reload() {
    try {
      state.library = await readLibrary();
      state.corrupt = null;
    } catch (error) {
      if (!(error instanceof LibraryCorruptError)) throw error;
      // Keep the previous in-memory entries registered; they are the last known
      // good state and the user can still read them on the page.
      const rescue = await preserveCorruptLibrary(error.path);
      state.corrupt = { path: error.path, reason: error.reason, rescue };
      state.ready = true;
      state.warnings = [
        `${error.message}. The plugin is read-only until this is fixed — nothing will be written over the file.`
          + (rescue === null ? '' : ` A copy of the unreadable file was kept at ${rescue}.`),
      ];
      log(`persona-manager: ${error.message}`);
      return [];
    }
    const failures = await registerAll();
    state.ready = true;
    state.warnings = [
      ...state.library.warnings,
      ...failures.map((row) => `${row.id}: ${row.error}`),
    ];
    return failures;
  }

  /** Refuse a write while the library file is unreadable. */
  function assertWritable() {
    if (state.corrupt !== null) {
      throw new Error(
        `the preset library could not be read (${state.corrupt.reason}), so nothing can be saved yet. `
          + 'Fix or move that file, then press Refresh. Nothing has been overwritten.',
      );
    }
  }

  async function baseSnapshot(basePresetId) {
    // A base is a rule, not a UI hint: an imported JSON file names its own base,
    // so the check has to live on this side of the wire. Refusing here is what
    // stops a hand-made file from giving a general persona a narrow, unintended
    // tool surface.
    if (!isAllowedBase(basePresetId)) {
      const why = NOT_A_BASE.has(basePresetId)
        ? 'its persona replaces the entire system prompt, so a copy would lose all tool guidance'
        : 'it is not one of the shipped presets, so its tool surface is not a general-purpose one';
      throw new Error(
        `preset "${basePresetId}" cannot be used as a base: ${why}. Use "standard" or "ptc" instead.`,
      );
    }
    const document = await agentPresets.readDocument(basePresetId);
    const content = typeof document?.content === 'string' ? document.content : '';
    if (content.trim() === '') throw new Error(`base preset "${basePresetId}" has no readable composition`);
    const warnings = [];
    const plugins = materializePlugins(parseDeclaredPlugins(content), warnings, ctx);
    if (plugins.length === 0) throw new Error(`base preset "${basePresetId}" produced an empty plugin list`);
    return { plugins, persona: personaOf(plugins), warnings };
  }

  /* ---------------------------------------------------------------- views */

  /**
   * Build the page's view of every preset on this machine.
   *
   * Three sources are merged into two lists:
   *   - `managed`: everything the user may edit. Library entries come first, then
   *     any other declared preset that is not one of the shipped ones, read
   *     out of its own declaration so the page shows its real persona text.
   *   - `builtin`: the ones the harness ships, read-only.
   *
   * `origin` tells the page where a save will land: `library` for a preset this
   * plugin owns, `profile` for a row the profile declares, `bundle` for a preset
   * that arrives with an installed package.
   */
  async function managedView(extraWarnings) {
    const declared = await declaredPresets();
    const declaredById = new Map();
    for (const row of declared) {
      const id = typeof row === 'string' ? row : row?.id;
      if (typeof id === 'string') declaredById.set(id, row);
    }

    const managed = [];
    const builtin = [];
    const covered = new Set();

    // Library entries first: they are the ones this plugin owns outright.
    for (const entry of state.library.presets.slice().sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))) {
      const live = declaredById.get(entry.id);
      covered.add(entry.id);
      managed.push({
        id: entry.id,
        name: entry.name,
        description: entry.description,
        order: entry.order,
        basePreset: entry.basePreset,
        persona: entry.persona,
        createdAt: entry.createdAt,
        updatedAt: entry.updatedAt,
        active: state.registrations.has(entry.id) || declaredById.has(entry.id),
        broken: typeof live?.broken === 'string' ? live.broken : null,
        pluginCount: entry.plugins.length,
        origin: entry.shadowOf ?? 'library',
        editable: true,
      });
    }

    // Every other declared preset. Two of these are read-only — the four the
    // harness ships, and anything an installed package declares — while a row in
    // this profile's own patch is the user's and can be edited in place.
    for (const row of declared) {
      const id = typeof row === 'string' ? row : row?.id;
      if (typeof id !== 'string' || covered.has(id)) continue;
      const meta = {
        id,
        name: typeof row?.name === 'string' ? row.name : id,
        description: typeof row?.description === 'string' ? row.description : '',
        isDefault: row?.isDefault === true,
        broken: typeof row?.broken === 'string' ? row.broken : null,
        order: Number.isFinite(row?.order) ? row.order : 0,
      };
      if (BUILTIN_PRESETS.has(id)) {
        // A shipped preset publishes no name or description; supply the same
        // copy the harness itself shows, rather than leaving the card blank.
        const copy = BUILTIN_COPY[id];
        builtin.push({
          ...meta,
          name: copy !== undefined ? copy.zh[0] : id,
          description: copy !== undefined ? copy.zh[1] : '',
          names: copy !== undefined ? { zh: copy.zh[0], en: copy.en[0] } : undefined,
          descriptions: copy !== undefined ? { zh: copy.zh[1], en: copy.en[1] } : undefined,
          kind: 'shipped',
        });
        continue;
      }
      if (!profileDeclares(id)) {
        // Arrives with an installed package; its row belongs to that package.
        builtin.push({ ...meta, kind: 'bundled' });
        continue;
      }
      // A row this profile declares: editable, and saved as text into that row.
      covered.add(id);
      const detail = await readPresetDetail(id);
      managed.push({
        ...meta,
        basePreset: null,
        // This row carries its plugin list inline, so it never came "from" a
        // base preset: there is no base to show and none that could be changed
        // by this page. The flag tells the editor to lock the selector instead
        // of offering a choice that a save would silently discard.
        basePresetLocked: true,
        persona: detail.persona,
        pluginCount: detail.pluginCount,
        createdAt: null,
        updatedAt: null,
        active: true,
        origin: 'profile',
        editable: true,
      });
    }

    return {
      ok: true,
      ready: state.ready,
      managed,
      builtin: builtin.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id)),
      warnings: extraWarnings ?? state.warnings,
      libraryPath: libraryPath(),
      // The base rule, sent to the page so the selector and the Host cannot
      // drift apart. `allowedBases` is the whole answer: an id in this list may
      // be chosen, anything else will be refused on save.
      allowedBases: [...BUILTIN_PRESETS].filter(isAllowedBase),
      // Non-null while the library file is unreadable. The page uses this to
      // switch to a read-only banner instead of offering buttons that would
      // only fail — or, worse, that would write over the damaged file.
      corrupt: state.corrupt,
      yaml: yamlAttempts.slice(),
      yamlReady: yamlModule !== undefined,
    };
  }

  /** Read a declared preset's persona body and plugin count for display. */
  async function readPresetDetail(presetId) {
    try {
      const document = await agentPresets.readDocument(presetId);
      const content = typeof document?.content === 'string' ? document.content : '';
      if (content.trim() === '') return { persona: '', pluginCount: 0 };
      const plugins = parseDeclaredPlugins(content);
      return { persona: personaOf(plugins), pluginCount: plugins.length };
    } catch (error) {
      log(`persona-manager: cannot read preset "${presetId}": ${errorMessage(error)}`);
      return { persona: '', pluginCount: 0 };
    }
  }

  /* ------------------------------------------------------------ mutations */

  function assertId(id, currentId) {
    if (typeof id !== 'string' || !ID_PATTERN.test(id)) {
      throw new Error('id must use lowercase letters, digits and hyphens, and start with a letter or digit');
    }
    if (currentId !== undefined && id === currentId) return;
    if (state.library.presets.some((entry) => entry.id === id)) {
      throw new Error(`preset "${id}" already exists`);
    }
  }

  function buildMeta(input, previous) {
    return {
      id: typeof input.id === 'string' ? input.id.trim() : previous?.id,
      name: typeof input.name === 'string' && input.name.trim() !== ''
        ? input.name.trim()
        : previous?.name ?? '',
      description: typeof input.description === 'string' ? input.description : previous?.description ?? '',
      order: Number.isFinite(Number(input.order))
        ? Number(input.order)
        : previous?.order ?? 100,
      createdAt: previous?.createdAt ?? Date.now(),
      updatedAt: Date.now(),
    };
  }

  async function createPreset(input) {
    const meta = buildMeta(input, null);
    assertId(meta.id, undefined);
    const basePresetId = typeof input.basePreset === 'string' && input.basePreset !== ''
      ? input.basePreset
      : '';
    let plugins;
    let persona;
    let warnings = [];
    if (basePresetId !== '') {
      const snapshot = await baseSnapshot(basePresetId);
      plugins = snapshot.plugins;
      warnings = snapshot.warnings;
      persona = normalizePersona(input.persona) || snapshot.persona;
    } else if (Array.isArray(input.plugins) && input.plugins.length > 0) {
      plugins = cloneJson(input.plugins);
      persona = normalizePersona(input.persona);
    } else {
      throw new Error('choose a base preset: it supplies the tool surface a persona runs on');
    }
    const entry = {
      ...meta,
      name: meta.name || meta.id,
      persona,
      basePreset: basePresetId || null,
      plugins: withPersona(plugins, persona),
    };
    await enqueueWrite(async () => {
      const current = await readLibrary();
      // Re-check inside the queue: `assertId` ran before the write was queued,
      // and two creates for the same id can both pass it. The queue is the only
      // place where the check sees the latest file, so the second one has to be
      // refused here — otherwise the file gains a duplicate id that the reader
      // then has to skip.
      if (current.presets.some((row) => row.id === entry.id)) {
        throw new Error(`preset "${entry.id}" already exists`);
      }
      current.presets.push(entry);
      await writeLibrary(current);
    });
    await reload();
    return managedView(warnings);
  }

  /**
   * Save an edit to a preset, writing it back to where the preset lives.
   *
   * Three paths, tried in order:
   *   1. **Library entry** — the plugin's own file, always writable.
   *   2. **Profile declaration row** — the persona is replaced in place through
   *      the config editor, so the preset keeps its id and everything else in the
   *      row survives.
   *   3. **Bundle-declared preset** — the row belongs to another package, so the
   *      edit is kept here and registered under the same id, shadowing the
   *      original. Deleting the entry restores the bundled preset.
   */
  async function updatePreset(input) {
    const id = typeof input.id === 'string' ? input.id.trim() : '';
    if (id === '') throw new Error('a preset id is required');
    if (BUILTIN_PRESETS.has(id)) throw new Error(`preset "${id}" ships with the harness and cannot be edited`);

    const persona = normalizePersona(input.persona);
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    const description = typeof input.description === 'string' ? input.description : undefined;
    const order = Number.isFinite(Number(input.order)) ? Number(input.order) : undefined;

    // 1. A preset this plugin already owns.
    const previous = state.library.presets.find((entry) => entry.id === id);
    if (previous !== undefined) {
      const meta = buildMeta({ ...input, id: previous.id }, previous);
      meta.id = previous.id;
      let plugins = previous.plugins;
      let warnings = [];
      let nextPersona = persona === '' && input.persona === undefined ? previous.persona : persona;
      const nextBase = typeof input.basePreset === 'string' && input.basePreset !== ''
        ? input.basePreset
        : previous.basePreset;
      if (nextBase !== null && nextBase !== previous.basePreset) {
        const snapshot = await baseSnapshot(nextBase);
        plugins = snapshot.plugins;
        warnings = snapshot.warnings;
        if (nextPersona === '') nextPersona = snapshot.persona;
      }
      const entry = {
        ...meta,
        name: meta.name || previous.name || previous.id,
        persona: nextPersona,
        basePreset: nextBase,
        plugins: withPersona(plugins, nextPersona),
        shadowOf: previous.shadowOf ?? null,
      };
      await enqueueWrite(async () => {
        const current = await readLibrary();
        const index = current.presets.findIndex((row) => row.id === previous.id);
        if (index < 0) throw new Error(`preset "${previous.id}" disappeared from the library`);
        current.presets[index] = entry;
        await writeLibrary(current);
      });
      await reload();
      return managedView(warnings);
    }

    // 2. A preset this profile's own patch declares (e.g. a hand-written one).
    //    Only the persona block and this preset's own display fields are
    //    rewritten, as text, so the row keeps its comments, quoting, ordering and
    //    expressions. Its `basePreset` is deliberately not written: the row
    //    carries its plugin list inline, so there is no base to record.
    if (profileDeclares(id)) {
      const target = activeProfilePatchFile();
      // An absent `persona` field means "leave the body alone"; an empty string
      // means "the user cleared the box and wants it empty". The page always
      // sends the field, so treating '' as absent made a cleared body come back
      // on the next save.
      const nextPersona = input.persona === undefined
        ? (await readPersonaFromFile(target, id)) ?? ''
        : persona;

      const fields = {};
      if (name !== '') fields.name = name;
      if (description !== undefined) fields.description = description;
      if (order !== undefined) fields.order = order;

      // One write, not two. The body and the display fields are edits to the
      // same row, and doing them in sequence meant a failure on the second left
      // the file with a new body and old metadata while the page reported an
      // error — a half-applied save the user would have to untangle by hand.
      const result = await updatePresetRowInFile(target, id, nextPersona, fields);
      if (result.status === 'unsupported-scalar') {
        // Refusing is the whole point: a "successful" write here would collapse
        // the user's paragraphs and they would only notice next session.
        throw new Error(
          `preset "${id}": ${result.detail}. Nothing was written — edit that block by hand in cordis.patch.yml, or copy the preset and save it as a new one.`,
        );
      }
      if (result.status !== 'written' && result.status !== 'unchanged') {
        throw new Error(
          `preset "${id}" is declared by this profile, but its persona block could not be located in the patch file. Nothing was written.`,
        );
      }

      const warnings = [];
      if (Array.isArray(result.missing) && result.missing.length > 0) {
        warnings.push(
          `the row does not declare ${result.missing.join(', ')}, so ${
            result.missing.length === 1 ? 'that field was' : 'those fields were'
          } not written`,
        );
      }
      await reload();
      return managedView(warnings);
    }

    // 3. Anything else on this machine is read-only here.
    throw new Error(
      `preset "${id}" is provided by an installed plugin and is read-only. Use "Copy" to make an editable persona from it.`,
    );
  }

  /**
   * Remove a preset this plugin owns.
   *
   * Only library entries can be deleted. A preset declared by the profile or by a
   * bundled add-on is that file's own row, so this refuses rather than editing
   * someone else's declaration; the page says where it lives instead.
   */
  async function deletePreset(id) {
    if (BUILTIN_PRESETS.has(id)) throw new Error(`preset "${id}" ships with the harness and cannot be deleted`);
    const target = state.library.presets.find((entry) => entry.id === id);
    if (target === undefined) {
      if (profileDeclares(id)) {
        throw new Error(
          `preset "${id}" is declared by this profile's own patch file, so it is not this plugin's to delete. Remove its "- id: preset-${id}" row from the profile patch, or copy it into a preset you own first.`,
        );
      }
      throw new Error(
        `preset "${id}" is provided by an installed plugin and cannot be deleted here.`,
      );
    }
    await enqueueWrite(async () => {
      const current = await readLibrary();
      current.presets = current.presets.filter((row) => row.id !== id);
      await writeLibrary(current);
    });
    await reload();
    return managedView([]);
  }

  /**
   * Build the export payload for one preset, or for every preset this page can
   * edit when no id is given.
   *
   * What a backup needs is the persona body plus the few facts required to put
   * the preset back: its id, display name, description, order and the base whose
   * tool surface it was built on. The plugin snapshot is deliberately left out —
   * it is a large stale copy of another preset, and `import` rebuilds it from
   * `basePreset` anyway.
   *
   * A preset this profile declares carries its plugin list inline, so it has no
   * base of its own. Importing it needs one, so it is recorded as "standard" and
   * flagged, rather than being silently left out of the backup.
   */
  async function exportPayload(input) {
    const wanted = typeof input?.id === 'string' && input.id !== '' ? input.id : null;
    const view = await managedView();
    const rows = wanted === null ? view.managed : view.managed.filter((row) => row.id === wanted);
    if (wanted !== null && rows.length === 0) {
      throw new Error(`preset "${wanted}" is not one this page can export`);
    }
    const presets = rows.map((row) => {
      const base = typeof row.basePreset === 'string' && row.basePreset !== '' ? row.basePreset : 'standard';
      const out = {
        id: row.id,
        name: typeof row.name === 'string' && row.name !== '' ? row.name : row.id,
        description: typeof row.description === 'string' ? row.description : '',
        order: Number.isFinite(row.order) ? row.order : 100,
        persona: typeof row.persona === 'string' ? row.persona : '',
        basePreset: base,
      };
      if (base !== row.basePreset) out.basePresetGuessed = true;
      return out;
    });
    return { ok: true, version: 1, exportedAt: new Date().toISOString(), presets };
  }

  async function importLibrary(payload) {
    const rows = Array.isArray(payload?.presets)
      ? payload.presets
      : Array.isArray(payload) ? payload : null;
    if (rows === null) throw new Error('the imported file has no "presets" array');
    const prepared = [];
    const warnings = [];
    for (const raw of rows) {
      const meta = buildMeta(raw, null);
      // Restoring a backup onto the machine it came from re-imports ids that are
      // already here, so an existing library entry is overwritten rather than
      // rejected. A read-only preset is a different matter: its row belongs to
      // the harness or to this profile's patch, so importing it would be a
      // silent no-op. It is skipped with a warning instead of failing the whole
      // file, because one unportable preset must not cost the other rows.
      const existing = state.library.presets.find((entry) => entry.id === meta.id);
      if (BUILTIN_PRESETS.has(meta.id)) {
        warnings.push(`preset "${meta.id}" ships with the harness and was skipped`);
        continue;
      }
      if (existing === undefined && profileDeclares(meta.id)) {
        warnings.push(`preset "${meta.id}" is declared by this profile's patch file and was skipped`);
        continue;
      }
      assertId(meta.id, existing?.id);
      const basePresetId = typeof raw.basePreset === 'string' ? raw.basePreset : '';
      if (basePresetId === '') {
        throw new Error(`preset "${meta.id}" has no basePreset, so its tool surface cannot be rebuilt`);
      }
      const snapshot = await baseSnapshot(basePresetId);
      warnings.push(...snapshot.warnings);
      const persona = normalizePersona(raw.persona) || snapshot.persona;
      prepared.push({
        ...meta,
        name: meta.name || meta.id,
        persona,
        basePreset: basePresetId,
        plugins: withPersona(snapshot.plugins, persona),
      });
    }
    await enqueueWrite(async () => {
      const current = await readLibrary();
      const byId = new Map(current.presets.map((row) => [row.id, row]));
      for (const entry of prepared) byId.set(entry.id, entry);
      current.presets = [...byId.values()];
      await writeLibrary(current);
    });
    await reload();
    return managedView(warnings);
  }

  /* ------------------------------------------------------------- transport */

  function sendJson(response, statusCode, value) {
    response.writeHead(statusCode, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    });
    response.end(JSON.stringify(value));
  }

  function readBody(request) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let bytes = 0;
      request.on('data', (chunk) => {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        bytes += buffer.length;
        if (bytes > MAX_BODY_BYTES) {
          reject(new Error('request body is too large'));
          request.destroy();
          return;
        }
        chunks.push(buffer);
      });
      request.on('end', () => {
        if (bytes === 0) {
          resolve(null);
          return;
        }
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch {
          reject(new Error('request body is not valid JSON'));
        }
      });
      request.on('error', reject);
    });
  }

  function isLoopback(address) {
    if (typeof address !== 'string') return false;
    return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
  }

  function isTrustedRequest(request) {
    if (request.headers[CSRF_HEADER] !== '1') return false;
    if (!isLoopback(request.socket?.remoteAddress)) return false;
    const site = request.headers['sec-fetch-site'];
    if (site !== undefined && site !== 'same-origin') return false;
    return true;
  }

  async function routeRead(action) {
    if (action === 'state') return managedView();
    if (action === 'export') return exportPayload(null);
    throw new Error(`unknown action "${action}"`);
  }

  async function routeWrite(action, payload) {
    switch (action) {
      case 'create':
        assertWritable();
        return createPreset(payload);
      case 'update':
        assertWritable();
        return updatePreset(payload);
      case 'delete':
        assertWritable();
        return deletePreset(typeof payload.id === 'string' ? payload.id : '');
      case 'import':
        assertWritable();
        return importLibrary(payload);
      case 'export':
        return exportPayload(payload);
      case 'reload':
        await reload();
        // No override: a reload's whole point is to surface whatever state the
        // file is in now, including "this library could not be read".
        return managedView();
      default:
        throw new Error(`unknown action "${action}"`);
    }
  }

  async function handle(request, response, action) {
    try {
      if (!isTrustedRequest(request)) {
        sendJson(response, 403, { ok: false, error: 'request rejected: not a same-origin local request' });
        return;
      }
      if (request.method === 'GET' || request.method === 'HEAD') {
        if (!state.ready) await reload();
        sendJson(response, 200, await routeRead(action));
        return;
      }
      if (request.method !== 'POST') {
        response.writeHead(405, { allow: 'GET, POST' });
        response.end();
        return;
      }
      const payload = (await readBody(request)) ?? {};
      sendJson(response, 200, await routeWrite(action, payload));
    } catch (error) {
      sendJson(response, 400, { ok: false, error: errorMessage(error) });
    }
  }

  ctx.effect(() => {
    const disposers = [];
    for (const action of ACTIONS) {
      disposers.push(
        webServer.register({
          kind: 'exact',
          path: `${API_PREFIX}/${action}`,
          handler: (request, response) => handle(request, response, action),
        }),
      );
    }
    return () => {
      for (const dispose of disposers) {
        try {
          dispose();
        } catch {
          /* ignore */
        }
      }
    };
  }, 'dsh-persona-manager: routes');

  ctx.effect(
    () => () => {
      for (const [, dispose] of state.registrations) {
        try {
          dispose();
        } catch {
          /* ignore */
        }
      }
      state.registrations = new Map();
    },
    'dsh-persona-manager: presets',
  );

  reload().catch((error) => {
    state.ready = true;
    state.fatal = errorMessage(error);
    state.warnings = [state.fatal];
    log(`persona-manager: initial load failed: ${state.fatal}`);
  });
}
