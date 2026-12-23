import { crc32 } from 'node:zlib';
import { parseSiteToml } from './release-plan.mjs';

// The XPK writer stores xpk.toml first, uncompressed. Use the actual archive,
// including when the release directory and the checkout are different versions.
export function packHeader(bytes, entry, logicById) {
  const { name, fight, audio } = entry;
  const bad = () => { throw Error(name + ': invalid XPK header or wrong pack variant'); };
  if (bytes.length < 38 || bytes.readUInt32LE(0) !== 0x04034b50 || bytes.readUInt16LE(8) !== 0 ||
      bytes.readUInt16LE(26) !== 8 || bytes.toString('utf8', 30, 38) !== 'xpk.toml') bad();
  const start = 38 + bytes.readUInt16LE(28);
  const size = bytes.readUInt32LE(18);
  if (size !== bytes.readUInt32LE(22) || size > 65536 || start + size > bytes.length) bad();
  const header = bytes.subarray(start, start + size);
  if (crc32(header) !== bytes.readUInt32LE(14)) bad();
  const { top } = parseSiteToml(header.toString('utf8'));
  if (top.id !== (audio ? fight + '-audio' : fight) || top.public !== entry.public || (audio && top.public) ||
      !/^\d+\.\d+\.\d+$/.test(top.version) || !/^[0-9a-f]{64}$/.test(top.logic_hash)) bad();
  if (entry.version !== undefined && entry.version !== top.version) throw Error(name + ': manifest version differs from XPK');
  if (logicById?.has(top.id) && logicById.get(top.id) !== top.logic_hash) throw Error(name + ': full and public logic differ');
  logicById?.set(top.id, top.logic_hash);
  return top;
}

export function checkPackVersions(packs, previous = []) {
  const seen = new Map();
  for (const pack of packs) {
    const old = previous.find(p => p.name === pack.name);
    if (old?.sha256 && old.sha256 !== pack.sha256 && old.version) {
      if (!/^\d+\.\d+\.\d+$/.test(pack.version) || !/^\d+\.\d+\.\d+$/.test(old.version)) {
        throw Error(pack.name + ': missing or invalid pack version');
      }
      const current = pack.version.split('.').map(Number);
      const prior = old.version.split('.').map(Number);
      const changed = current.findIndex((n, i) => n !== prior[i]);
      if (changed < 0 || current[changed] < prior[changed]) {
        throw Error(pack.name + ': content changed, increase the pack version above ' + old.version);
      }
    }
    if (pack.audio) continue;
    const pair = seen.get(pack.fight);
    if (pair && pair.version !== pack.version) throw Error(pack.fight + ': full and public versions differ');
    seen.set(pack.fight, pack);
  }
}
