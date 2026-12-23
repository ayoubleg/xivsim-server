// Usage: node check-release-binaries.mjs <release-directory> [--require-linux] [--previous-manifest FILE]
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { checkPackVersions, packHeader } from './pack-version.mjs';
import { checkChangelog } from './check-changelog.mjs';

const exeName = 'xivsim.exe';
const linuxName = 'xivsim';
const wasmName = 'xivsim_bg.wasm.gz';
// Keep the marker list aligned with stage-web.mjs.
const privateMarker = /private-plugin|tea_fr_|private extension block/i;
const profilePath = /(?:[a-z]:[\\/](?:users|documents and settings)[\\/]|\/(?:home|Users|root)\/)/i;
const wasmHeader = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

function readLocal(directory, name) {
  const file = path.join(directory, name);
  try {
    if (!fs.lstatSync(file).isFile()) throw Error();
    return fs.readFileSync(file);
  } catch {
    throw Error(`${name}: cannot read a regular local file`);
  }
}

function verifyDigest(contents, entry, name) {
  if (!Number.isSafeInteger(entry?.size) || contents.length !== entry.size) {
    throw Error(`${name}: size differs from the manifest`);
  }
  const digest = createHash('sha256').update(contents).digest('hex');
  if (typeof entry.sha256 !== 'string' || entry.sha256.toLowerCase() !== digest) {
    throw Error(`${name}: SHA-256 differs from the manifest`);
  }
}

function scan(contents, name) {
  const step = 1024 * 1024;
  // Overlap chunks for markers that cross a boundary. Scan both UTF-16LE alignments.
  for (let offset = 0; offset < contents.length; offset += step) {
    const chunk = contents.subarray(offset, offset + step + 128);
    for (const candidate of [
      chunk.toString('latin1'),
      chunk.toString('utf16le'),
      chunk.toString('utf16le', 1),
    ]) {
      if (profilePath.test(candidate)) throw Error(`${name}: embedded profile path`);
      if (privateMarker.test(candidate)) throw Error(`${name}: embedded private extension marker`);
    }
  }
}

function readManifest(directory) {
  const contents = readLocal(directory, 'manifest.json');
  try {
    return JSON.parse(contents.toString('utf8'));
  } catch {
    throw Error('manifest.json: invalid JSON');
  }
}

function checkLinux(directory, manifest, programs, required) {
  const entries = programs.filter((entry) => entry?.name === linuxName);
  const key = `releases/${manifest.version}/${linuxName}`;
  // Windows-only hotfixes may still reference an earlier Linux release on R2.
  if (!required && !fs.existsSync(path.join(directory, linuxName)) && !entries.some((e) => e.key === key)) return false;
  const entry = entries[0];
  if (entries.length !== 1 || entry.platform !== 'linux' || entry.role !== 'sim' ||
      typeof manifest.version !== 'string' || entry.key !== key || entry.version !== manifest.version.replace(/^v/, '')) {
    throw Error(`${linuxName}: expected one Linux simulator entry matching the release`);
  }
  const elf = readLocal(directory, linuxName);
  verifyDigest(elf, entry, linuxName);
  if (elf.length < 64 || !elf.subarray(0, 7).equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1])) ||
      ![2, 3].includes(elf.readUInt16LE(16)) || elf.readUInt16LE(18) !== 62) {
    throw Error(`${linuxName}: expected a Linux x86-64 ELF executable`);
  }
  scan(elf, linuxName);
  return true;
}

function check(directory, requireLinux, previousFile) {
  const manifest = readManifest(directory);
  const previous = previousFile && JSON.parse(fs.readFileSync(previousFile, 'utf8'));
  const packs = manifest.packs || [];
  checkPackVersions(packs, previous?.packs);
  if (previous) checkChangelog(manifest, previous);
  const logic = new Map();
  for (const entry of packs) {
    if (!/^[\w.-]+\.xpk$/.test(entry.name)) throw Error('Invalid pack name');
    if (entry.key !== `xpk/${manifest.version}/${entry.name}`) {
      // Older audio or character packs can remain in the bucket untouched.
      if (previous && !previous.packs.some(p => p.key === entry.key && p.name === entry.name &&
          p.sha256 === entry.sha256 && p.version === entry.version && p.size === entry.size)) {
        throw Error(entry.name + ': unverified reference to an older pack');
      }
      continue;
    }
    const bytes = readLocal(directory, entry.name);
    verifyDigest(bytes, entry, entry.name);
    const header = packHeader(bytes, entry, logic);
    if (header.version !== entry.version) throw Error(entry.name + ': missing manifest version');
  }
  const programs = Array.isArray(manifest?.programs) ? manifest.programs : [];
  const entries = programs.filter((entry) => entry?.name === exeName);
  if (entries.length !== 1 || entries[0].platform !== 'windows' || entries[0].role !== 'sim') {
    throw Error(`${exeName}: expected one Windows simulator entry in the manifest`);
  }
  const wasmEntry = manifest?.play?.wasm;
  if (wasmEntry?.gzip !== true || typeof wasmEntry.key !== 'string' || wasmEntry.key.split('/').at(-1) !== wasmName) {
    throw Error(`${wasmName}: expected the gzip WASM entry in the manifest`);
  }

  const exe = readLocal(directory, exeName);
  verifyDigest(exe, entries[0], exeName);
  const peOffset = exe.length >= 64 ? exe.readUInt32LE(0x3c) : 0;
  if (exe[0] !== 0x4d || exe[1] !== 0x5a || peOffset < 64 || peOffset + 24 > exe.length ||
    exe.readUInt32LE(peOffset) !== 0x00004550) {
    throw Error(`${exeName}: invalid PE signature`);
  }
  scan(exe, exeName);
  const plugins = new Map([
    ['lemegeton.xivplugin.dll', 'windows'],
    ['lemegeton.xivplugin.so', 'linux'],
  ]);
  for (const entry of programs) {
    if (entry?.role !== 'plugin' && !/\.xivplugin\./i.test(entry?.name)) continue;
    const platform = plugins.get(entry.name);
    if (!platform || entry.platform !== platform || entry.role !== 'plugin') {
      throw Error('Unexpected public plugin or platform');
    }
    plugins.delete(entry.name);
    const bytes = readLocal(directory, entry.name);
    verifyDigest(bytes, entry, entry.name);
    if (platform === 'windows' ? bytes.toString('ascii', 0, 2) !== 'MZ' : bytes.readUInt32BE(0) !== 0x7f454c46) {
      throw Error(entry.name + ' is not a native library for this platform');
    }
    for (const symbol of ['xivsim_sdk_v1', 'xivsim_create_v1']) {
      if (!bytes.includes(symbol)) throw Error(entry.name + ' is missing ' + symbol);
    }
    scan(bytes, entry.name);
  }
  const includesLinux = checkLinux(directory, manifest, programs, requireLinux);

  const gzip = readLocal(directory, wasmName);
  verifyDigest(gzip, wasmEntry, wasmName);
  let wasm;
  try {
    if (gzip[0] !== 0x1f || gzip[1] !== 0x8b) throw Error();
    wasm = gunzipSync(gzip);
  } catch {
    throw Error(`${wasmName}: invalid gzip stream`);
  }
  if (!wasm.subarray(0, wasmHeader.length).equals(wasmHeader)) {
    throw Error(`${wasmName}: invalid WASM signature`);
  }
  scan(gzip, wasmName);
  scan(wasm, wasmName);
  return includesLinux;
}

const args = process.argv.slice(2);
const previous = args.indexOf('--previous-manifest');
const previousFile = previous > 0 && args[previous + 1] ? args.splice(previous, 2)[1] : undefined;
if (args.length !== 1 && !(args.length === 2 && args[1] === '--require-linux')) {
  console.error('Usage: node check-release-binaries.mjs <release-directory> [--require-linux] [--previous-manifest FILE]');
  process.exitCode = 1;
} else {
  try {
    const includesLinux = check(args[0], args[1] === '--require-linux', previousFile);
    console.log(`Verified ${exeName}${includesLinux ? ', ' + linuxName : ''} and ${wasmName}`);
  } catch (error) {
    console.error(`Release check failed: ${error.message}`);
    process.exitCode = 1;
  }
}
