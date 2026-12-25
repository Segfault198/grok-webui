'use strict';

// Runtime tests for session lifecycle, permission-mode preservation, and history caching.
// server.js starts listening (and spawns the grok agent) on require, so helpers are
// evaluated from source slices, the same approach test/security.test.js uses.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const root = path.resolve(__dirname, '..');
const server = fs.readFileSync(path.join(root, 'server.js'), 'utf8');
const app = fs.readFileSync(path.join(root, 'public/app.js'), 'utf8');

function slice(startMarker, endMarker) {
  const start = server.indexOf(startMarker);
  const end = server.indexOf(endMarker, start + 1);
  assert.ok(start >= 0 && end > start, `slice ${startMarker} .. ${endMarker}`);
  return server.slice(start, end);
}

function loadLifecycle() {
  const body = slice('function isSessionCloseUnsupportedError', '\nclass GrokBridge');
  return new Function(`${body}; return {
    dropLoadedSessionMaps, closeOrDropSession, awaitSessionClose,
    idleUnloadCandidates, noteToolUpdate, hasPendingGate, sessionIsBusy,
    lruIdleEvictionCandidates, parseMaxLoadedIdleSessions, takeDeadAgentGates,
  };`)();
}

function loadPermissions() {
  const body = slice('function normalizePermissionMode', '\nfunction galleryFiles');
  return new Function(`${body}; return { normalizePermissionMode, isPermissionMode, applyPermissionMode };`)();
}

function loadHistory() {
  const body = slice('const HISTORY_DEFAULT_MESSAGES', '\nfunction isSessionCloseUnsupportedError');
  return new Function('fs', 'path', 'crypto', `${body}; return { coalesceHistory, historyCacheStats, historyCache };`)(fs, path, crypto);
}

function makeTarget(ids = []) {
  return {
    loadedSessions: new Set(ids),
    activeSessions: new Map(),
    availableCommands: new Map(),
    modelsBySession: new Map(),
    permissionModes: new Map(),
    lastActivityAt: new Map(),
    inFlightTools: new Map(),
    closingSessions: new Map(),
    serverRequests: new Map(),
    sessionCloseUnsupported: false,
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('idle unload skips sessions with active prompts, in-flight tools, or pending gates', () => {
  const { idleUnloadCandidates, noteToolUpdate } = loadLifecycle();
  const now = 10_000_000;
  const idleMs = 20 * 60 * 1000;
  const old = now - idleMs - 1;
  const target = makeTarget(['idle', 'prompt', 'tool', 'gate', 'toolGate', 'fresh']);
  for (const id of target.loadedSessions) target.lastActivityAt.set(id, old);
  target.lastActivityAt.set('fresh', now - 1000);
  target.activeSessions.set('prompt', { sessionId: 'prompt' });
  noteToolUpdate(target, 'tool', { sessionUpdate: 'tool_call', toolCallId: 't1', status: 'in_progress' });
  target.serverRequests.set('7', { id: 7, method: 'session/request_permission', params: { sessionId: 'gate' } });
  target.serverRequests.set('8', { id: 8, method: 'x.ai/ask_user_question', params: { toolCall: { sessionId: 'toolGate' } } });

  assert.deepEqual(idleUnloadCandidates(target, { idleMs, now }), ['idle']);

  // Tool finished -> eligible again.
  noteToolUpdate(target, 'tool', { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' });
  assert.deepEqual(idleUnloadCandidates(target, { idleMs, now }).sort(), ['idle', 'tool']);

  // Gate answered -> eligible again.
  target.serverRequests.delete('7');
  assert.deepEqual(idleUnloadCandidates(target, { idleMs, now }).sort(), ['gate', 'idle', 'tool']);
});

test('touchActivity keeps a session with ongoing updates out of the idle set', () => {
  const { idleUnloadCandidates } = loadLifecycle();
  const idleMs = 20 * 60 * 1000;
  const target = makeTarget(['watcher']);
  let now = 50_000_000;
  target.lastActivityAt.set('watcher', now - idleMs - 5);
  assert.deepEqual(idleUnloadCandidates(target, { idleMs, now }), ['watcher']);
  // A background watcher/monitor emits session/update -> touchActivity.
  target.lastActivityAt.set('watcher', now);
  now += idleMs - 1;
  assert.deepEqual(idleUnloadCandidates(target, { idleMs, now }), []);
});

test('tool tracking handles pending/running, terminal statuses, and status-less updates', () => {
  const { noteToolUpdate, hasInFlightTools } = (() => {
    const body = slice('function isSessionCloseUnsupportedError', '\nclass GrokBridge');
    return new Function(`${body}; return { noteToolUpdate, hasInFlightTools };`)();
  })();
  const target = makeTarget(['s']);
  noteToolUpdate(target, 's', { sessionUpdate: 'tool_call', toolCallId: 'a' }); // no status = pending
  noteToolUpdate(target, 's', { sessionUpdate: 'tool_call', toolCallId: 'b', status: 'running' });
  assert.equal(target.inFlightTools.get('s').size, 2);
  noteToolUpdate(target, 's', { sessionUpdate: 'tool_call_update', toolCallId: 'a' }); // status-less update keeps it
  assert.equal(target.inFlightTools.get('s').size, 2);
  noteToolUpdate(target, 's', { sessionUpdate: 'tool_call_update', toolCallId: 'a', status: 'failed' });
  noteToolUpdate(target, 's', { sessionUpdate: 'tool_call_update', toolCallId: 'b', status: 'cancelled' });
  assert.equal(hasInFlightTools(target, 's'), false);
  noteToolUpdate(target, 's', { sessionUpdate: 'agent_message_chunk', toolCallId: 'c' });
  assert.equal(hasInFlightTools(target, 's'), false);
});

test('closeOrDropSession refuses to close sessions with in-flight tools or pending gates', async () => {
  const { closeOrDropSession, noteToolUpdate } = loadLifecycle();
  const target = makeTarget(['tool', 'gate']);
  noteToolUpdate(target, 'tool', { sessionUpdate: 'tool_call', toolCallId: 'x', status: 'pending' });
  target.serverRequests.set('1', { id: 1, method: 'x.ai/exit_plan_mode', params: { sessionId: 'gate' } });
  let closes = 0;
  const requestClose = async () => { closes += 1; };
  assert.equal((await closeOrDropSession(target, 'tool', { requestClose })).reason, 'in_flight');
  assert.equal((await closeOrDropSession(target, 'gate', { requestClose })).reason, 'in_flight');
  assert.equal(closes, 0);
  assert.equal(target.loadedSessions.size, 2);
  assert.equal(target.serverRequests.size, 1);
});

test('closeOrDropSession serializes concurrent closes and lets loaders wait for an in-progress close', async () => {
  const { closeOrDropSession, awaitSessionClose } = loadLifecycle();
  const target = makeTarget(['abc']);
  let closes = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const requestClose = async () => { closes += 1; await gate; };

  const first = closeOrDropSession(target, 'abc', { requestClose });
  await sleep(5);
  assert.equal(target.closingSessions.has('abc'), true);

  // Second close joins the first instead of issuing another session/close.
  const second = closeOrDropSession(target, 'abc', { requestClose });

  // A loader waits until the close finishes, then sees the session as unloaded.
  let loaderDone = false;
  const loader = (async () => {
    await awaitSessionClose(target, 'abc');
    loaderDone = true;
    return target.loadedSessions.has('abc');
  })();
  await sleep(10);
  assert.equal(loaderDone, false, 'loader must wait for the in-progress close');

  release();
  const [a, b, loadedAfter] = await Promise.all([first, second, loader]);
  assert.equal(closes, 1);
  assert.equal(a.skipped, false);
  assert.equal(b, a);
  assert.equal(loadedAfter, false);
  assert.equal(target.closingSessions.has('abc'), false);
});

test('closeOrDropSession re-checks activity after session/close resolves before wiping maps', async () => {
  const { closeOrDropSession } = loadLifecycle();
  const target = makeTarget(['race']);
  target.permissionModes.set('race', 'restrictive');
  const result = await closeOrDropSession(target, 'race', {
    requestClose: async () => {
      // A prompt sneaks in while session/close is in flight.
      target.activeSessions.set('race', { sessionId: 'race' });
    },
  });
  assert.equal(result.skipped, true);
  assert.equal(result.reason, 'in_flight');
  assert.equal(target.loadedSessions.has('race'), false, 'agent closed it, so next use must reload');
  assert.equal(target.permissionModes.get('race'), 'restrictive');
});

test('dropping a loaded session purges its gates but keeps its permission preset', () => {
  const { dropLoadedSessionMaps } = loadLifecycle();
  const target = makeTarget(['gone', 'keep']);
  target.permissionModes.set('gone', 'restrictive');
  target.inFlightTools.set('gone', new Set(['t']));
  target.serverRequests.set('1', { id: 1, method: 'session/request_permission', params: { sessionId: 'gone' } });
  target.serverRequests.set('2', { id: 2, method: 'x.ai/ask_user_question', params: { sessionId: 'keep' } });
  target.serverRequests.set('3', { id: 3, method: 'x.ai/ask_user_question', params: {} });
  dropLoadedSessionMaps(target, 'gone');
  assert.equal(target.loadedSessions.has('gone'), false);
  assert.equal(target.inFlightTools.has('gone'), false);
  assert.equal(target.serverRequests.has('1'), false);
  assert.equal(target.serverRequests.has('2'), true);
  assert.equal(target.serverRequests.has('3'), true);
  assert.equal(target.permissionModes.get('gone'), 'restrictive');
});

test('agent exit clears every pending gate so reconnects never replay dead prompts', () => {
  const { takeDeadAgentGates } = loadLifecycle();
  const target = makeTarget(['s']);
  target.serverRequests.set('1', { id: 1, method: 'session/request_permission', params: { sessionId: 's' } });
  target.serverRequests.set('2', { id: 2, method: 'x.ai/ask_user_question', params: { sessionId: 's' } });
  const dead = takeDeadAgentGates(target);
  assert.deepEqual(dead.map((g) => g.id), [1, 2]);
  assert.equal(target.serverRequests.size, 0);
  assert.match(server, /const deadGates = takeDeadAgentGates\(this\)/);
  assert.match(server, /type: 'gates_cleared', reason: 'agent_exit'/);
});

test('LRU idle cap evicts oldest truly idle sessions and never active, gated, tool-busy, or focused ones', () => {
  const { lruIdleEvictionCandidates, parseMaxLoadedIdleSessions, noteToolUpdate } = loadLifecycle();
  assert.equal(parseMaxLoadedIdleSessions(undefined), 4);
  assert.equal(parseMaxLoadedIdleSessions(''), 4);
  assert.equal(parseMaxLoadedIdleSessions('nope'), 4);
  assert.equal(parseMaxLoadedIdleSessions('0'), 1);
  assert.equal(parseMaxLoadedIdleSessions('2.9'), 2);
  assert.equal(parseMaxLoadedIdleSessions('99'), 20);
  assert.equal(parseMaxLoadedIdleSessions('6'), 6);

  const target = makeTarget(['a', 'b', 'c', 'd', 'e', 'focused', 'busy', 'tool', 'gate']);
  const base = 1_000_000;
  ['a', 'b', 'c', 'd', 'e', 'focused'].forEach((id, i) => target.lastActivityAt.set(id, base + i));
  target.lastActivityAt.set('busy', base - 100);
  target.lastActivityAt.set('tool', base - 100);
  target.lastActivityAt.set('gate', base - 100);
  target.activeSessions.set('busy', { sessionId: 'busy' });
  noteToolUpdate(target, 'tool', { sessionUpdate: 'tool_call', toolCallId: 'z', status: 'in_progress' });
  target.serverRequests.set('9', { id: 9, method: 'session/request_permission', params: { sessionId: 'gate' } });

  // Idle: a b c d e focused = 6; cap 4 -> evict 2 oldest.
  assert.deepEqual(lruIdleEvictionCandidates(target, { maxIdle: 4 }), ['a', 'b']);
  // Focused chat is never evicted even if it is the oldest.
  target.lastActivityAt.set('focused', base - 50);
  assert.deepEqual(lruIdleEvictionCandidates(target, { maxIdle: 4, exceptId: 'focused' }), ['a', 'b']);
  assert.deepEqual(lruIdleEvictionCandidates(target, { maxIdle: 6 }), []);
});

test('missing or invalid permissionMode never resets a stored restrictive preset to moderate', () => {
  const { applyPermissionMode } = loadPermissions();
  const target = { permissionModes: new Map([['s', 'restrictive']]) };
  assert.equal(applyPermissionMode(target, 's', undefined), false);
  assert.equal(applyPermissionMode(target, 's', null), false);
  assert.equal(applyPermissionMode(target, 's', 'bogus'), false);
  assert.equal(target.permissionModes.get('s'), 'restrictive');
  assert.equal(applyPermissionMode(target, 's', 'yolo'), true);
  assert.equal(target.permissionModes.get('s'), 'yolo');

  // Unload keeps the preset (see drop test); message endpoint honors an explicit preset.
  const messages = server.slice(server.indexOf('\\/messages$/'), server.indexOf('\\/cancel$/'));
  assert.match(messages, /bridge\.setPermissionMode\(sessionId, body\.permissionMode\)/);
  assert.match(app, /\/load`, \{\s*method: 'POST',\s*body: JSON\.stringify\(\{ cwd: state\.cwd, permissionMode:/);
});

test('history cache hits on unchanged (size, mtimeMs) and invalidates when the file changes', () => {
  const { coalesceHistory, historyCacheStats } = loadHistory();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-webui-history-'));
  const file = path.join(dir, 'updates.jsonl');
  const row = (update) => JSON.stringify({ timestamp: 1, params: { update } });
  try {
    fs.writeFileSync(file, [
      row({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'hello' } }),
      row({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi there' } }),
    ].join('\n') + '\n');

    const before = { ...historyCacheStats };
    const first = coalesceHistory(dir, {});
    const second = coalesceHistory(dir, {});
    assert.equal(historyCacheStats.misses - before.misses, 1);
    assert.equal(historyCacheStats.hits - before.hits, 1);
    assert.deepEqual(second, first);
    assert.deepEqual(first.messages.map((m) => m.text), ['hello', 'hi there']);

    // Different query options are cached separately.
    coalesceHistory(dir, { lite: true });
    assert.equal(historyCacheStats.misses - before.misses, 2);
    coalesceHistory(dir, { lite: true });
    assert.equal(historyCacheStats.hits - before.hits, 2);

    // Returned objects are copies: mutating one must not poison the cache.
    second.messages[0].text = 'mutated';
    assert.equal(coalesceHistory(dir, {}).messages[0].text, 'hello');

    // Append changes size -> miss, fresh content.
    fs.appendFileSync(file, row({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'again' } }) + '\n');
    const third = coalesceHistory(dir, {});
    assert.equal(historyCacheStats.misses - before.misses, 3);
    assert.deepEqual(third.messages.map((m) => m.text), ['hello', 'hi there', 'again']);

    // Same size but newer mtime -> miss.
    const stat = fs.statSync(file);
    const content = fs.readFileSync(file, 'utf8').replace('again', 'later');
    fs.writeFileSync(file, content);
    const future = new Date(stat.mtimeMs + 5000);
    fs.utimesSync(file, future, future);
    assert.equal(fs.statSync(file).size, stat.size);
    const fourth = coalesceHistory(dir, {});
    assert.equal(historyCacheStats.misses - before.misses, 4);
    assert.deepEqual(fourth.messages.map((m) => m.text), ['hello', 'hi there', 'later']);

    // Missing file -> empty history, not cached.
    fs.unlinkSync(file);
    assert.deepEqual(coalesceHistory(dir, {}).messages, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('client guards fast chat switching and builds absolute path links from /api/session roots', () => {
  const open = app.slice(app.indexOf('async function openSession('), app.indexOf('function newSession()'));
  assert.match(open, /const openToken = \+\+openSessionSeq;/);
  assert.ok((open.match(/if \(openToken !== openSessionSeq\) return;/g) || []).length >= 2);
  assert.doesNotMatch(app, /home\\\/eric/);

  const finished = app.slice(app.indexOf("payload.type === 'prompt_finished'"), app.indexOf("payload.type === 'prompt_error'"));
  assert.match(finished, /flushMessageQueue\(\)/);
});

// ---- Low audit items ----
const fsp = require('node:fs/promises');
const { execFile } = require('node:child_process');

test('parseCookies ignores malformed percent-escapes instead of throwing', () => {
  const body = slice('function decodeCookieValue', '\nfunction authenticated');
  const { parseCookies } = new Function(`${body}; return { parseCookies };`)();
  assert.doesNotThrow(() => parseCookies({ headers: { cookie: 'grok_webui_session=%E0%A4%A' } }));
  assert.deepEqual(parseCookies({ headers: { cookie: 'grok_webui_session=%E0%A4%A' } }), {});
  assert.deepEqual(
    parseCookies({ headers: { cookie: 'bad=%ZZ; grok_webui_session=abc%20123; theme=dark; novalue' } }),
    { grok_webui_session: 'abc 123', theme: 'dark' },
  );
  assert.deepEqual(parseCookies({ headers: {} }), {});
});

test('pre-login static allowlist serves login.html assets viewport.js and favicon.svg', () => {
  const m = server.match(/const PRELOGIN_STATIC = new Set\(\[([^\]]*)\]\)/);
  assert.ok(m, 'PRELOGIN_STATIC set missing');
  const allowed = new Set([...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]));
  const loginHtml = fs.readFileSync(path.join(root, 'public/login.html'), 'utf8');
  for (const asset of ['/viewport.js', '/favicon.svg', '/login.html', '/app.css', '/app.js']) {
    assert.equal(allowed.has(asset), true, `${asset} should be allowed before login`);
  }
  for (const ref of [...loginHtml.matchAll(/(?:src|href)="(\/[^"?]*)/g)].map((x) => x[1])) {
    assert.equal(allowed.has(ref), true, `login.html references ${ref}, which must be pre-login allowed`);
  }
  assert.equal(allowed.has('/index.html'), false);
  assert.match(server, /&& !PRELOGIN_STATIC\.has\(url\.pathname\)\) \{/);
});

test('upload pruning removes only entries older than the retention window', async () => {
  const body = slice('function parseUploadRetentionMs', '\nfunction startUploadPruner');
  const { parseUploadRetentionMs, pruneUploads } = new Function('fsp', 'path', `${body}; return { parseUploadRetentionMs, pruneUploads };`)(fsp, path);
  const day = 24 * 60 * 60 * 1000;
  assert.equal(parseUploadRetentionMs(undefined), 7 * day);
  assert.equal(parseUploadRetentionMs(''), 7 * day);
  assert.equal(parseUploadRetentionMs('nope'), 7 * day);
  assert.equal(parseUploadRetentionMs('-5'), 7 * day);
  assert.equal(parseUploadRetentionMs(String(day)), day);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-webui-uploads-'));
  try {
    const now = Date.now();
    const old = new Date(now - 8 * day);
    const recent = new Date(now - 1 * day);
    const mk = (id, file, when) => {
      fs.mkdirSync(path.join(dir, id));
      fs.writeFileSync(path.join(dir, id, file), 'x');
      fs.utimesSync(path.join(dir, id, file), when, when);
      fs.utimesSync(path.join(dir, id), when, when);
    };
    mk('old-upload', 'a.txt', old);
    mk('fresh-upload', 'b.txt', recent);
    // Old folder whose file was touched recently must be kept.
    mk('touched-upload', 'c.txt', recent);
    fs.utimesSync(path.join(dir, 'touched-upload'), old, old);
    fs.writeFileSync(path.join(dir, 'loose.txt'), 'x');
    fs.utimesSync(path.join(dir, 'loose.txt'), old, old);

    const removed = await pruneUploads({ root: dir, retentionMs: 7 * day, now });
    assert.deepEqual(removed.map((p) => path.basename(p)).sort(), ['loose.txt', 'old-upload']);
    assert.deepEqual(fs.readdirSync(dir).sort(), ['fresh-upload', 'touched-upload']);
    assert.deepEqual(await pruneUploads({ root: path.join(dir, 'missing'), retentionMs: 7 * day, now }), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  assert.match(server, /startUploadPruner\(\);/);
  assert.match(server, /UPLOAD_RETENTION_MS = parseUploadRetentionMs\(process\.env\.UPLOAD_RETENTION_MS\)/);
});

test('probeGrokVersion is async, non-blocking, and cached per unchanged binary', async () => {
  const body = slice('const GROK_IMAGE_READ_MIN_VERSION', '\nclass GrokBridge');
  const load = () => new Function('fsp', 'path', 'execFile', 'process',
    `${body}; return { probeGrokVersion, grokVersionCache };`)(fsp, path, execFile, process);
  const { probeGrokVersion } = load();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grok-webui-probe-'));
  const bin = path.join(dir, 'grok');
  const counter = path.join(dir, 'calls');
  const writeBin = (version) => {
    fs.writeFileSync(bin, `#!/bin/sh\necho x >> "${counter}"\necho "grok ${version} (abc) [stable]"\n`, { mode: 0o755 });
  };
  const calls = () => (fs.existsSync(counter) ? fs.readFileSync(counter, 'utf8').trim().split('\n').filter(Boolean).length : 0);
  try {
    writeBin('1.0.52');
    const first = probeGrokVersion(bin);
    assert.equal(typeof first.then, 'function', 'probe must return a promise');
    const a = await first;
    assert.deepEqual(a.triple, [1, 0, 52]);
    assert.equal(a.verified, true);
    const b = await probeGrokVersion(bin);
    assert.deepEqual(b, a);
    assert.equal(calls(), 1, 'second probe of an unchanged binary should hit the cache');

    // Concurrent probes share work only after caching; at minimum results agree.
    const [c, d] = await Promise.all([probeGrokVersion(bin), probeGrokVersion(bin)]);
    assert.deepEqual(c.triple, [1, 0, 52]);
    assert.deepEqual(d.triple, [1, 0, 52]);
    assert.equal(calls(), 1);

    // Replacing the binary invalidates the cache.
    writeBin('1.0.60');
    const future = new Date(Date.now() + 10_000);
    fs.utimesSync(bin, future, future);
    const e = await probeGrokVersion(bin);
    assert.deepEqual(e.triple, [1, 0, 60]);
    assert.equal(calls(), 2);

    // Failures are not cached.
    const missing = path.join(dir, 'does-not-exist');
    const f = await probeGrokVersion(missing);
    assert.equal(f.verified, false);
    writeBin('1.0.61');
    fs.renameSync(bin, missing);
    const g = await probeGrokVersion(missing);
    assert.equal(g.verified, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('low UI items: effort controls hidden, pageshow reconnects only a closed stream, unload endpoint retained for ops', () => {
  const html = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8');
  assert.match(html, /<select id="effort"[^>]*\shidden/);
  assert.match(html, /<label class="prefs-field" hidden>\s*<span>Default effort<\/span>/);
  const pageshow = app.slice(app.indexOf("window.addEventListener('pageshow'"), app.indexOf("window.addEventListener('online'"));
  assert.match(pageshow, /if \(!state\.eventSource \|\| state\.eventSource\.readyState === EventSource\.CLOSED\) connectEvents\(\);/);
  assert.match(server, /Retained for ops\/API callers/);
  assert.match(server, /unloadMatch/);
  const unit = fs.readFileSync(path.join(root, 'systemd/grok-webui.service'), 'utf8');
  assert.match(unit, /^ReadWritePaths=.*__PROJECT_ROOT__(?!\/)/m);
});
