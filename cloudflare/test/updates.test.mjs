import test from 'node:test';
import assert from 'node:assert/strict';
import history from '../src/changelog.json' with { type: 'json' };
import { catalog, checkUpdate, compareVersions, languages } from '../src/updates.js';
import { checkChangelog } from '../scripts/check-changelog.mjs';

const request = (query, method = 'GET') => checkUpdate(new Request('https://test.invalid/api/check-update?' + query, { method }));
const read = query => request(query).json();
const latest = catalog().latest;

test('newest first, cumulative, with numeric patch and suffix ordering', async () => {
  assert.ok(compareVersions('0.1.9a', '0.1.9') > 0);
  assert.ok(compareVersions('v0.1.9a', '0.1.10') < 0);
  const old = await read('version=v0.1.9a&lang=fr');
  assert.equal(old.update, true);
  assert.deepEqual(old.changes.slice(-3).map(c => c.version), ['0.1.12', '0.1.11', '0.1.10']);
  assert.ok(old.changes.some(c => c.notes.some(n => n.text.includes('réglages'))));
  assert.equal((await read('version=0.1.9')).changes.at(-1).version, '0.1.9a');
  for (const installed of [latest.simulator, '20.0.0']) {
    assert.deepEqual(await read('version=' + installed), { update: false, latest, changes: [] });
  }
  assert.equal(catalog('v0.1.11').latest.dsr, '0.1.0');
  assert.equal(catalog('v0.1.11').releases[0].version, '0.1.11');
  assert.equal(catalog('v99.0.0'), null);
});

test('one installed pack can lag behind a current executable, without repeating unrelated notes', async () => {
  const lagging = await read('version=' + latest.simulator + '&dsr=0.1.0&tea=' + latest.tea);
  assert.equal(lagging.update, true);
  assert.deepEqual(lagging, await read('dsr=0.1.0'));
  assert.ok(lagging.changes.length);
  assert.ok(lagging.changes.flatMap(c => c.notes).every(n => n.id === 'dsr' && n.version !== '0.1.0'));
  assert.deepEqual(await read('dsr=' + latest.dsr), { update: false, latest, changes: [] });
  const explicit = await read('version=0.1.10&tea=' + latest.tea);
  assert.ok(explicit.changes.flatMap(c => c.notes).every(n => n.id !== 'tea'));
});

test('only translated text and version identifiers are public', async () => {
  for (const lang of languages) {
    const response = request('lang=' + lang);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('access-control-allow-origin'), '*');
    assert.equal(response.headers.get('set-cookie'), null);
    const data = await response.json();
    assert.deepEqual(data.changes, history.map(r => ({ version: r.version,
      notes: r.changes.map(n => ({ id: n.id, version: n.version ?? r.version, text: n[lang] })) })));
    assert.doesNotMatch(JSON.stringify(data), /private-plugin|https?:|\.xpk|sha256|\.exe|\/files\/|r2_key|[a-z]:\\/i);
  }
  assert.equal(await request('', 'HEAD').text(), '');
  assert.equal(request('', 'POST').status, 405);
  for (const query of ['dsr=1', 'version=', 'version=0.1.3&version=0.1.4', 'version=0.1.10-pre', 'lang=ru', 'other=abc']) {
    assert.equal(request(query).status, 400);
    assert.deepEqual(await read(query), { error: 'invalid_query' });
  }
});

test('a release with a missing changelog or a stale pack version is refused', () => {
  const current = { version: 'v' + latest.simulator, packs: [{ name: 'dsr.xpk', fight: 'dsr', version: latest.dsr, sha256: 'abc' }] };
  checkChangelog(current, current);
  assert.throws(() => checkChangelog({ ...current, version: 'v10.0.1' }, current), /add release/);
  const stale = { ...current, packs: [{ ...current.packs[0], version: '0.1.0' }] };
  assert.throws(() => checkChangelog(stale, current), /incorrect version/);
});
