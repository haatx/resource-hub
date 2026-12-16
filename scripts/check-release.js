#!/usr/bin/env node
/* ---------------------------------------------------------------------------
   Release content check.

   Fails when published text contains a term from a private list kept outside
   the repository. Run it from inside the git repository to check:

     node scripts/check-release.js
         every tracked file (text, and the text inside PDFs, PNGs, JPEGs and
         other binaries), every tracked path, the current branch name, and
         each commit in origin/main..HEAD: message, trailers, author and
         committer
     node scripts/check-release.js --range A..B
         the same, with another commit range
     node scripts/check-release.js --rev C --branch NAME
         the files and paths of commit C instead of the working tree, and
         NAME instead of the current branch (--branch can repeat)
     node scripts/check-release.js --all-history
         every commit, path, file version, ref name and tag reachable from
         any ref; works in a bare mirror clone
     node scripts/check-release.js --text FILE        (--text - reads stdin)
         any text, such as a pull request title and description
     node scripts/check-release.js --files PATH...
         files or folders outside git, such as copies of published files
     node scripts/check-release.js --self-test
         the tests, with a made-up list in a temporary folder

   Settings, both paths to files outside the repository:
     RELEASE_TERMS_FILE     the list, one term per line; lines starting with
                            "#" are comments. A plain line matches anywhere,
                            in any capitalization, inside longer words too.
                            A line "word <term>" matches only as a whole
                            word, in any capitalization: not next to a letter
                            or digit. A space in a term matches any run of
                            whitespace.
     RELEASE_APPROVED_FILE  optional exceptions, fields separated by tabs:
                              phrase <TAB> exact phrase <TAB> note
                              file <TAB> repo-relative path <TAB> SHA-256 <TAB> note
                            A phrase is allowed wherever it appears. A file
                            whose content still has that hash is not scanned
                            (its path still is); when the file changes, the
                            exception lapses.
   With the list unset, missing or empty, the check fails.

   Binary files are read as text in several ways: runs of printable bytes
   (also as UTF-16), Flate-compressed PDF streams and PDF hex strings, PNG
   text chunks, and JPEG metadata segments.

   Output names each location (file:line, commit, ref, or "text") and its
   type, then a count. It never prints a matched term or the text around it,
   and masks any match inside a printed path or ref name. For private use
   only, --show also prints each match with its context.
   Exit status: 0 clean, 1 matches found, 2 the check could not run.
   No dependencies.
--------------------------------------------------------------------------- */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const zlib = require('zlib');
const crypto = require('crypto');

/* binary files: the shortest run of printable characters read as text, in
   general, inside a metadata segment, and inside compressed or encoded data
   (image data, filtered PDF streams), where chance matches are likeliest */
const MIN_RUN = 6;
const META_RUN = 4;
const PACKED_RUN = 10;
const MAX_INFLATE = 256 * 1024 * 1024;

class SetupError extends Error {}

/* ------------------------------------------------------------- lists --- */
function parseTerms(text){
  const terms = [];
  for(const raw of text.split(/\r?\n/)){
    const line = raw.trim();
    if(!line || line.startsWith('#')) continue;
    if(line.startsWith('word ')) {
      const t = line.slice(5).trim();
      if(t) terms.push({ whole: true, text: t });
    } else terms.push({ whole: false, text: line });
  }
  return terms;
}

function parseApproved(text){
  const out = { phrases: [], files: new Map() };
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.replace(/\s+$/, '');
    if(!line.trim() || line.trim().startsWith('#')) return;
    const f = line.split('\t');
    if(f[0] === 'phrase' && f.length >= 2 && f[1].trim()) out.phrases.push(f[1].trim());
    else if(f[0] === 'file' && f.length >= 3 && f[1].trim() && /^[0-9a-f]{64}$/i.test(f[2].trim())) {
      const p = normPath(f[1].trim());
      if(!out.files.has(p)) out.files.set(p, new Set());
      out.files.get(p).add(f[2].trim().toLowerCase());
    } else throw new SetupError(`RELEASE_APPROVED_FILE line ${i + 1} is not in a known form.`);
  });
  return out;
}

function loadTerms(){
  const file = process.env.RELEASE_TERMS_FILE;
  if(!file) throw new SetupError('RELEASE_TERMS_FILE is not set, so there is nothing to check against. The check cannot pass without its list.');
  let text;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch(e) { throw new SetupError('RELEASE_TERMS_FILE names a file that cannot be read. The check cannot pass without its list.'); }
  const terms = parseTerms(text);
  if(!terms.length) throw new SetupError('RELEASE_TERMS_FILE has no terms in it. The check cannot pass without its list.');
  return terms;
}

function loadApproved(){
  const file = process.env.RELEASE_APPROVED_FILE;
  if(!file) return parseApproved('');
  let text;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch(e) { throw new SetupError('RELEASE_APPROVED_FILE names a file that cannot be read.'); }
  return parseApproved(text);
}

/* ------------------------------------------------------------ matching --- */
const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const spaced = s => s.trim().split(/\s+/).map(esc).join('\\s+');
const normPath = p => p.replace(/\\/g, '/').replace(/^\.\//, '');

class Scanner {
  constructor(terms, approved){
    this.terms = terms;
    this.re = new RegExp(terms.map(t => {
      const body = spaced(t.text);
      return '(' + (t.whole ? `(?<![\\p{L}\\p{N}])${body}(?![\\p{L}\\p{N}])` : body) + ')';
    }).join('|'), 'giu');
    this.phrases = approved.phrases.map(p => new RegExp(spaced(p), 'gu'));
    this.files = approved.files;
  }
  /* matches in s, less any inside an approved phrase; keep(index, length)
     can drop a match early */
  find(s, keep){
    const re = this.re;
    re.lastIndex = 0;
    let out = [], m;
    while((m = re.exec(s))) {
      if(!m[0].length) { re.lastIndex++; continue; }
      if(keep && !keep(m.index, m[0].length)) continue;
      out.push({ index: m.index, length: m[0].length, term: m.slice(1).findIndex(x => x !== undefined) });
    }
    if(out.length && this.phrases.length) {
      const spans = [];
      for(const p of this.phrases) {
        p.lastIndex = 0;
        let q;
        while((q = p.exec(s))) { spans.push([q.index, q.index + q[0].length]); if(!q[0].length) p.lastIndex++; }
      }
      out = out.filter(h => !spans.some(([b, e]) => h.index >= b && h.index + h.length <= e));
    }
    return out;
  }
  mask(s){
    const hits = this.find(s);
    for(let i = hits.length - 1; i >= 0; i--) s = s.slice(0, hits[i].index) + '***' + s.slice(hits[i].index + hits[i].length);
    return s;
  }
  approvedFile(p, buf){
    const set = this.files.get(normPath(p));
    return !!set && set.has(crypto.createHash('sha256').update(buf).digest('hex'));
  }
}

/* ------------------------------------------------------------- content --- */
const printable = c => (c >= 0x20 && c <= 0x7e) || c === 0x09 || c === 0x0a || c === 0x0d;

function context(s, h, width){
  const b = Math.max(0, h.index - width), e = Math.min(s.length, h.index + h.length + width);
  return (s.slice(b, e)).replace(/[^\x20-\x7e]/g, '.');
}

/* text: one hit per match, with its line */
function textHits(sc, s, type){
  const hits = sc.find(s);
  if(!hits.length) return [];
  return hits.map(h => {
    let line = 1;
    for(let i = s.indexOf('\n'); i >= 0 && i < h.index; i = s.indexOf('\n', i + 1)) line++;
    const ls = s.lastIndexOf('\n', h.index - 1) + 1;
    let le = s.indexOf('\n', h.index); if(le < 0) le = s.length;
    const lineText = s.slice(ls, le).replace(/\r$/, '');
    const col = h.index - ls;
    const ctx = lineText.length > 200 ? lineText.slice(Math.max(0, col - 80), col + h.length + 80) : lineText;
    return { type, line, term: h.term, ctx };
  });
}

/* a decoded binary string: a match counts only inside a run of printable
   characters at least `min` long (a number, or a function of the match's
   index), so that compressed or random bytes don't produce chance matches */
function runHits(sc, s, type, min, skip){
  return sc.find(s, (i, n) => {
    if(skip && skip(i)) return false;
    const need = typeof min === 'function' ? min(i) : min;
    if(n >= need) return true;
    let b = i, e = i + n;
    while(b > 0 && printable(s.charCodeAt(b - 1))) b--;
    while(e < s.length && printable(s.charCodeAt(e))) e++;
    return e - b >= need;
  }).map(h => ({ type, index: h.index, term: h.term, ctx: context(s, h, 40) }));
}

/* bytes read as Latin-1 and as UTF-16 in both byte orders and alignments;
   one match is counted once, at the byte where it starts. `min` and `skip`
   take byte offsets. */
function bytesHits(sc, buf, type, min, at, skip){
  const hits = [], seen = new Set();
  const add = (list, pos) => {
    for(const h of list) {
      const p = pos(h.index);
      if(seen.has(p) || (skip && skip(p))) continue;
      seen.add(p);
      h.at = at == null ? p : at;
      hits.push(h);
    }
  };
  const minAt = pos => typeof min === 'function' ? i => min(pos(i)) : min;
  add(runHits(sc, buf.toString('latin1'), type, min, skip), i => i);
  if(buf.length >= 4 && buf.includes(0)) {
    for(const o of [0, 1]) {
      const b = buf.subarray(o, o + ((buf.length - o) & ~1));
      const le = i => o + 2 * i, be = i => o + 2 * i + 1;
      add(runHits(sc, b.toString('utf16le'), type, minAt(le)), le);
      const sw = Buffer.from(b); sw.swap16();
      add(runHits(sc, sw.toString('utf16le'), type, minAt(be)), be);
    }
  }
  return hits;
}

function inflate(data){
  try { return zlib.inflateSync(data, { finishFlush: zlib.constants.Z_SYNC_FLUSH, maxOutputLength: MAX_INFLATE }); }
  catch(e) { return null; }
}

/* PDF hex strings, such as metadata written as <FEFF...> */
function pdfHexHits(sc, s, type, at){
  const hits = [];
  const re = /<([0-9A-Fa-f\s]{8,})>/g;
  let m;
  while((m = re.exec(s))) {
    const hex = m[1].replace(/\s+/g, '');
    const b = Buffer.from(hex.length % 2 ? hex + '0' : hex, 'hex');
    let text;
    if(b.length >= 2 && b[0] === 0xfe && b[1] === 0xff) {
      const sw = Buffer.from(b.subarray(2, 2 + ((b.length - 2) & ~1))); sw.swap16();
      text = sw.toString('utf16le');
    } else text = b.toString('latin1');
    for(const h of runHits(sc, text, type, MIN_RUN)) hits.push(Object.assign(h, { at: at == null ? m.index : at }));
  }
  return hits;
}

/* PDF: hex strings, Flate streams decoded, and the metadata of embedded
   JPEGs; a filtered stream's raw bytes are marked as packed */
function pdfHits(sc, buf, packed){
  const hits = [];
  hits.push(...pdfHexHits(sc, buf.toString('latin1'), 'pdf string'));
  let pos = 0;
  for(;;) {
    const i = buf.indexOf('stream', pos, 'latin1');
    if(i < 0) break;
    pos = i + 6;
    if(i >= 3 && buf.toString('latin1', i - 3, i) === 'end') continue;
    let s = i + 6;
    if(buf[s] === 0x0d) s++;
    if(buf[s] === 0x0a) s++;
    else if(buf[s - 1] !== 0x0d) continue;
    const e = buf.indexOf('endstream', s, 'latin1');
    if(e < 0) break;
    pos = e + 9;
    const pre = buf.toString('latin1', Math.max(0, i - 4096), i);
    const dict = pre.slice(pre.lastIndexOf('obj') + 3);
    const data = buf.subarray(s, e);
    if(/\/Filter\b/.test(dict)) packed.push([s, e]);
    if(/\/DCTDecode\b/.test(dict) && data[0] === 0xff && data[1] === 0xd8) {
      hits.push(...jpegHits(sc, data, s, [], []).filter(h => h.type === 'jpeg metadata'));
      continue;
    }
    if(data.length < 2 || (data[0] & 0x0f) !== 8 || ((data[0] << 8) | data[1]) % 31) continue;
    const out = inflate(data);
    if(!out) continue;
    hits.push(...bytesHits(sc, out, 'pdf stream', MIN_RUN, s));
    hits.push(...pdfHexHits(sc, out.toString('latin1'), 'pdf stream', s));
  }
  return hits;
}

/* PNG: text chunks, decoded where compressed; image data marked as packed */
function pngHits(sc, buf, skip, packed){
  const hits = [];
  const add = (text, at) => { for(const h of runHits(sc, text, 'png text', 1)) hits.push(Object.assign(h, { at })); };
  let p = 8;
  while(p + 8 <= buf.length) {
    const len = buf.readUInt32BE(p), type = buf.toString('latin1', p + 4, p + 8);
    const at = p + 8, end = Math.min(buf.length, at + len);
    const d = buf.subarray(at, end);
    if(type === 'tEXt') { add(d.toString('latin1').replace('\0', ': '), at); skip.push([at, end]); }
    else if(type === 'zTXt') {
      const z = d.indexOf(0);
      const out = z >= 0 ? inflate(d.subarray(z + 2)) : null;
      add(d.toString('latin1', 0, Math.max(z, 0)) + ': ' + (out ? out.toString('latin1') : ''), at);
      packed.push([at, end]);
    } else if(type === 'iTXt') {
      const z = d.indexOf(0);
      const lang = z >= 0 ? d.indexOf(0, z + 3) : -1, tkw = lang >= 0 ? d.indexOf(0, lang + 1) : -1;
      if(tkw >= 0) {
        const compressed = d[z + 1] === 1;
        const body = compressed ? inflate(d.subarray(tkw + 1)) : d.subarray(tkw + 1);
        add([d.toString('utf8', 0, z), d.toString('utf8', z + 3, lang), d.toString('utf8', lang + 1, tkw), body ? body.toString('utf8') : ''].join(': '), at);
        (compressed ? packed : skip).push([at, end]);
      }
    } else if(type === 'IDAT' || type === 'fdAT' || type === 'iCCP') packed.push([at, end]);
    if(type === 'IEND') break;
    p += 12 + len;
  }
  return hits;
}

/* JPEG: metadata segments (APPn and comments); scan data marked as packed */
function jpegHits(sc, buf, base, skip, packed){
  const hits = [];
  let p = 2;
  while(p + 4 <= buf.length) {
    if(buf[p] !== 0xff) break;
    const mk = buf[p + 1];
    if(mk === 0xff) { p++; continue; }
    if(mk === 0xd8 || mk === 0x01 || (mk >= 0xd0 && mk <= 0xd7)) { p += 2; continue; }
    if(mk === 0xd9) break;
    if(mk === 0xda) { packed.push([base + p, base + buf.length]); break; }
    const len = buf.readUInt16BE(p + 2);
    if((mk >= 0xe0 && mk <= 0xef) || mk === 0xfe) {
      hits.push(...bytesHits(sc, buf.subarray(p + 4, p + 2 + len), 'jpeg metadata', META_RUN, base + p + 4));
      skip.push([base + p + 4, base + p + 2 + len]);
    }
    p += 2 + len;
  }
  return hits;
}

function kindOf(buf){
  if(buf.subarray(0, 1024).indexOf('%PDF-', 0, 'latin1') >= 0) return 'pdf';
  if(buf.length >= 8 && buf.readUInt32BE(0) === 0x89504e47 && buf.readUInt32BE(4) === 0x0d0a1a0a) return 'png';
  if(buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
  if(buf.length >= 2 && ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff))) return 'utf16';
  if(buf.subarray(0, 8000).includes(0)) return 'binary';
  return 'text';
}

/* every match in a file's content */
function contentHits(sc, buf){
  const kind = kindOf(buf);
  if(kind === 'text') return textHits(sc, buf.toString('utf8'), 'file content');
  if(kind === 'utf16') {
    const b = Buffer.from(buf.subarray(2, 2 + ((buf.length - 2) & ~1)));
    if(buf[0] === 0xfe) b.swap16();
    return textHits(sc, b.toString('utf16le'), 'file content');
  }
  const hits = [], skip = [], packed = [];
  if(kind === 'pdf') hits.push(...pdfHits(sc, buf, packed));
  if(kind === 'png') hits.push(...pngHits(sc, buf, skip, packed));
  if(kind === 'jpeg') hits.push(...jpegHits(sc, buf, 0, skip, packed));
  const inside = (spans, p) => spans.some(([b, e]) => p >= b && p < e);
  hits.push(...bytesHits(sc, buf, 'binary text', packed.length ? p => inside(packed, p) ? PACKED_RUN : MIN_RUN : MIN_RUN, null,
    skip.length ? p => inside(skip, p) : null));
  return hits;
}

/* -------------------------------------------------------------- report --- */
class Report {
  constructor(sc, show){ this.sc = sc; this.show = show; this.n = 0; this.types = new Map(); this.seen = new Map(); }
  scanned(what, n = 1){ this.seen.set(what, (this.seen.get(what) || 0) + n); }
  add(where, hit){
    this.n++;
    this.types.set(hit.type, (this.types.get(hit.type) || 0) + 1);
    const loc = hit.line ? `${where}:${hit.line}` : hit.at != null ? `${where} (byte ${hit.at})` : where;
    console.log(`${loc}  ${hit.type}`);
    if(this.show) console.log(`    [${this.sc.terms[hit.term].text}] ${hit.ctx}`);
  }
  finish(){
    const list = m => [...m].map(([k, v]) => `${v} ${k}${v === 1 ? '' : 's'}`).join(', ');
    if(!this.n) { console.log(`PASS: no matches (scanned ${list(this.seen)})`); return 0; }
    const types = [...this.types].map(([k, v]) => `${v} in ${k}`).join(', ');
    console.log(`FAIL: ${this.n} match${this.n === 1 ? '' : 'es'} (${types}); scanned ${list(this.seen)}`);
    return 1;
  }
}

/* ----------------------------------------------------------------- git --- */
function git(cwd, args, input){
  const r = cp.spawnSync('git', args, { cwd, input, maxBuffer: 1 << 30 });
  if(r.error) throw new SetupError('git could not be run: ' + r.error.message);
  if(r.status !== 0) {
    const e = new SetupError(`git ${args[0]} failed: ` + r.stderr.toString('utf8').trim().split('\n')[0]);
    e.git = true;
    throw e;
  }
  return r.stdout;
}

/* streams objects through one `git cat-file --batch` */
function catFile(cwd, ids, onObject){
  return new Promise((resolve, reject) => {
    if(!ids.length) return resolve();
    const p = cp.spawn('git', ['cat-file', '--batch'], { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    let chunks = [], have = 0, head = null, err = '';
    const take = n => {
      const all = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, have);
      chunks = all.length > n ? [all.subarray(n)] : []; have = all.length - n;
      return all.subarray(0, n);
    };
    p.stdout.on('data', c => {
      chunks.push(c); have += c.length;
      for(;;) {
        if(!head) {
          let nl = -1, off = 0;
          for(const ch of chunks) { const i = ch.indexOf(10); if(i >= 0) { nl = off + i; break; } off += ch.length; }
          if(nl < 0) return;
          const line = take(nl + 1).toString('latin1').trim().split(' ');
          if(line[1] === 'missing') continue;
          head = { id: line[0], type: line[1], size: +line[2] };
        }
        if(have < head.size + 1) return;
        const body = Buffer.from(take(head.size + 1).subarray(0, head.size));
        const h = head; head = null;
        try { onObject(h.id, h.type, body); } catch(e) { p.kill(); return reject(e); }
      }
    });
    p.stderr.on('data', c => { err += c; });
    p.on('error', e => reject(new SetupError('git could not be run: ' + e.message)));
    p.on('close', code => code === 0 ? resolve() : reject(new SetupError('git cat-file failed: ' + err.trim().split('\n')[0])));
    p.stdin.on('error', () => {});
    p.stdin.end(ids.join('\n') + '\n');
  });
}

const FMT = '%H%x1f%an <%ae>%x1f%cn <%ce>%x1f%(trailers:only,unfold)%x1f%B%x1e';
function checkCommits(sc, rep, cwd, args){
  const out = git(cwd, ['log', '--no-color', '--no-show-signature', `--format=${FMT}`, ...args]).toString('utf8');
  for(const rec of out.split('\x1e')) {
    const r = rec.replace(/^\n/, '');
    if(!r) continue;
    const [id, author, committer, trailers, message] = r.split('\x1f');
    const where = `commit ${id.slice(0, 10)}`;
    rep.scanned('commit');
    const tset = new Set(trailers.split('\n').map(x => x.trim()).filter(Boolean));
    for(const h of textHits(sc, message, 'commit message')) {
      if(tset.has(h.ctx.trim())) h.type = 'commit trailer';
      rep.add(`${where}, line ${h.line}`, Object.assign(h, { line: 0 }));
    }
    for(const h of textHits(sc, author, 'commit author')) rep.add(where, Object.assign(h, { line: 0 }));
    for(const h of textHits(sc, committer, 'commit committer')) rep.add(where, Object.assign(h, { line: 0 }));
  }
}

function checkName(sc, rep, name, type, label){
  rep.scanned(type);
  for(const h of textHits(sc, name, type)) rep.add(`${label} ${sc.mask(name)}`, Object.assign(h, { line: 0 }));
}

/* the default: tracked files, paths, branch name, and a commit range */
async function checkRepo(sc, rep, o){
  const cwd = process.cwd();
  if(git(cwd, ['rev-parse', '--is-bare-repository']).toString().trim() === 'true' && !o.rev)
    throw new SetupError('This is a bare repository: use --all-history, or --rev with a commit.');
  const top = o.rev ? cwd : git(cwd, ['rev-parse', '--show-toplevel']).toString('utf8').trim();
  const entries = new Map();
  if(o.rev) {
    for(const e of git(cwd, ['ls-tree', '-r', '-z', '--full-tree', o.rev]).toString('utf8').split('\0')) {
      const m = /^(\d+) (\w+) ([0-9a-f]+)\t([\s\S]+)$/.exec(e);
      if(m) entries.set(m[4], { mode: m[1], id: m[3] });
    }
  } else {
    for(const e of git(top, ['ls-files', '-s', '-z']).toString('utf8').split('\0')) {
      const m = /^(\d+) ([0-9a-f]+) (\d)\t([\s\S]+)$/.exec(e);
      if(m && !entries.has(m[4])) entries.set(m[4], { mode: m[1], id: m[2] });
    }
  }
  const scan = (p, buf) => {
    rep.scanned('file');
    if(sc.approvedFile(p, buf)) return;
    for(const h of contentHits(sc, buf)) rep.add(sc.mask(p), h);
  };
  const fromGit = [], byId = new Map();
  for(const [p, e] of entries) {
    rep.scanned('path');
    for(const h of textHits(sc, p, 'path')) rep.add(sc.mask(p), Object.assign(h, { line: 0 }));
    if(e.mode === '160000') continue;
    if(!o.rev) {
      const full = path.join(top, p);
      let st = null;
      try { st = fs.lstatSync(full); } catch(err) { /* deleted here: read the staged copy */ }
      if(st && st.isSymbolicLink()) { scan(p, Buffer.from(fs.readlinkSync(full))); continue; }
      if(st && st.isFile()) { scan(p, fs.readFileSync(full)); continue; }
    }
    fromGit.push(e.id);
    if(!byId.has(e.id)) byId.set(e.id, []);
    byId.get(e.id).push(p);
  }
  await catFile(top, [...new Set(fromGit)], (id, type, buf) => { for(const p of byId.get(id) || []) scan(p, buf); });

  let names = o.branches;
  if(!names.length) {
    const r = cp.spawnSync('git', ['symbolic-ref', '-q', '--short', 'HEAD'], { cwd });
    names = r.status === 0 ? [r.stdout.toString('utf8').trim()] : [];
  }
  for(const n of names) checkName(sc, rep, n, 'branch name', 'branch');

  const range = o.range || `origin/main..${o.rev || 'HEAD'}`;
  try { git(cwd, ['rev-list', '--quiet', range]); }
  catch(e) { throw new SetupError(`The commit range ${sc.mask(range)} is not valid here; pass one with --range.`); }
  checkCommits(sc, rep, cwd, [range]);
}

/* everything reachable from any ref */
async function checkHistory(sc, rep){
  const cwd = process.cwd();
  git(cwd, ['rev-parse', '--git-dir']);
  for(const ref of git(cwd, ['for-each-ref', '--format=%(refname)']).toString('utf8').split('\n').filter(Boolean))
    checkName(sc, rep, ref, 'ref name', 'ref');

  const tags = git(cwd, ['for-each-ref', '--format=%(objecttype)%1f%(refname)%1f%(taggername) %(taggeremail)%1f%(contents)%1e', 'refs/tags']).toString('utf8');
  for(const rec of tags.split('\x1e')) {
    const [type, ref, tagger, contents] = rec.replace(/^\n/, '').split('\x1f');
    if(type !== 'tag') continue;
    rep.scanned('tag message');
    const where = `tag ${sc.mask(ref)}`;
    for(const h of textHits(sc, contents, 'tag message')) rep.add(`${where}, line ${h.line}`, Object.assign(h, { line: 0 }));
    for(const h of textHits(sc, tagger, 'tag author')) rep.add(where, Object.assign(h, { line: 0 }));
  }

  checkCommits(sc, rep, cwd, ['--all']);

  const objects = git(cwd, ['rev-list', '--objects', '--all']).toString('utf8').split('\n').filter(Boolean);
  const named = new Map();
  for(const line of objects) {
    const sp = line.indexOf(' ');
    if(sp > 0) named.set(line.slice(0, sp), line.slice(sp + 1));
  }
  const paths = new Set(named.values());
  for(const p of git(cwd, ['log', '--all', '--diff-merges=first-parent', '--no-renames', '--name-only', '--format=', '-z']).toString('utf8').split(/[\0\n]/)) if(p) paths.add(p);
  for(const p of paths) {
    if(!p) continue;
    rep.scanned('path');
    for(const h of textHits(sc, p, 'path')) rep.add(`path ${sc.mask(p)}`, Object.assign(h, { line: 0 }));
  }

  const ids = [...named.keys()];
  const types = git(cwd, ['cat-file', '--batch-check=%(objectname) %(objecttype)'], ids.join('\n') + '\n').toString('latin1').split('\n');
  const blobs = types.map(l => l.split(' ')).filter(x => x[1] === 'blob').map(x => x[0]);
  await catFile(cwd, blobs, (id, type, buf) => {
    rep.scanned('file version');
    const p = named.get(id) || '';
    if(sc.approvedFile(p, buf)) return;
    for(const h of contentHits(sc, buf)) rep.add(`blob ${id.slice(0, 10)} ${sc.mask(p)}`, h);
  });
}

function checkFiles(sc, rep, list){
  const walk = p => {
    const st = fs.statSync(p);
    if(st.isDirectory()) { for(const n of fs.readdirSync(p).sort()) walk(path.join(p, n)); return; }
    rep.scanned('file');
    const buf = fs.readFileSync(p);
    if(sc.approvedFile(p, buf)) return;
    for(const h of contentHits(sc, buf)) rep.add(sc.mask(p), h);
  };
  for(const p of list) {
    if(!fs.existsSync(p)) throw new SetupError(`No such file: ${sc.mask(p)}`);
    walk(p);
  }
}

function checkText(sc, rep, src){
  const text = src === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(src, 'utf8');
  rep.scanned('text');
  for(const h of textHits(sc, text, 'text')) rep.add('text', h);
}

/* --------------------------------------------------------------- tests --- */
function selfTest(){
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'release-check-'));
  let checks = 0;
  const failures = [];
  const ok = (cond, msg) => { checks++; if(!cond) failures.push(msg); };
  try {
    /* made-up words only */
    const LIST = '# made-up words for the tests\nzorbax\nword vexo\nword trelk mox\n';
    const TERMS = /zorbax|vexo|trelk/i;
    const terms = path.join(tmp, 'terms.txt'), approved = path.join(tmp, 'approved.txt');
    fs.writeFileSync(terms, LIST);
    fs.writeFileSync(approved, '# none\n');
    const base = {};
    for(const [k, v] of Object.entries(process.env)) if(!/^(GIT_|RELEASE_)/.test(k)) base[k] = v;
    Object.assign(base, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull,
      GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' });
    const envWith = extra => Object.assign({}, base, { RELEASE_TERMS_FILE: terms, RELEASE_APPROVED_FILE: approved }, extra);
    const run = (args, opt = {}) => {
      const r = cp.spawnSync(process.execPath, [__filename, ...args], { cwd: opt.cwd || tmp, input: opt.input, env: opt.env || envWith(), encoding: 'utf8' });
      return { code: r.status, out: (r.stdout || '') + (r.stderr || '') };
    };
    const g = (cwd, ...args) => {
      const r = cp.spawnSync('git', ['-c', 'core.hooksPath=' + path.join(tmp, 'no-hooks'), '-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main', ...args], { cwd, env: base, encoding: 'utf8' });
      if(r.status !== 0) throw new Error(`git ${args[0]}: ${r.stderr}`);
      return r.stdout;
    };

    /* matching, in this process */
    const sc = new Scanner(parseTerms(LIST), parseApproved(''));
    const n = s => sc.find(s).length;
    ok(n('ab ZoRbAx cd') === 1, 'any case: mixed case');
    ok(n('prezorbaxed') === 1, 'any case: inside a longer word');
    ok(n('Vexo.') === 1, 'whole word: with punctuation');
    ok(n('pre-vexo and vexo_tool') === 2, 'whole word: hyphen and underscore are boundaries');
    ok(n('vexology, prevexo, vexo2') === 0, 'whole word: not inside a longer word');
    ok(n('a TRELK\n   mox b') === 1, 'whole word: two words across whitespace');
    ok(n('trelkmox') === 0, 'whole word: two words run together');
    ok(sc.mask('docs/zorbax-notes.md') === 'docs/***-notes.md', 'mask');
    ok(parseTerms('# only a comment\n\n').length === 0, 'an empty list has no terms');

    /* approved phrases */
    const sa = new Scanner(parseTerms(LIST), parseApproved('phrase\tThe Zorbax Atlas\tTest resource\n'));
    ok(sa.find('Read The Zorbax Atlas.').length === 0, 'approved phrase: allowed');
    ok(sa.find('The  Zorbax\nAtlas').length === 0, 'approved phrase: whitespace may differ');
    ok(sa.find('the zorbax atlas').length === 1, 'approved phrase: exact capitalization only');
    ok(sa.find('The Zorbax Atlas and zorbax').length === 1, 'approved phrase: other matches still count');

    /* a missing or empty list fails */
    const noList = Object.assign({}, base);
    let r = run(['--text', '-'], { input: 'clean', env: noList });
    ok(r.code === 2 && /RELEASE_TERMS_FILE/.test(r.out), 'fails when the list is unset');
    r = run(['--text', '-'], { input: 'clean', env: envWith({ RELEASE_TERMS_FILE: path.join(tmp, 'nowhere.txt') }) });
    ok(r.code === 2 && /RELEASE_TERMS_FILE/.test(r.out), 'fails when the list is missing');
    const empty = path.join(tmp, 'empty.txt'); fs.writeFileSync(empty, '# nothing\n\n');
    r = run(['--text', '-'], { input: 'clean', env: envWith({ RELEASE_TERMS_FILE: empty }) });
    ok(r.code === 2 && /RELEASE_TERMS_FILE/.test(r.out), 'fails when the list is empty');

    /* text */
    r = run(['--text', '-'], { input: 'one\nTwo ZORBAX three\n' });
    ok(r.code === 1 && /^text:2  text$/m.test(r.out) && /FAIL: 1 match/.test(r.out), 'text: location and count');
    ok(!TERMS.test(r.out), 'text: output never shows the term');
    r = run(['--text', '-', '--show'], { input: 'one\nTwo ZORBAX three\n' });
    ok(/ZORBAX/.test(r.out), 'text: --show prints the match');
    r = run(['--text', '-'], { input: 'nothing here\n' });
    ok(r.code === 0 && /PASS/.test(r.out), 'text: clean text passes');

    /* binaries */
    const files = path.join(tmp, 'files'); fs.mkdirSync(files);
    const stream = zlib.deflateSync(Buffer.from('BT /F1 12 Tf (Notes on zorbax) Tj ET'));
    const pdf = Buffer.concat([Buffer.from(`%PDF-1.4\n%\xe2\xe3\xcf\xd3\n1 0 obj\n<< /Length ${stream.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'),
      stream, Buffer.from('\nendstream\nendobj\ntrailer\n<< >>\n%%EOF\n', 'latin1')]);
    ok(!TERMS.test(pdf.toString('latin1')), 'pdf: the word is only in the compressed stream');
    fs.writeFileSync(path.join(files, 'doc.pdf'), pdf);
    r = run(['--files', path.join(files, 'doc.pdf')]);
    ok(r.code === 1 && /doc\.pdf \(byte \d+\)  pdf stream/.test(r.out), 'pdf: found in a Flate stream');

    const jpegIn = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xfe, 0x00, 0x0e]), Buffer.from('by trelk mox', 'latin1'), Buffer.from([0xff, 0xda, 0x00, 0x02, 0x11, 0x22, 0xff, 0xd9])]);
    fs.writeFileSync(path.join(files, 'img.pdf'), Buffer.concat([Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Length ${jpegIn.length} /Filter /DCTDecode >>\nstream\n`, 'latin1'),
      jpegIn, Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1')]));
    r = run(['--files', path.join(files, 'img.pdf')]);
    ok(r.code === 1 && /img\.pdf \(byte \d+\)  jpeg metadata/.test(r.out) && /FAIL: 1 match/.test(r.out), 'pdf: found once in an embedded JPEG\'s metadata');

    const crcTable = Array.from({ length: 256 }, (_, k) => { let c = k; for(let j = 0; j < 8; j++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
    const crc32 = b => { let c = ~0; for(const x of b) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8); return ~c >>> 0; };
    const chunk = (type, data) => {
      const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
      const len = Buffer.alloc(4), crc = Buffer.alloc(4);
      len.writeUInt32BE(data.length); crc.writeUInt32BE(crc32(td));
      return Buffer.concat([len, td, crc]);
    };
    const ihdr = Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, 0, 0, 0, 0]);
    const png = text => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), text,
      chunk('IDAT', zlib.deflateSync(Buffer.from([0, 0]))), chunk('IEND', Buffer.alloc(0))]);
    const zpng = png(chunk('zTXt', Buffer.concat([Buffer.from('Comment\0\0', 'latin1'), zlib.deflateSync(Buffer.from('made with Vexo tools'))])));
    ok(!TERMS.test(zpng.toString('latin1')), 'png: the word is only in the compressed chunk');
    fs.writeFileSync(path.join(files, 'z.png'), zpng);
    fs.writeFileSync(path.join(files, 't.png'), png(chunk('tEXt', Buffer.from('Software\0Zorbax 2', 'latin1'))));
    r = run(['--files', path.join(files, 'z.png')]);
    ok(r.code === 1 && /z\.png \(byte \d+\)  png text/.test(r.out), 'png: found in a compressed text chunk');
    r = run(['--files', path.join(files, 't.png')]);
    ok(r.code === 1 && /t\.png \(byte \d+\)  png text/.test(r.out) && /FAIL: 1 match/.test(r.out), 'png: found once in a plain text chunk');

    const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xfe, 0x00, 0x12]), Buffer.from('made with zorbax', 'latin1'),
      Buffer.from([0xff, 0xda, 0x00, 0x02, 0x11, 0x22, 0xff, 0xd9])]);
    fs.writeFileSync(path.join(files, 'a.jpg'), jpg);
    r = run(['--files', path.join(files, 'a.jpg')]);
    ok(r.code === 1 && /a\.jpg \(byte \d+\)  jpeg metadata/.test(r.out) && /FAIL: 1 match/.test(r.out), 'jpeg: found once in a metadata segment');

    const bin = Buffer.concat([Buffer.alloc(16), Buffer.from('  the zorbax  ', 'latin1'), Buffer.alloc(8), Buffer.from('v\0e\0x\0o\0 \0n\0o\0t\0e\0', 'latin1'), Buffer.alloc(8)]);
    fs.writeFileSync(path.join(files, 'a.bin'), bin);
    r = run(['--files', path.join(files, 'a.bin')]);
    ok(r.code === 1 && /FAIL: 2 matches \(2 in binary text\)/.test(r.out), 'binary: found as bytes and as UTF-16');
    fs.writeFileSync(path.join(files, 'b.bin'), Buffer.concat([Buffer.alloc(8), Buffer.from('vexo', 'latin1'), Buffer.alloc(8)]));
    r = run(['--files', path.join(files, 'b.bin')]);
    ok(r.code === 0, 'binary: a short run between control bytes is not read as text');
    ok(!TERMS.test(run(['--files', files]).out), 'files: output never shows the term');

    /* a git repository: files, paths, branch name, commits */
    const repo = path.join(tmp, 'repo'); fs.mkdirSync(repo);
    g(repo, 'init', '-q');
    fs.writeFileSync(path.join(repo, 'clean.txt'), 'hello\n');
    fs.writeFileSync(path.join(repo, 'atlas.txt'), 'The atlas cites zorbax.\n');
    const hash = crypto.createHash('sha256').update(fs.readFileSync(path.join(repo, 'atlas.txt'))).digest('hex');
    fs.writeFileSync(approved, `file\tatlas.txt\t${hash}\tTest resource\n`);
    g(repo, 'add', '.'); g(repo, 'commit', '-q', '-m', 'Start');
    g(repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    r = run([], { cwd: repo });
    ok(r.code === 0 && /PASS/.test(r.out), 'repo: clean, with an approved file');
    fs.writeFileSync(path.join(repo, 'atlas.txt'), 'The atlas cites zorbax twice: zorbax.\n');
    r = run([], { cwd: repo });
    ok(r.code === 1 && /^atlas\.txt:1  file content$/m.test(r.out), 'repo: an approved file that changes is scanned again');
    g(repo, 'checkout', '-q', '--', 'atlas.txt');

    g(repo, 'checkout', '-q', '-b', 'topic-zorbax');
    fs.writeFileSync(path.join(repo, 'notes-vexo.txt'), 'fine\n');
    fs.writeFileSync(path.join(repo, 'old.txt'), 'a trelk mox line\n');
    g(repo, 'add', '.'); g(repo, 'commit', '-q', '-m', 'Notes\n\nA line about vexo.\n\nReviewed-by: Vexo Person <v@example.com>');
    g(repo, 'rm', '-q', 'old.txt'); g(repo, 'commit', '-q', '-m', 'Remove old notes');
    r = run([], { cwd: repo });
    ok(r.code === 1, 'repo: fails');
    ok(/^notes-\*\*\*\.txt  path$/m.test(r.out), 'repo: a filename');
    ok(/^branch topic-\*\*\*  branch name$/m.test(r.out), 'repo: the branch name');
    ok(/^commit [0-9a-f]{10}, line 3  commit message$/m.test(r.out), 'repo: a commit message');
    ok(/^commit [0-9a-f]{10}, line 5  commit trailer$/m.test(r.out), 'repo: a commit trailer');
    ok(!/old\.txt/.test(r.out), 'repo: a deleted file is not in the working tree check');
    ok(!TERMS.test(r.out), 'repo: output never shows the term');
    r = run(['--rev', 'HEAD~1', '--branch', 'clean-name', '--range', 'origin/main..HEAD~1'], { cwd: repo });
    ok(/^old\.txt:1  file content$/m.test(r.out) && !/  branch name$/m.test(r.out), 'repo: --rev and --branch');

    /* a bare mirror clone: all history */
    const mirror = path.join(tmp, 'mirror.git');
    g(tmp, 'clone', '-q', '--mirror', repo, mirror);
    r = run(['--all-history'], { cwd: mirror });
    ok(r.code === 1, 'history: fails');
    ok(/^ref refs\/heads\/topic-\*\*\*  ref name$/m.test(r.out), 'history: a ref name');
    ok(/^path notes-\*\*\*\.txt  path$/m.test(r.out), 'history: a path');
    ok(/^blob [0-9a-f]{10} old\.txt:1  file content$/m.test(r.out), 'history: a deleted file');
    ok(/commit message$/m.test(r.out) && /commit trailer$/m.test(r.out), 'history: commit messages and trailers');
    ok(!/atlas\.txt/.test(r.out), 'history: the approved file');
    ok(!TERMS.test(r.out), 'history: output never shows the term');
    r = run([], { cwd: mirror });
    ok(r.code === 2, 'history: the default check asks for --all-history in a bare repository');
  } catch(e) {
    failures.push('unexpected error: ' + (e && e.stack || e));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  if(failures.length) {
    console.error(`FAIL: ${failures.length} of ${checks} self-test checks failed`);
    failures.forEach(f => console.error('  - ' + f));
    return 1;
  }
  console.log(`PASS: ${checks} self-test checks`);
  return 0;
}

/* ---------------------------------------------------------------- main --- */
function parseArgs(argv){
  const o = { branches: [], texts: [], files: [] };
  for(let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => { if(i + 1 >= argv.length) throw new SetupError(`${a} needs a value.`); return argv[++i]; };
    if(a === '--range') o.range = val();
    else if(a === '--rev') o.rev = val();
    else if(a === '--branch') o.branches.push(val());
    else if(a === '--all-history') o.all = true;
    else if(a === '--text') o.texts.push(val());
    else if(a === '--files') { o.files.push(...argv.slice(i + 1)); i = argv.length; }
    else if(a === '--show') o.show = true;
    else if(a === '--self-test') o.selfTest = true;
    else if(a === '-h' || a === '--help') o.help = true;
    else throw new SetupError(`Unknown option ${JSON.stringify(a)}; see --help.`);
  }
  return o;
}

async function main(){
  const o = parseArgs(process.argv.slice(2));
  if(o.help) {
    const src = fs.readFileSync(__filename, 'utf8');
    console.log(src.slice(src.indexOf('Release content check.'), src.indexOf('No dependencies.')).replace(/\r/g, '').trimEnd());
    return 0;
  }
  if(o.selfTest) return selfTest();
  const sc = new Scanner(loadTerms(), loadApproved());
  const rep = new Report(sc, o.show);
  if(o.texts.length || o.files.length) {
    o.texts.forEach(t => checkText(sc, rep, t));
    if(o.files.length) checkFiles(sc, rep, o.files);
  } else if(o.all) await checkHistory(sc, rep);
  else await checkRepo(sc, rep, o);
  return rep.finish();
}

main().then(code => { process.exitCode = code; }, e => {
  console.error('ERROR: ' + (e instanceof SetupError ? e.message : (e && e.stack) || e));
  process.exitCode = 2;
});
