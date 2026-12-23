import history from '../src/changelog.json' with { type: 'json' };
import { catalog, components, languages, compareVersions, versionParts } from '../src/updates.js';

function requireNote(value, message) {
  if (!value) throw Error('changelog.json: ' + message);
}

// A release is built from an explicit list of public changes, never from commit subjects.
export function checkChangelog(manifest, previous) {
  const serialized = JSON.stringify(history);
  requireNote(!/private-plugin|https?:|[a-z]:[\\/]|\/(?:home|users|root|files)\/|\.xpk\b|\b(?:token|secret|password)\b/i.test(serialized), 'non-public text');
  const current = history[0];
  requireNote(manifest.version.replace(/^v/, '') === current.version, 'add release ' + manifest.version);
  for (const [i, release] of history.entries()) {
    requireNote(versionParts(release.version) && !release.version.startsWith('v'), 'invalid release');
    if (i) requireNote(compareVersions(history[i - 1].version, release.version) > 0, 'use descending release order');
    const seen = new Set();
    requireNote(release.changes.length, 'missing changes');
    for (const note of release.changes) {
      requireNote(components.includes(note.id) && !seen.has(note.id), 'unknown or repeated component');
      seen.add(note.id);
      if (note.id === 'simulator') requireNote(note.version === undefined, 'simulator follows the release');
      else requireNote(versionParts(note.version) && !note.version.startsWith('v'), 'invalid pack version');
      requireNote(languages.every(lang => typeof note[lang] === 'string' && note[lang].trim()), 'missing translation for ' + note.id);
      requireNote(Object.keys(note).every(k => ['id', 'version', ...languages].includes(k)), 'unexpected note field');
    }
  }
  const { latest } = catalog(current.version);
  const noted = new Set(current.changes.map(c => c.id));
  const requireChanged = (entry, prior, id) => {
    requireNote(entry.version === latest[id], 'incorrect version for ' + id);
    if (!prior || prior.sha256 !== entry.sha256) requireNote(noted.has(id), 'missing change for ' + id);
  };
  for (const entry of manifest.programs || []) {
    if (entry.name === 'xivsim.exe' || entry.name === 'xivsim') {
      requireChanged(entry, previous?.programs?.find(p => p.name === entry.name), 'simulator');
    }
  }
  for (const entry of manifest.packs || []) {
    const id = entry.fight.startsWith('chara_') ? 'chara' : entry.fight + (entry.audio ? '-audio' : '');
    requireChanged(entry, previous?.packs?.find(p => p.name === entry.name), id);
  }
  if (manifest.play?.wasm && manifest.play.wasm.sha256 !== previous?.play?.wasm?.sha256) {
    requireNote(noted.has('simulator'), 'missing change for the web simulator');
  }
}
