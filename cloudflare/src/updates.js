// Only this authored, translated history is public. Do not fetch the download
// manifest or derive notes from a build directory, git, or the user's session.
import history from './changelog.json' with { type: 'json' };

export const languages = ['en', 'fr', 'de', 'ja'];
export const components = ['simulator', 'dsr', 'tea', 'dsr-audio', 'tea-audio', 'chara'];
const tag = typeof XIVSIM_RELEASE_TAG === 'string' ? XIVSIM_RELEASE_TAG : history[0].version;

// Historical tags include a single letter after the patch (0.1.9 < 0.1.9a < 0.1.10).
export function versionParts(value) {
  const match = /^v?(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})([a-z]?)$/.exec(value);
  return match && [+match[1], +match[2], +match[3], match[4].charCodeAt(0) || 0];
}

export function compareVersions(a, b) {
  const lhs = versionParts(a), rhs = versionParts(b);
  if (!lhs || !rhs) throw Error('Invalid version');
  for (let i = 0; i < lhs.length; i++) if (lhs[i] !== rhs[i]) return lhs[i] - rhs[i];
  return 0;
}

export function catalog(release = tag) {
  const version = release.replace(/^v/, '');
  const index = history.findIndex(r => r.version === version);
  if (index < 0) return null;
  const releases = history.slice(index);
  const latest = { simulator: version };
  const notes = releases.flatMap(r => r.changes);
  for (const id of components.slice(1)) {
    // All packs were 0.1.0 when the history began, including audio and characters.
    latest[id] = notes.find(c => c.id === id)?.version ?? '0.1.0';
  }
  return { latest, releases };
}

const published = catalog();

export function checkUpdate(request, url = new URL(request.url)) {
  const headers = {
    'access-control-allow-origin': '*',
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'public, max-age=60',
  };
  const respond = (doc, status = 200) => new Response(request.method === 'HEAD' ? null : JSON.stringify(doc), { status, headers });
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    headers.allow = 'GET, HEAD';
    return respond({ error: 'method' }, 405);
  }
  if (!published) return respond({ error: 'unavailable' }, 503);
  const params = url.searchParams;
  const lang = params.get('lang') ?? 'en';
  const allowed = ['lang', 'version', ...components.slice(1)];
  for (const [key, value] of params) {
    if (!allowed.includes(key) || params.getAll(key).length !== 1 ||
        !(key === 'lang' ? languages.includes(value) : versionParts(value))) {
      return respond({ error: 'invalid_query' }, 400);
    }
  }

  const { latest, releases } = published;
  const installed = params.get('version');
  const full = !installed && !components.slice(1).some(id => params.has(id));
  const changes = [];
  for (const release of releases) {
    const newer = full || (installed && compareVersions(release.version, installed) > 0);
    const notes = [];
    for (const note of release.changes) {
      if (!components.includes(note.id)) continue;
      // Explicitly installed packs can be newer or older than the bundled ones.
      const current = note.id !== 'simulator' && params.get(note.id);
      if (current ? compareVersions(note.version, current) <= 0 : !newer) continue;
      notes.push({ id: note.id, version: note.version ?? release.version, text: note[lang] });
    }
    if (notes.length) changes.push({ version: release.version, notes });
  }
  const update = full || components.some(id => {
    const current = params.get(id === 'simulator' ? 'version' : id);
    return current && compareVersions(latest[id], current) > 0;
  });
  return respond({ update, latest, changes });
}
