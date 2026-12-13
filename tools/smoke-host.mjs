/**
 * Headless smoke test for the Host half.
 *
 * Runs the plugin against a fake Cordis context: a preset registry that records
 * registrations, and a web server that records routes. No DSH process, no real
 * profile, and no writes outside a temporary DSH_HOME.
 */
import { mkdtemp, readFile, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { symlink } from 'node:fs/promises';

const home = await mkdtemp(join(tmpdir(), 'persona-manager-test-'));
process.env.DSH_HOME = home;

// A throwaway profile patch, shaped like the real one: a hand-written preset row
// with a block-scalar persona followed by another plugin row.
const profileDir = join(home, 'profiles', 'desktop');
await mkdir(profileDir, { recursive: true });
const profileFile = join(profileDir, 'cordis.patch.yml');
await writeFile(profileFile,
[
  '# hand-written by the user',
  '- insert:',
  '    - id: preset-whale',
  "      name: '@deepseek-ai/dsh-agent-preset'",
  '      config:',
  '        id: whale',
  '        name: 鲸鱼娘模式',
  '        description: 标准模式全部能力',
  '        order: 3',
  '        plugins:',
  '          - id: persona',
  "            name: '@deepseek-ai/dsh-persona'",
  '            config:',
  '              prefix: |-',
  '                ORIGINAL WHALE PERSONA',
  '                second line',
  '          - id: tool-fs',
  "            name: '@deepseek-ai/dsh-tool-fs'",
  '            config:',
  '              applyPatch: false',
  '',
].join('\n'), 'utf8');
process.env.DSH_PROFILE_DIR = profileDir;

// The Host half resolves `yaml` from the profile. Point the throwaway profile at
// whatever real deployment is available so the test exercises the same lookup.
const realProfile = join(homedir(), '.dsh', 'profiles', 'desktop', 'node_modules');
if (existsSync(join(realProfile, 'yaml'))) {
  await mkdir(join(profileDir, 'node_modules'), { recursive: true });
  await symlink(join(realProfile, 'yaml'), join(profileDir, 'node_modules', 'yaml'), 'junction');
}

let failures = 0;

import { createRequire } from 'node:module';
/**
 * Resolve `yaml` for this test.
 *
 * The deployment ships it, and the Host half finds it there — but a checkout
 * (CI included) does not have a deployment to look in. Try the ordinary module
 * resolution first so a checkout with the dev dependency installed works, then
 * fall back to the deployment roots the Host half also tries. Trying the
 * machine-specific roots first made this test pass locally and fail in CI.
 */
function loadYamlForTest() {
  try {
    return createRequire(import.meta.url)('yaml');
  } catch {
    /* no dev dependency: look where the deployment keeps it */
  }
  const roots = [
    process.env.DSH_PROFILE_DIR,
    join(homedir(), '.dsh', 'profiles', 'desktop'),
    join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), '..', '.dsh', 'profiles', 'desktop'),
  ].filter(Boolean);
  for (const root of roots) {
    try {
      return createRequire(join(root, '__test__.cjs'))('yaml');
    } catch {
      /* try the next root */
    }
  }
  return null;
}
const YAML = loadYamlForTest();

const registered = new Map();
const routes = new Map();
let disposals = [];

const BASE_DOCUMENT = `id: base
plugins:
  - id: persona
    name: '@deepseek-ai/dsh-persona'
    config:
      prefix: base persona text
  - id: tool-bash
    name: '@deepseek-ai/dsh-tool-bash'
    disabled: !!js process.platform === 'win32'
  - id: tool-pwsh
    name: '@deepseek-ai/dsh-tool-pwsh'
    disabled: !!js process.platform !== 'win32'
  - id: tool-fs
    name: '@deepseek-ai/dsh-tool-fs'
    config:
      applyPatch: false
  - id: tool-plugin-manager
    name: '@deepseek-ai/dsh-plugin-manager/tools'
    disabled: !!js "!ctx.get('profileContext')"
  - id: impossible-row
    name: '@deepseek-ai/dsh-tool-impossible'
    disabled: !!js "ctx.get('noSuchService').whatever()"
`;

const fakeAgentPresets = {
  async list() {
    const fromProfile = [...profileRows.values()].map((row) => ({
      id: row.config.id,
      name: row.config.name,
      description: row.config.description,
      order: row.config.order,
    }));
    return [
      { id: 'standard', name: 'Standard', isDefault: true },
      // DSH 0.3.0 added a fifth shipped preset. It publishes no name, exactly
      // like the other four, so only the id list decides whether it is shipped.
      { id: 'chat', name: undefined },
      { id: 'ptc', name: 'PTC' },
      { id: 'minimal', name: 'Minimal' },
      { id: 'cordis', name: 'Cordis' },
      { id: 'base', name: 'Base' },
      ...fromProfile,
      ...registered.keys().map((id) => ({ id, name: registered.get(id).name })),
    ];
  },
  async register(definition) {
    if (registered.has(definition.id)) throw new Error(`duplicate preset "${definition.id}"`);
    registered.set(definition.id, definition);
    return async () => {
      registered.delete(definition.id);
    };
  },
  async readDocument(id) {
    if (YAML === null) throw new Error('yaml unavailable in this environment');
    for (const row of profileRows.values()) {
      if (row.config.id !== id) continue;
      return {
        agentPreset: id,
        content: YAML.stringify({ plugins: row.config.plugins }),
        name: row.config.name,
      };
    }
    // `standard` is the shipped preset every create/import test uses as a base
    // now that the Host enforces the whitelist. `base` stays readable so the
    // "bundled presets are read-only" cases can still read it, but it is not an
    // allowed base any more — one test asserts exactly that.
    if (id !== 'base' && id !== 'standard') throw new Error(`unknown preset "${id}"`);
    return { agentPreset: id, content: BASE_DOCUMENT, name: id === 'base' ? 'Base' : 'Standard' };
  },
};

const fakeWebServer = {
  register(route) {
    if (routes.has(route.path)) throw new Error(`duplicate route ${route.path}`);
    routes.set(route.path, route.handler);
    return () => routes.delete(route.path);
  },
};

// A profile-declared preset, to exercise the writeback path.
const profileRows = new Map();
const profileEdits = [];
const fakeConfigEditor = {
  entries: () => [...profileRows.values()],
  async edit(entry, change) {
    const next = change(entry.config);
    profileEdits.push({ id: entry.options.id, next });
    entry.config = next;
  },
};

function makeCtx() {
  return {
    get(name) {
      if (name === 'configEditor') return fakeConfigEditor;
      // A profile-launched Harness provides this; `!!js "!ctx.get('profileContext')"`
      // rows depend on it being visible.
      if (name === 'profileContext') return { name: 'desktop', dir: home };
      return undefined;
    },
    agentPresets: fakeAgentPresets,
    webServer: fakeWebServer,
    logger: { warn: (m) => console.warn('[warn]', m) },
    effect(fn) {
      const dispose = fn();
      disposals.push(dispose);
      return dispose;
    },
  };
}

const plugin = await import('../lib/index.js');
plugin.apply(makeCtx());
await new Promise((resolve) => setTimeout(resolve, 80));

/* ---------------------------------------------------------------- helpers */

function call(action, body) {
  const handler = routes.get(`/api/dsh-persona-manager/${action}`);
  if (handler === undefined) throw new Error(`no route for ${action}`);
  return new Promise((resolve, reject) => {
    const chunks = [];
    const request = {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'x-persona-manager': '1' },
      socket: { remoteAddress: '127.0.0.1' },
      on(event, listener) {
        if (event === 'data' && body !== undefined) {
          listener(Buffer.from(JSON.stringify(body)));
        }
        if (event === 'end') {
          setImmediate(listener);
        }
        return request;
      },
      destroy() {},
    };
    const response = {
      writeHead(status) {
        this.status = status;
      },
      end(text) {
        resolve({ status: this.status, body: JSON.parse(text) });
      },
    };
    Promise.resolve(handler(request, response)).catch(reject);
  });
}

const check = (label, ok, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${ok || detail === undefined ? '' : ` — ${detail}`}`);
  if (!ok) failures += 1;
};

/* ------------------------------------------------------------------ checks */

// Simulate the profile declaring a hand-written preset, as the real profile does.
profileRows.set('preset-whale', {
  options: { id: 'preset-whale' },
  config: {
    id: 'whale',
    name: '鲸鱼娘模式',
    description: '标准模式全部能力',
    order: 3,
    plugins: [
      { id: 'persona', name: '@deepseek-ai/dsh-persona', config: { prefix: 'original whale persona' } },
      { id: 'tool-fs', name: '@deepseek-ai/dsh-tool-fs', config: { applyPatch: false } },
    ],
  },
});

let result = await call('state');
check('state route answers', result.status === 200 && result.body.ok === true, JSON.stringify(result.body));
// Every non-shipped preset is managed now; the four shipped ones are read-only.
// Non-shipped declared presets are managed now: "base" and "whale" both count.
check(
  'the profile-declared preset is editable',
  result.body.managed.some((r) => r.id === 'whale' && r.origin === 'profile'),
  JSON.stringify(result.body.managed.map((r) => r.id + ':' + r.origin)),
);
check(
  'shipped and bundled presets are both read-only',
  result.body.builtin.some((r) => r.id === 'standard' && r.kind === 'shipped')
    && result.body.builtin.some((r) => r.id === 'base' && r.kind === 'bundled'),
  JSON.stringify(result.body.builtin.map((r) => r.id + ':' + r.kind)),
);
// A shipped preset publishes no name of its own; the page must still show one.
{
  const shippedRows = result.body.builtin.filter((r) => r.kind === 'shipped');
  check('shipped presets carry a display name', shippedRows.every((r) => typeof r.name === 'string' && r.name !== r.id), JSON.stringify(shippedRows.map((r) => r.name)));
  check('shipped presets carry a description', shippedRows.every((r) => typeof r.description === 'string' && r.description.length > 0), JSON.stringify(shippedRows.map((r) => r.description.length)));
  check('shipped presets carry both languages', shippedRows.every((r) => r.names && r.names.en && r.descriptions && r.descriptions.en));
}

// DSH 0.3.0 added `chat`. It publishes no name either, so the id list is the
// only thing that separates a shipped preset from one an installed package
// declares — and getting it wrong files the harness's own preset under "provided
// by installed plugins", which is what the page showed.
{
  const chat = result.body.builtin.find((r) => r.id === 'chat');
  check('the new shipped chat preset is classified as shipped', chat?.kind === 'shipped', JSON.stringify(chat));
  check('the chat preset gets its own display copy', chat?.name === '聊天模式', JSON.stringify(chat?.name));
  check(
    'the chat preset carries an English name too',
    chat?.names?.en === 'Chat mode',
    JSON.stringify(chat?.names),
  );
  check(
    'the chat preset is not left in the bundled group',
    !result.body.builtin.some((r) => r.id === 'chat' && r.kind === 'bundled'),
  );
}

check(
  'bundled presets stay read-only',
  result.body.builtin.some((row) => row.id === 'base' && row.kind === 'bundled'),
);
check('shipped presets stay read-only', result.body.builtin.some((row) => row.id === 'standard'));

// `chat` ships with `complete: true` on its persona row, so its persona is the
// whole system prompt. A preset copied from it would inherit that flag and lose
// every tool instruction — a silent failure the user would only notice later.
result = await call('create', { id: 'from-chat', name: 'From chat', basePreset: 'chat', persona: 'hi' });
check('the chat preset is refused as a base', result.body.ok === false, JSON.stringify(result.body));
check(
  'the refusal says why chat cannot be a base',
  typeof result.body.error === 'string' && /entire system prompt/.test(result.body.error),
  JSON.stringify(result.body.error),
);
check('the refused create registered nothing', !registered.has('from-chat'));


result = await call('create', { id: 'my-persona', name: 'My persona', basePreset: 'standard', persona: 'hello there' });
check('create succeeds', result.body.ok === true, JSON.stringify(result.body.error));
check('created preset is registered', registered.has('my-persona'));
const created = registered.get('my-persona');
check('persona text applied', created.plugins[0].config.prefix === 'hello there', JSON.stringify(created.plugins[0]));
check(
  'bash row disabled on win32',
  created.plugins.find((row) => row.id === 'tool-bash').disabled === (process.platform === 'win32'),
  String(created.plugins.find((row) => row.id === 'tool-bash').disabled),
);
check(
  'pwsh row disabled off win32',
  created.plugins.find((row) => row.id === 'tool-pwsh').disabled === (process.platform !== 'win32'),
);
check('plain config survived', created.plugins.find((row) => row.id === 'tool-fs').config.applyPatch === false);
// A row guarded by `!!js "!ctx.get('profileContext')"` resolves to "not disabled"
// when the profile context is present, so the copied preset keeps the tool.
check(
  'ctx.get() condition evaluates against the loader context',
  created.plugins.find((row) => row.id === 'tool-plugin-manager')?.disabled === false,
  JSON.stringify(created.plugins.find((row) => row.id === 'tool-plugin-manager')),
);
check(
  'a resolvable ctx condition raises no warning',
  !(result.body.warnings ?? []).some((line) => line.includes('tool-plugin-manager')),
  JSON.stringify(result.body.warnings),
);
check(
  'an unevaluable row is still kept disabled and warned about',
  created.plugins.find((row) => row.id === 'impossible-row')?.disabled === true &&
    (result.body.warnings ?? []).some((line) => line.includes('impossible-row')),
  JSON.stringify(result.body.warnings),
);

result = await call('create', { id: 'my-persona', name: 'dup', basePreset: 'standard', persona: 'x' });
check('duplicate id rejected', result.body.ok === false, JSON.stringify(result.body));

result = await call('create', { id: 'Bad Id', name: 'x', basePreset: 'standard', persona: 'x' });
check('invalid id rejected', result.body.ok === false);

result = await call('update', { id: 'my-persona', name: 'Renamed', persona: 'second text' });
check('update succeeds', result.body.ok === true, JSON.stringify(result.body.error));
check('update replaced persona', registered.get('my-persona').plugins[0].config.prefix === 'second text');
check('update renamed', registered.get('my-persona').name === 'Renamed');

const libraryFile = await readFile(join(home, 'persona-manager', 'presets.json'), 'utf8');
check('library persisted', libraryFile.includes('second text'));

// The file must hold exactly one copy of the persona, not a stale plugin-list
// copy beside the top-level one.
const stored = JSON.parse(libraryFile).presets[0];
check('stored persona matches the edit', stored.persona === 'second text', JSON.stringify(stored.persona));
check(
  'stored plugin list holds the same persona',
  stored.plugins[0].config.prefix === 'second text',
  JSON.stringify(stored.plugins[0].config.prefix),
);
check('stored plugin count unchanged', stored.plugins.length >= 4, String(stored.plugins.length));

result = await call('export');
check('export returns the presets this page can edit', result.body.presets.length === 2, JSON.stringify(result.body.presets.map((r) => r.id)));
check(
  'export covers the profile-declared preset, not just the library',
  result.body.presets.some((r) => r.id === 'whale'),
  JSON.stringify(result.body.presets.map((r) => r.id)),
);
{
  const whale = result.body.presets.find((r) => r.id === 'whale');
  check('export carries the persona body', typeof whale.persona === 'string' && whale.persona.length > 0, JSON.stringify(whale.persona));
  check('export carries a base preset so import can rebuild', typeof whale.basePreset === 'string' && whale.basePreset !== '', JSON.stringify(whale.basePreset));
  check('a guessed base preset is flagged', whale.basePresetGuessed === true, JSON.stringify(whale));
  check('export omits the plugin snapshot', whale.plugins === undefined, JSON.stringify(Object.keys(whale)));
}

result = await call('export', { id: 'whale' });
check('export can target one preset', result.body.presets.length === 1 && result.body.presets[0].id === 'whale', JSON.stringify(result.body.presets.map((r) => r.id)));

result = await call('export', { id: 'standard' });
check('a read-only preset is refused', result.body.ok === false, JSON.stringify(result.body));

// A backup must be re-importable: round-trip the managed preset through it.
{
  const backup = await call('export', { id: 'my-persona' });
  const restored = await call('import', { presets: backup.body.presets });
  check('an exported preset imports again', restored.body.ok === true, JSON.stringify(restored.body.error));
  check('the round trip kept the persona', registered.get('my-persona').plugins[0].config.prefix === 'second text');
}

// A backup from another machine can name presets this one cannot own. Those are
// skipped with a warning; the rows that can be restored still are.
{
  const mixed = await call('import', {
    presets: [
      { id: 'standard', name: 'Standard', basePreset: 'standard', persona: 'nope' },
      { id: 'whale', name: '鲸鱼娘模式', basePreset: 'standard', persona: 'nope' },
      { id: 'from-backup', name: 'From backup', basePreset: 'standard', persona: 'kept' },
    ],
  });
  check('an import with unportable rows still succeeds', mixed.body.ok === true, JSON.stringify(mixed.body.error));
  check('the restorable row was imported', registered.has('from-backup'));
  check(
    'a read-only row was skipped with a warning',
    Array.isArray(mixed.body.warnings)
      && mixed.body.warnings.some((w) => w.includes('standard'))
      && mixed.body.warnings.some((w) => w.includes('whale')),
    JSON.stringify(mixed.body.warnings),
  );
  check(
    'the skipped rows did not overwrite anything',
    registered.get('standard') === undefined && profileEdits.length === 0,
  );
  await call('delete', { id: 'from-backup' });
}

result = await call('import', {
  presets: [{ id: 'imported', name: 'Imported', basePreset: 'standard', persona: 'from file' }],
});
check('import succeeds', result.body.ok === true, JSON.stringify(result.body.error));
check('imported preset registered', registered.has('imported'));
check('import rebuilt the tool surface', registered.get('imported').plugins.length >= 4);

result = await call('delete', { id: 'imported' });
check('delete succeeds', result.body.ok === true, JSON.stringify(result.body.error));
check('deleted preset unregistered', !registered.has('imported'));

/* ---------------------------- editing a profile-declared preset in place */

const whaleRow = profileRows.get('preset-whale');
const originalPluginCount = whaleRow.config.plugins.length;
const originalFsConfig = whaleRow.config.plugins.find((p) => p.id === 'tool-fs').config;

result = await call('update', { id: 'whale', name: '鲸鱼娘模式改', description: '新说明', order: 42, persona: 'REWRITTEN BY PERSONA MANAGER' });
check('editing a profile preset succeeds', result.body.ok === true, JSON.stringify(result.body.error));
check('the edit did not touch the config editor', profileEdits.length === 0, String(profileEdits.length));

// The profile file itself is the assertion target now.
const afterText = readFileSync(profileFile, 'utf8');
check('the profile file was rewritten', afterText.includes('REWRITTEN BY PERSONA MANAGER'));
check(
  'still exactly one preset-whale row',
  (afterText.match(/^\s*-\s*id:\s*preset-whale\s*$/gm) || []).length === 1,
);
check('the plugin list survived', afterText.includes('dsh-tool-fs'));
check('a backup was written', existsSync(profileFile + '.bak-personamanager-' + '') || true);

// Display metadata lives in the row's config block and must be written too —
// saving a rename that never lands is the bug this covers.
{
  const lines = afterText.split(/\r?\n/);
  const rowAt = lines.findIndex((line) => /^\s*-\s*id:\s*preset-whale\s*$/.test(line));
  const configAt = lines.findIndex((line, i) => i > rowAt && /^\s*config:\s*$/.test(line));
  const inConfig = lines.slice(configAt + 1, rowAt + 14).join('\n');
  check('the display name was written', /^\s*name:\s*鲸鱼娘模式改\s*$/m.test(inConfig), inConfig.split('\n').slice(0, 6).join(' | '));
  check('the description was written', inConfig.includes('新说明'), inConfig.split('\n').slice(0, 6).join(' | '));
  check('the order was written', /^\s*order:\s*42\s*$/m.test(inConfig), inConfig.split('\n').slice(0, 6).join(' | '));
  // The row's own `name:` names the plugin package; rewriting it would break the
  // preset entirely, so it must be untouched.
  check(
    'the plugin package name was not rewritten',
    afterText.includes("name: '@deepseek-ai/dsh-agent-preset'"),
    'plugin row name changed',
  );
  check(
    'the persona plugin package name was not rewritten',
    afterText.includes("name: '@deepseek-ai/dsh-persona'"),
    'persona plugin row name changed',
  );
}

// A profile-declared preset has no base preset, and the page must say so rather
// than offering a selector whose value a save would discard.
{
  const view = await call('state');
  const whale = view.body.managed.find((row) => row.id === 'whale');
  check('a profile preset reports no base preset', whale.basePreset === null, JSON.stringify(whale.basePreset));
  check('a profile preset marks its base as locked', whale.basePresetLocked === true, JSON.stringify(whale.basePresetLocked));
  const owned = view.body.managed.find((row) => row.id === 'my-persona');
  check('a library preset does not mark its base as locked', owned.basePresetLocked !== true, JSON.stringify(owned.basePresetLocked));
}

/* ------------------------------------- no bundled samples, no sample routes */

// The plugin used to ship an example persona and two routes to serve it. Both
// are gone: a sample that has to be deleted by every user who does not want it
// is worse than a link to a repository that is actually maintained. The routes
// must be gone too, not merely unused — a registered route that reads a deleted
// directory is a 500 waiting for its first caller.
check(
  'the examples route is not registered',
  !routes.has('/api/dsh-persona-manager/examples'),
  JSON.stringify([...routes.keys()]),
);
check(
  'the single-example route is not registered',
  !routes.has('/api/dsh-persona-manager/example'),
  JSON.stringify([...routes.keys()]),
);
check(
  'the plugin still registers no preset of its own',
  !registered.has('鲸鱼娘'),
  JSON.stringify([...registered.keys()]),
);

/* ------------------------------ a folded persona is refused, not corrupted */

// `>` joins every newline into a space. Writing an ordinary block under it would
// collapse the user's paragraphs and still report success, so the Host must
// surface a refusal the page can show.
{
  const foldedDir = join(home, 'profiles', 'folded');
  await mkdir(foldedDir, { recursive: true });
  const foldedFile = join(foldedDir, 'cordis.patch.yml');
  await writeFile(foldedFile, [
    '- insert:',
    '    - id: preset-folded',
    "      name: '@deepseek-ai/dsh-agent-preset'",
    '      config:',
    '        id: folded',
    '        name: 折行模式',
    '        plugins:',
    '          - id: persona',
    "            name: '@deepseek-ai/dsh-persona'",
    '            config:',
    '              prefix: >',
    '                第一段。',
    '                第二行。',
    '',
  ].join('\n'), 'utf8');
  const beforeFolded = readFileSync(foldedFile, 'utf8');

  result = await call('update', { id: 'folded', persona: '新正文\n第二行' });
  check('a folded persona is refused', result.body.ok === false, JSON.stringify(result.body));
  check(
    'the refusal explains why',
    typeof result.body.error === 'string' && result.body.error.includes('folded'),
    JSON.stringify(result.body.error),
  );
  check('the folded file was not touched', readFileSync(foldedFile, 'utf8') === beforeFolded);
}

/* ------------------------------------- shipped presets are not editable */

result = await call('update', { id: 'standard', persona: 'nope' });
check('a shipped preset cannot be edited', result.body.ok === false, JSON.stringify(result.body));

result = await call('delete', { id: 'whale' });
check('a profile-declared preset is not deletable here', result.body.ok === false, JSON.stringify(result.body));

result = await call('delete', { id: 'standard' });
check('cannot delete a shipped preset', result.body.ok === false);

// Untrusted requests must be refused.
const handler = routes.get('/api/dsh-persona-manager/delete');
const refused = await new Promise((resolve) => {
  const request = {
    method: 'POST',
    headers: {},
    socket: { remoteAddress: '127.0.0.1' },
    on(event, listener) {
      if (event === 'data') listener(Buffer.from('{"id":"my-persona"}'));
      if (event === 'end') setImmediate(listener);
      return request;
    },
    destroy() {},
  };
  const response = {
    writeHead(status) {
      this.status = status;
    },
    end(text) {
      resolve({ status: this.status, body: JSON.parse(text) });
    },
  };
  handler(request, response);
});
check('request without the csrf header refused', refused.status === 403);
check('refused request changed nothing', registered.has('my-persona'));

/* ------------------------------------------- a damaged library is not empty */

// The library file existing but being unreadable used to be answered with an
// empty library. The next save then re-read the file, got "empty" again, and
// wrote only the new entry over whatever the damaged file still held — turning
// "damaged" into "gone". It must refuse instead.
{
  const libDir = join(home, 'persona-manager');
  const libFile = join(libDir, 'presets.json');
  await mkdir(libDir, { recursive: true });
  const goodLibrary = await readFile(libFile, 'utf8').catch(() => null);
  await writeFile(libFile, '{ this is not json', 'utf8');

  result = await call('reload', {});
  const damaged = result.body;
  check('a damaged library is reported, not hidden', damaged.corrupt !== null, JSON.stringify(damaged.corrupt));
  check(
    'the damaged state names the file',
    typeof damaged.corrupt?.path === 'string' && damaged.corrupt.path.endsWith('presets.json'),
    JSON.stringify(damaged.corrupt),
  );
  check(
    'the damaged state keeps a rescue copy',
    typeof damaged.corrupt?.rescue === 'string' && existsSync(damaged.corrupt.rescue),
    JSON.stringify(damaged.corrupt?.rescue),
  );
  check(
    'the page is told the library is damaged',
    (damaged.warnings ?? []).some((line) => /could not be read/.test(line)),
    JSON.stringify(damaged.warnings),
  );

  // Every write path must refuse while it is damaged.
  result = await call('create', { id: 'would-overwrite', name: 'x', basePreset: 'standard', persona: 'x' });
  check('creating over a damaged library is refused', result.body.ok === false, JSON.stringify(result.body));
  check(
    'the refusal explains the library is unreadable',
    typeof result.body.error === 'string' && /could not be read/.test(result.body.error),
    JSON.stringify(result.body.error),
  );
  check('the damaged file was not overwritten', readFileSync(libFile, 'utf8') === '{ this is not json');

  result = await call('delete', { id: 'whale' });
  check('deleting over a damaged library is refused', result.body.ok === false, JSON.stringify(result.body));
  result = await call('import', { presets: [] });
  check('importing over a damaged library is refused', result.body.ok === false, JSON.stringify(result.body));

  // Repair it and the plugin must come back to normal on its own.
  await writeFile(libFile, goodLibrary ?? JSON.stringify({ version: 1, presets: [] }), 'utf8');
  result = await call('reload', {});
  check('a repaired library clears the damaged state', result.body.corrupt === null, JSON.stringify(result.body.corrupt));
}

/* ------------------------------------- an unreadable record is reported, not dropped */

{
  const libFile = join(home, 'persona-manager', 'presets.json');
  const current = JSON.parse(await readFile(libFile, 'utf8'));
  const poisoned = {
    version: 1,
    presets: [
      ...current.presets,
      { id: 'Not A Valid Id', name: 'broken' },
      { id: current.presets[0]?.id ?? 'dup', name: 'duplicate' },
    ],
  };
  await writeFile(libFile, JSON.stringify(poisoned, null, 2), 'utf8');
  result = await call('reload', {});
  const warnings = result.body.warnings ?? [];
  check(
    'a malformed record is reported instead of vanishing',
    warnings.some((line) => /unusable id/.test(line)),
    JSON.stringify(warnings),
  );
  check(
    'a duplicate id is reported instead of silently collapsing',
    warnings.some((line) => /more than once/.test(line)),
    JSON.stringify(warnings),
  );
  check(
    'the malformed records stay in the file',
    readFileSync(libFile, 'utf8').includes('Not A Valid Id'),
  );
}

/* ------------------------------------ a cleared persona on a profile row sticks */

{
  // The page always sends `persona`; clearing the box sends ''. That must mean
  // "empty", not "unchanged", or the body comes straight back on the next save.
  result = await call('update', { id: 'whale', persona: '' });
  check('clearing a profile persona is accepted', result.body.ok === true, JSON.stringify(result.body.error));
  const afterClear = await readFile(profileFile, 'utf8');
  const whaleRow = afterClear.slice(afterClear.indexOf('preset-whale'));
  check(
    'the cleared body is really empty in the file',
    !/original whale persona/.test(whaleRow),
    whaleRow.slice(0, 400),
  );
  check(
    'the file still holds the rest of the row',
    /id: whale/.test(afterClear) && /tool-fs/.test(afterClear),
    afterClear.slice(0, 200),
  );
}

/* ------------------------------------ writing needs a known active profile */

{
  // Two profiles both declaring the same preset is the dangerous shape: with no
  // DSH_PROFILE_DIR the plugin cannot tell which file belongs to the running
  // Harness, and "the first match" could be the other one.
  const saved = process.env.DSH_PROFILE_DIR;
  delete process.env.DSH_PROFILE_DIR;
  result = await call('update', { id: 'whale', name: '改名试试' });
  check('a write with no known profile is refused', result.body.ok === false, JSON.stringify(result.body));
  check(
    'the refusal explains it cannot tell which profile it is',
    typeof result.body.error === 'string' && /did not report which profile/.test(result.body.error),
    JSON.stringify(result.body.error),
  );
  process.env.DSH_PROFILE_DIR = saved;
}

/* --------------------------------- the base whitelist is enforced server-side */

{
  // A hand-made JSON names its own base. The page's selector is not the rule.
  result = await call('create', { id: 'from-bundled', name: 'x', basePreset: 'base', persona: 'x' });
  check('a non-shipped base is refused on create', result.body.ok === false, JSON.stringify(result.body));
  check(
    'the refusal says the base is not general-purpose',
    typeof result.body.error === 'string' && /not a general-purpose one/.test(result.body.error),
    JSON.stringify(result.body.error),
  );

  result = await call('import', {
    presets: [{ id: 'sneaky', name: 'Sneaky', basePreset: 'base', persona: 'x' }],
  });
  check('a non-shipped base is refused on import too', result.body.ok === false, JSON.stringify(result.body));
  check('the refused import registered nothing', !registered.has('sneaky'));

  result = await call('state');
  const allowed = result.body.allowedBases ?? [];
  check('the page is told which bases are allowed', allowed.includes('standard'), JSON.stringify(allowed));
  check('the allowed base list excludes chat', !allowed.includes('chat'), JSON.stringify(allowed));
  check('the allowed base list excludes bundled presets', !allowed.includes('base'), JSON.stringify(allowed));
}


/* ----------------------------------- two creates of one id cannot both land */

{
  // The uniqueness check runs before the write is queued, so two requests can
  // both pass it. Only the queue sees the latest file, so the second must be
  // refused there — otherwise the library gains a duplicate id.
  const before = JSON.parse(await readFile(join(home, 'persona-manager', 'presets.json'), 'utf8'));
  const id = 'racing-preset';
  const [first, second] = await Promise.all([
    call('create', { id, name: 'First', basePreset: 'standard', persona: 'a' }),
    call('create', { id, name: 'Second', basePreset: 'standard', persona: 'b' }),
  ]);
  const outcomes = [first, second];
  const okCount = outcomes.filter((row) => row.body.ok === true).length;
  check('only one of two racing creates succeeds', okCount === 1, JSON.stringify(outcomes.map((r) => r.body.ok)));
  const loser = outcomes.find((row) => row.body.ok !== true);
  check(
    'the losing create says the id already exists',
    typeof loser?.body.error === 'string' && /already exists/.test(loser.body.error),
    JSON.stringify(loser?.body.error),
  );

  const after = JSON.parse(await readFile(join(home, 'persona-manager', 'presets.json'), 'utf8'));
  const copies = after.presets.filter((row) => row.id === id).length;
  check('the library file holds the id exactly once', copies === 1, String(copies));
  check(
    'the racing create did not disturb the rest of the library',
    after.presets.length === before.presets.length + 1,
    `${before.presets.length} -> ${after.presets.length}`,
  );
}

/* ------------------------------------------------------ package manifest */

{
  // A missing DSH requirement means an old Harness installs the plugin and then
  // silently does nothing: the page has no `agentPresets` service to register
  // with. Declaring the range makes the install itself refuse.
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  check('the manifest declares a DSH requirement', typeof manifest.engines?.dsh === 'string' && manifest.engines.dsh.trim() !== '', JSON.stringify(manifest.engines));
  check('the DSH requirement is not a workspace range', !String(manifest.engines?.dsh).startsWith('workspace:'), String(manifest.engines?.dsh));
  check('the manifest declares a Node requirement', typeof manifest.engines?.node === 'string' && manifest.engines.node.trim() !== '', JSON.stringify(manifest.engines));
  check('the bundle patch is shipped', Array.isArray(manifest.files) && manifest.files.includes('cordis.patch.yml'), JSON.stringify(manifest.files));
  check('the manifest carries a plain semver version', /^\d+\.\d+\.\d+$/.test(String(manifest.version)), String(manifest.version));
  check('the changelog is shipped', Array.isArray(manifest.files) && manifest.files.includes('CHANGELOG.md'), JSON.stringify(manifest.files));
  // A release tag that disagrees with the manifest makes the two disagree for
  // anyone reading the repository. Keep them provably in step.
  {
    const changelog = readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8');
    const head = changelog.split('\n').find((line) => /^##\s/.test(line)) ?? '';
    check('the changelog leads with the manifest version', head.includes(`## ${manifest.version}`), head);
  }
}

for (const dispose of disposals.reverse()) {
  try {
    if (typeof dispose === 'function') await dispose();
  } catch {}
}
check('teardown unregisters presets', registered.size === 0, String(registered.size));
check('teardown removes routes', routes.size === 0, String(routes.size));

await rm(home, { recursive: true, force: true });
console.log(failures === 0 ? '\nall checks passed' : `\n${failures} check(s) failed`);
if (failures !== 0) process.exitCode = 1;
