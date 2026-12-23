// What upload-release.mjs needs to read the site's configuration (site/site.toml, site/site.public.toml): a small TOML
// reader limited to what those files use, and the translation of their entries into --pack / --program specs.
// No npm dependency. Supported TOML: comments (#), `[[table]]` headers, `key = "string"` (escapes \\ \" \n \t) and
// `key = bare` (numbers, true, false). Anything else (inline tables, arrays, multi-line strings, [plain] tables) throws,
// so a change of the file's format is noticed instead of silently misread.
import path from 'node:path';

/** `# comment` outside a basic string -> the line without it. */
function stripComment(line) {
  let inStr = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (inStr && c === '\\') i++;
    else if (c === '"') inStr = !inStr;
    else if (c === '#' && !inStr) return line.slice(0, i);
  }
  return line;
}

const unescape = (s) => s.replace(/\\(.)/g, (_, c) => ({ n: '\n', t: '\t', '"': '"', '\\': '\\' })[c] ?? (() => { throw new Error(`unsupported escape \\${c}`); })());

/** @returns {{top: object, tables: Record<string, object[]>}} */
export function parseSiteToml(text) {
  const top = {};
  const tables = {};
  let cur = top;
  text.split(/\r?\n/).forEach((raw, n) => {
    const line = stripComment(raw).trim();
    if (!line) return;
    const at = `line ${n + 1}`;
    let m = /^\[\[\s*([A-Za-z0-9_.-]+)\s*\]\]$/.exec(line);
    if (m) {
      cur = {};
      (tables[m[1]] ||= []).push(cur);
      return;
    }
    if (line.startsWith('[')) throw new Error(`${at}: unsupported table header: ${line}`);
    m = /^([A-Za-z0-9_-]+)\s*=\s*(.+)$/.exec(line);
    if (!m) throw new Error(`${at}: cannot read: ${line}`);
    const v = m[2].trim();
    if (v.startsWith('"')) {
      const s = /^"((?:[^"\\]|\\.)*)"$/.exec(v);
      if (!s) throw new Error(`${at}: unsupported string: ${v}`);
      cur[m[1]] = unescape(s[1]);
    } else if (/^-?\d+(\.\d+)?$/.test(v)) cur[m[1]] = Number(v);
    else if (v === 'true' || v === 'false') cur[m[1]] = v === 'true';
    else throw new Error(`${at}: unsupported value: ${v}`);
  });
  return { top, tables };
}

/**
 * The --pack and --program specs the site file implies, in its order. `exists(file)` says whether a path (relative to the
 * sim checkout) exists. An entry whose file is missing is skipped, with a message.
 * Public profiles link to GitHub Releases and never contribute files to an R2 plan.
 * @returns {{packs: string[], programs: string[], skipped: string[]}}
 */
export function planFromSite(text, exists) {
  const { top, tables } = parseSiteToml(text);
  const out = { packs: [], programs: [], skipped: [] };
  if (top.profile === 'public') return out;
  const seen = new Set();
  const take = (list, spec, name, file) => {
    if (!exists(file)) return out.skipped.push(`${name}: ${file} does not exist, skipped`);
    if (seen.has(name)) return out.skipped.push(`${name}: listed twice, the first one is kept`);
    seen.add(name);
    list.push(spec);
  };
  for (const p of tables.pack || []) {
    for (const key of ['file', 'public_file']) {
      if (!p[key]) continue;
      take(out.packs, `${p.fight}=${p[key]}`, path.posix.basename(p[key].replace(/\\/g, '/')), p[key]);
    }
  }
  for (const d of tables.download || []) {
    if (!d.file) continue;
    const name = d.name || path.posix.basename(d.file.replace(/\\/g, '/'));
    take(out.programs, `${d.platform || ''}:${d.role || 'sim'}:${name}:${d.label || ''}=${d.file}`, name, d.file);
  }
  return out;
}

/** One `--program platform:role:name[:label]=file` -> its parts (the label may itself contain ":"). */
export function parseProgramSpec(spec) {
  const i = spec.indexOf('=');
  const [platform, role, name, ...rest] = spec.slice(0, i).split(':');
  return { platform, role: role || 'sim', name, label: rest.join(':') || undefined, file: spec.slice(i + 1) };
}
