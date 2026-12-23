import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xivsim-staging-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (name, contents) => {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents);
  };
  for (const script of ['stage-web.mjs', 'roots.mjs']) {
    write('scripts/' + script, fs.readFileSync(new URL('../scripts/' + script, import.meta.url)));
  }
  write('site/public/index.html', 'public page');
  write('public/previous.html', 'previous publication');
  const run = (...args) => spawnSync(process.execPath, [path.join(root, 'scripts', 'stage-web.mjs'), ...args], {
    env: { ...process.env, XIVSIM_WEB_PKG: '', XIVSIM_SITE_ROOT: path.join(root, 'site'), XIVSIM_ROOT: root },
    encoding: 'utf8',
  });
  const read = (name) => fs.readFileSync(path.join(root, 'public', name), 'utf8');
  return { write, run, read, publicFile: name => fs.readFileSync(path.join(root, 'public-site', name)),
    sharedFile: name => fs.readFileSync(path.join(root, 'shared-site', name)) };
}

test('public output isolates the wasm and logic from private data and deployment', t => {
  const { write, run, read, publicFile, sharedFile } = fixture(t);
  for (const f of ['index.html', 'xpkstore.js', 'library.js', 'creator.js', 'creator-preview.js', 'local-worker.js', 'library.css', 'pkg/xivsim.js', 'favicon.svg']) write('web/' + f, '');
  const module = gzipSync(Buffer.from('0061736d01000000', 'hex'));
  write('web/pkg/xivsim_bg.wasm.gz', module);
  write('static/config.json', '{}');
  write('packs/index.json', '{"packs":["tea","dsr"]}');
  write('site/data/index.json', '{"fights":[{"id":"tea","version":"1"},{"id":"dsr","version":"1"}]}');
  for (const id of ['tea', 'dsr']) write('site/data/' + id + '.json', '{"version":"1"}');
  for (const id of ['common', 'tea', 'dsr']) {
    write('packs/' + id + '/pack.toml', 'version = "1"');
    write('packs/' + id + '/manifest.json', '{"version":"1","files":[{"path":"game/index.toml"},{"path":"manifest.json"}]}');
  }
  for (const f of ['packs/chara_8.0/pack.toml', 'packs/tea/game/index.toml', 'packs/tea/players/notes', 'site/data/lobby/tea-full-room.jpg']) write(f, 'private');
  const result = run('--public');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(publicFile('play/pkg/xivsim_bg.wasm.gz'), module);
  assert.deepEqual(JSON.parse(publicFile('packs/tea/manifest.json')).files, []);
  for (const f of ['packs/chara_8.0/pack.toml', 'packs/tea/game/index.toml', 'packs/tea/players/notes', 'data/lobby/tea-full-room.jpg']) {
    assert.throws(() => publicFile(f), { code: 'ENOENT' });
  }
  assert.equal(read('previous.html'), 'previous publication');
  write('web/index.html', '"./pkg/xivsim.js" "./pkg/xivsim_bg.wasm"');
  for (const file of ['local-worker.js', 'creator-preview.js']) write('web/' + file, '"./pkg/xivsim.js"');
  const shared = run('--shared', '--version', 'v0.1.29');
  assert.equal(shared.status, 0, shared.stderr);
  assert.equal(JSON.parse(sharedFile('play/pkg/wasm-release.json')).size, module.length);
  assert.throws(() => sharedFile('play/pkg/xivsim_bg.wasm.gz'), { code: 'ENOENT' });
  write('site/data/tea.json', '{"version":"0"}');
  assert.equal(run('--public').status, 2);
  write('site/data/tea.json', '{"version":"1"}');
  write('packs/tea/manifest.json', '{"version":"1","files":[{"path":"pack.toml","size":13,"sha256":"stale"}]}');
  assert.equal(run('--public').status, 2);
  write('packs/tea/manifest.json', '{"version":"1","files":[]}');
  write('web/pkg/xivsim_bg.wasm.gz', gzipSync(Buffer.from('invalid')));
  assert.equal(run('--public').status, 2);
  assert.deepEqual(publicFile('play/pkg/xivsim_bg.wasm.gz'), module);
});

for (const [file, contents, reason] of [
  ['.cache/a.txt', 'hidden', 'hidden path'],
  ['.ENV.production', 'secret', 'hidden path'],
  ['nested/.dev.vars', 'secret', 'hidden path'],
  ['logs/latest.txt', 'local log', 'log or debug file'],
  ['build.LOG.1', 'local log', 'log or debug file'],
  ['app.PDB', 'debug symbols', 'log or debug file'],
  ['private-plugin.json', '{}', 'private extension marker'],
  ['readme.txt', '# >>> private extension block', 'private extension marker'],
  ['asset.bin', Buffer.from('private-plugin', 'utf16le'), 'private extension marker'],
  ['odd.bin', Buffer.concat([Buffer.of(5), Buffer.from('private-plugin', 'utf16le')]), 'private extension marker'],
]) {
  test(`rejects ${file} before replacing the output`, (t) => {
    const { write, run, read } = fixture(t);
    write('site/public/' + file, contents);
    const result = run();
    assert.equal(result.status, 2, result.stderr);
    assert.ok(result.stderr.includes(`${file} (${reason})`), result.stderr);
    assert.equal(read('previous.html'), 'previous publication');
  });
}

test('checks and stages a clean play plan with versioned imports', (t) => {
  const { write, run, read } = fixture(t);
  write('web/index.html', '"./pkg/xivsim.js" "./pkg/xivsim_bg.wasm"');
  for (const file of ['local-worker.js', 'creator-preview.js']) write('web/' + file, '"./pkg/xivsim.js"');
  for (const file of ['xpkstore.js', 'library.js', 'creator.js', 'library.css', 'pkg/xivsim.js']) {
    write('web/' + file, '');
  }
  write('web/favicon.svg', '<svg/>');
  write('static/config.json', '{}');
  write('packs/example/logic.toml', '');
  write('packs/example/game/asset.dat', 'excluded game file');

  const check = run('--with-play', '--check', '--version', 'test-1');
  assert.equal(check.status, 0, check.stderr);
  assert.equal(read('previous.html'), 'previous publication');

  write('web/creator-preview.js', '/* missing import */');
  for (const flags of [['--check'], []]) {
    const invalid = run('--with-play', '--version', 'test-1', ...flags);
    assert.equal(invalid.status, 2, invalid.stderr);
    assert.match(invalid.stderr, /creator-preview\.js/);
    assert.equal(read('previous.html'), 'previous publication');
  }
  write('web/creator-preview.js', '"./pkg/xivsim.js"');
  const stage = run('--with-play', '--version', 'test-1');
  assert.equal(stage.status, 0, stage.stderr);
  assert.equal(read('index.html'), 'public page');
  assert.equal(read('play/favicon.svg'), '<svg/>');
  assert.equal(read('play/index.html'), '"./pkg/xivsim.js?v=test-1" "./pkg/xivsim_bg.wasm?v=test-1"');
  for (const file of ['local-worker.js', 'creator-preview.js']) {
    assert.equal(read('play/' + file), '"./pkg/xivsim.js?v=test-1"');
  }
  assert.throws(() => read('packs/example/game/asset.dat'), { code: 'ENOENT' });
});
