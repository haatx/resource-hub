#!/usr/bin/env node
/* ---------------------------------------------------------------------------
   Checks the explorer against the canonical data file.

     node scripts/check-explorer.js

   For each of the nine views it renders every card with the page's own code
   (the script in explore.html, run in Node without a browser) and asserts:
     - every displayed figure equals the data file's display string, or, for
       attendance in a sentence, its value spelled out in full, and each
       status text ("Not labeled in the report" and so on) matches the record;
     - figures belong to the selected view (cohort counts excepted), and no
       overall figure stands in for a missing subgroup figure;
     - every record the card is meant to show is shown, and metrics the report
       doesn't cover for the view say "Not reported for this category";
     - each card has at most four headline figures and exactly one picture;
     - the group-size line and the small-group note use the approved wording;
     - every view and section has a summary, every figure in it comes from the
       data file, and every claim its wording makes holds against the data;
     - no digits appear outside figures and data-derived text, so nothing is
       typed in by hand;
     - budget-band labels such as $250k-$999k sit in a nowrap span;
     - the frame (the first layer) shows the four approved figures in order,
       Houston in its phrase and the national figure beneath, attendance
       spelled out, one sentence per figure for screen readers, the approved
       group line and small-group note, no section colors, and a source line
       that cites the page of every figure it shows;
     - the second layer is closed by default behind "See all the figures",
       with the CSV and report links outside it;
     - each frame figure has a named Copy button wired to copySentences(),
       with a live region and a select-the-text fallback, and no function
       in the page script is declared twice;
     - each of the 36 copy sentences carries its view's Houston and national
       figures as published, its group size, and no other digits.
   It also checks that the data file is complete, that the CSV and the
   inventory are up to date, and that new files use CRLF line endings.
   No dependencies.
--------------------------------------------------------------------------- */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const build = require('./build-smu-profile.js');

const ROOT = path.resolve(__dirname, '..');
const failures = [];
let checks = 0;
function ok(cond, msg){ checks++; if(!cond) failures.push(msg); }

/* ---------------------------------------------------------------- load --- */
const D = build.loadData();
const html = fs.readFileSync(path.join(ROOT, 'explore.html'), 'utf8');
const m = html.match(/<script id="explorer-app">([\s\S]*?)<\/script>/);
if(!m) { console.error('explore.html: no <script id="explorer-app"> block'); process.exit(1); }
const SUMMARIES = (() => {
  const box = { window: {} };
  vm.runInNewContext(fs.readFileSync(path.join(ROOT, 'data/smu-houston-summaries.js'), 'utf8'), box);
  return box.window.SMU_HOUSTON_SUMMARIES;
})();
const sandbox = { window: { SMU_HOUSTON_PROFILE: D, SMU_HOUSTON_SUMMARIES: SUMMARIES } };
vm.runInNewContext(m[1], sandbox, { filename: 'explore.html#explorer-app' });
const E = sandbox.window.SMU_EXPLORER;
if(!E) { console.error('explore.html did not define window.SMU_EXPLORER'); process.exit(1); }

const VIEW = Object.fromEntries(D.views.map(v=>[v.id, v]));
const MET = Object.fromEntries(D.metrics.map(x=>[x.id, x]));
const key = (mm, v, g, c) => [mm, v, g, c || ''].join('|');
const REC = {};
D.values.forEach(r=>{ REC[key(r.metric, r.view, r.geo, r.component)] = r; });
/* approved threshold: a note on every view where the Houston group has fewer than 20 organizations */
const SMALL_GROUP = 20;
const COHORT = new Set(['orgs_total', 'orgs_by_discipline_count', 'orgs_by_discipline_share', 'orgs_by_budget_count', 'orgs_by_budget_share']);
const covered = (mm, view) => MET[mm].coverage.includes(VIEW[view].mode);

/* ------------------------------------------------- tiny HTML reader --- */
/* Enough for the markup this page generates: walks tags, collects value
   spans (class "v" with data-m) and the free text outside value spans and
   data-derived (class "dx") spans. */
const VOID = new Set(['br', 'img', 'input', 'meta', 'link', 'hr', 'wbr']);
const decode = s => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
function read(src){
  const values = [], free = [];
  const stack = [];
  const re = /<(\/?)([a-zA-Z0-9]+)([^>]*)>|([^<]+)/g;
  let t, cur = null;
  while((t = re.exec(src))){
    if(t[4] !== undefined){
      const text = decode(t[4]);
      if(cur) cur.text += text;
      else if(!stack.some(s=>s.skip)) free.push(text);
      continue;
    }
    const [, close, tag, attrs] = t;
    const name = tag.toLowerCase();
    if(close){
      const top = stack.pop();
      if(top && top.value){ values.push(top.value); cur = null; }
      continue;
    }
    if(VOID.has(name) || /\/\s*$/.test(attrs)) continue;
    const cls = (attrs.match(/class="([^"]*)"/) || [, ''])[1].split(/\s+/);
    const a = {};
    attrs.replace(/data-([a-z]+)="([^"]*)"/g, (_, k, v)=>{ a[k] = v; });
    /* picture captions are fixed wording, checked against the summaries file */
    const entry = { tag: name, skip: cls.includes('dx') || cls.includes('pic-note') };
    if(cls.includes('v') && a.m !== undefined){
      if(cur) failures.push(`nested value span inside ${cur.m}`);
      cur = entry.value = { m: a.m, g: a.g, c: a.c, v: a.v, s: a.s, xv: cls.includes('xv'), long: cls.includes('long'), text: '' };
      entry.skip = true;
    }
    stack.push(entry);
  }
  return { values, free: free.join(' ') };
}
const esc2 = s => String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
const at0 = (src, x) => src.indexOf(x);
const textOf = s => decode(s.replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();

function checkValues(where, values, view){
  for(const v of values){
    if(v.s === 'not-reported'){
      ok(!covered(v.m, view), `${where}: ${v.m} marked not reported but the report covers ${VIEW[view].mode}`);
      ok(v.text === E.STATUS_TEXT['not-reported'], `${where}: not-reported text "${v.text}"`);
      continue;
    }
    const r = REC[key(v.m, v.v, v.g, v.c)];
    ok(!!r, `${where}: no record for ${key(v.m, v.v, v.g, v.c)}`);
    if(!r) continue;
    ok(r.status === v.s, `${where}: ${key(v.m, v.v, v.g, v.c)} status ${v.s}, data says ${r.status}`);
    /* sentences spell attendance out: the published value, times 1,000 */
    ok(!v.long || (MET[v.m].unit === 'attendance_thousands' && r.status === 'reported'), `${where}: ${v.m} is spelled out, but it isn't reported attendance`);
    const want = r.status !== 'reported' ? E.STATUS_TEXT[r.status] : v.long ? (r.value * 1000).toLocaleString('en-US') : r.display;
    ok(v.text === want, `${where}: ${key(v.m, v.v, v.g, v.c)} shows "${v.text}", data says "${want}"`);
    /* a figure from another view must say so with class xv */
    ok(COHORT.has(v.m) ? v.v === 'overall' : (v.v === view || v.xv), `${where}: ${v.m} from view ${v.v} shown in view ${view}`);
  }
}
function checkFree(where, free){
  ok(!/\d/.test(free), `${where}: digits outside figures and data text: "${(free.match(/.{0,30}\d.{0,30}/) || [''])[0].trim()}"`);
}
const BAND = /\$\d[\d.]*[kKM]-\$\d[\d.]*[kKM]/g;
function checkBands(where, src){
  let b;
  BAND.lastIndex = 0;
  while((b = BAND.exec(src))){
    ok(src.slice(0, b.index).endsWith('<span class="nw">'), `${where}: band label "${b[0]}" is not in a nowrap span`);
  }
}

/* ---------------------------------------------------- data integrity --- */
for(const mt of D.metrics){
  for(const v of D.views){
    if(!covered(mt.id, v.id)) continue;
    if(mt.coverage.length === 1 && v.id !== 'overall') continue;   /* cohort metrics live on overall */
    for(const g of ['houston', 'national']){
      for(const c of (mt.components || [null])){
        ok(!!REC[key(mt.id, v.id, g, c)], `data: missing ${key(mt.id, v.id, g, c)}`);
      }
    }
  }
}
for(const r of D.values){
  ok(r.status === 'reported' ? (r.value !== null && typeof r.display === 'string') : (r.value === null && r.display === null),
    `data: ${key(r.metric, r.view, r.geo, r.component)} value/display don't fit status ${r.status}`);
  ok(covered(r.metric, r.view), `data: ${key(r.metric, r.view, r.geo, r.component)} outside the metric's coverage`);
}

/* ------------------------------------------------------- every view --- */
const exact = {
  group: (h, n) => `Based on a group of ${h} Houston and ${n} national benchmark organizations.`,
  small: h => `A small group: these figures come from a group of ${h} Houston organizations, and one organization can move them substantially.`
};
const nRec = (view, geo) => VIEW[view].mode === 'overall' ? REC[key('orgs_total', 'overall', geo)]
  : REC[key(VIEW[view].mode === 'discipline' ? 'orgs_by_discipline_count' : 'orgs_by_budget_count', 'overall', geo, view)];

for(const v of D.views){
  const view = v.id;
  const all = E.renderCards(view);
  const cards = all.split(/(?=<section class="card")/).filter(Boolean);
  ok(cards.length === E.CARDS.length, `${view}: ${cards.length} cards rendered, expected ${E.CARDS.length}`);
  checkBands(`${view}`, all);

  cards.forEach((card, i)=>{
    const cfg = E.CARDS[i];
    const where = `${view} / ${cfg.section}`;
    const { values, free } = read(card);
    checkValues(where, values, view);
    checkFree(where, free);
    /* the "why" line follows the lead as plain text, with no label */
    ok(!/why it matters/i.test(textOf(card)) && !/<p class="snap-why"><strong>/.test(card), `${where}: the "Why it matters" label is back`);
    const figs = (card.match(/class="fig-item"/g) || []).length;
    const charts = (card.match(/<figure class="chart/g) || []).length;
    ok(figs <= 4, `${where}: ${figs} headline figures`);
    ok(charts === 1, `${where}: ${charts} pictures`);
    /* a one-line source inside the snapshot: author, year, period, the pages
       of every figure on the card, and HAA's credit. Who the groups are and
       how big they are is said once, in the frame above. */
    const frame = card.slice(0, card.includes('<details') ? card.indexOf('<details') : undefined);
    const cardPages = [...new Set(read(frame).values.filter(x=>x.s !== 'not-reported').map(x=>REC[key(x.m, x.v, x.g, x.c)].page))].sort((a, b)=>a - b);
    const srcLine = textOf((frame.match(/<span class="src">([\s\S]*?)<\/span><\/p>/) || [, ''])[1]);
    const wantLine = `Source: ${D.source.author} (${D.source.publicationYear}), ${D.source.period} data, ${cardPages.length > 1 ? 'pp. ' : 'p. '}${cardPages.join(', ')}. ${SUMMARIES.credit}`;
    ok(srcLine === wantLine, `${where}: source reads "${srcLine}", expected "${wantLine}"`);
    ok(!textOf(frame).includes('not a census') && !textOf(frame).includes(D.source.national.benchmark), `${where}: cohort or benchmark description repeated on the card`);
    ok((frame.match(/<figcaption class="pic-note">([^<]*)<\/figcaption>/g) || []).every(c=>Object.values(SUMMARIES.captions).includes(decode(c.replace(/<[^>]+>/g, '')))), `${where}: picture caption is not an approved caption`);

    const h = nRec(view, 'houston').display, n = nRec(view, 'national').display;
    const gl = card.match(/<span class="groupline">([\s\S]*?\.)<\/span>/);
    const sn = card.match(/<p class="smallnote">([\s\S]*?)<\/p>/);
    ok(!gl, `${where}: group line repeated on the card`);
    if(cfg.section === 'sector-profile'){
      ok(!sn, `${where}: unexpected small-group note`);
    } else {
      if(nRec(view, 'houston').value < SMALL_GROUP) ok(sn && textOf(sn[1]) === exact.small(h), `${where}: small-group note reads "${sn && textOf(sn[1])}"`);
      else ok(!sn, `${where}: small-group note on a group of ${h}`);
    }

    /* each figure sits in the right slot: Houston in Houston's place, the
       national benchmark in its own, and each label over its own metric */
    const slot = (re, want, what) => { let x; re.lastIndex = 0; while((x = re.exec(card))) ok(want(x), `${where}: ${what} "${x.slice(1).map(t=>textOf(t).slice(0, 60)).join('" / "')}"`); };
    slot(/<span class="fig-h[^"]*"><span class="[^"]*" data-m="[^"]*" data-g="([^"]*)"/g, x=>x[1] === 'houston', 'Houston headline slot holds');
    slot(/<span class="fig-n[^"]*"><span class="[^"]*" data-m="[^"]*" data-g="([^"]*)"/g, x=>x[1] === 'national', 'national headline slot holds');
    slot(/<th scope="row">(?:(?!<\/tr>)[\s\S])*?<\/th><td class="num">((?:(?!<\/td>)[\s\S])*)<\/td><td class="num">((?:(?!<\/td>)[\s\S])*)<\/td>/g,
      x=>[...x[1].matchAll(/data-g="([^"]*)"/g)].every(g=>g[1] === 'houston') && [...x[2].matchAll(/data-g="([^"]*)"/g)].every(g=>g[1] === 'national'), 'table columns hold');
    slot(/<div class="fig-item"><dt>([^<]*)<\/dt><dd>(?:(?!<\/dd>)[\s\S])*?data-m="([^"]*)" data-g="[^"]*" data-c="([^"]*)"/g,
      x=>decode(x[1]).startsWith(COHORT.has(x[2]) ? MET.orgs_total.label : MET[x[2]].label) && (!x[3] || COHORT.has(x[2]) || MET[x[2]].components.length <= 2 || decode(x[1]).endsWith(D.componentLabels[x[3]])), 'headline label / metric');
    /* attendance rows: each row's label names the view its two figures come from */
    slot(/<div class="brow[^"]*"><p class="brow-label">((?:(?!<span class="brow-vals)[\s\S])*)<span class="brow-vals">((?:(?!<\/p>)[\s\S])*)/g, x=>{
      const label = textOf(x[1]).replace(/^Selected: /, '');
      const cs = [...x[2].matchAll(/data-g="([^"]*)" data-c="[^"]*" data-v="([^"]*)"/g)];
      return cs.length === 2 && cs[0][1] === 'houston' && cs[1][1] === 'national' && cs.every(c=>VIEW[c[2]].label === label);
    }, 'picture row label / values');
    /* organization list: each row's label names the group its figures count */
    slot(/<li(?: class="sel")?><span>((?:(?!<\/span><span class="num")[\s\S])*)<\/span><span class="num">((?:(?!<\/li>)[\s\S])*)/g, x=>{
      const label = textOf(x[1]).replace(/^Selected: /, '');
      const cs = [...x[2].matchAll(/data-c="([^"]*)"/g)];
      return cs.length === 4 && cs.every(c=>VIEW[c[1]].label === label);
    }, 'picture list label / values');
    slot(/<tr class="sub"><th scope="row">((?:(?!<\/th>)[\s\S])*)<\/th>((?:(?!<\/tr>)[\s\S])*)/g, x=>{
      const label = textOf(x[1]);
      return [...x[2].matchAll(/data-c="([^"]*)"/g)].every(c=>(VIEW[c[1]] ? VIEW[c[1]].label : D.componentLabels[c[1]]) === label);
    }, 'table row label / values');

    /* the squares match the figures: one filled square per unit, nothing scaled */
    const svgs = [...frame.matchAll(/<svg class="sq"[^>]*>([\s\S]*?)<\/svg>/g)].map(x=>{
      const n = {};
      for(const p of x[1].matchAll(/<path class="([^"]*)" d="([^"]*)"/g)) n[p[1]] = (n[p[1]] || 0) + (p[2].match(/M/g) || []).length;
      return n;
    });
    const filled = r => r.status === 'reported' ? r.value : 0;
    const total = o => Object.values(o).reduce((a, b)=>a + b, 0);
    if(cfg.pic.type === 'pair'){
      ok(svgs.length === 2 && (svgs[0].on || 0) === filled(REC[key(cfg.pic.m, view, 'houston')]) && (svgs[1].bench || 0) === filled(REC[key(cfg.pic.m, view, 'national')]) && svgs.every(o=>total(o) === 100), `${where}: squares don't match the figures`);
    }
    if(cfg.pic.type === 'tri'){
      ok(svgs.length === 3 && MET[cfg.pic.m].components.every((c, i)=>(svgs[i].on || 0) === filled(REC[key(cfg.pic.m, view, 'houston', c)]) && total(svgs[i]) === 100), `${where}: squares don't match the figures`);
    }
    if(cfg.pic.type === 'units'){
      const mode = v.mode === 'discipline' ? 'orgs_by_discipline_count' : 'orgs_by_budget_count';
      const sel = v.mode === 'overall' ? 'under-250k' : view;
      ok(svgs.length === 1 && total(svgs[0]) === REC[key('orgs_total', 'overall', 'houston')].value && svgs[0].on === REC[key(mode, 'overall', 'houston', sel)].value, `${where}: squares don't match the figures`);
    }
    if(cfg.pic.type === 'bands'){
      const peers = D.views.filter(w=>w.mode === (v.mode === 'discipline' ? 'discipline' : 'budget'));
      ok(svgs.length === peers.length && peers.every((w, i)=>svgs[i].on === REC[key(cfg.pic.m, w.id, 'houston')].value), `${where}: squares don't match the figures`);
    }

    /* every record the card is meant to show is shown */
    const shown = new Set(values.map(x=>key(x.m, x.v, x.g, x.c)));
    const notReported = new Set(values.filter(x=>x.s === 'not-reported').map(x=>x.m));
    const want = [];
    (cfg.figs || []).forEach(f=>{ want.push([f.m, f.c]); if(f.sub) want.push([f.m, f.sub]); });
    if(cfg.pic && cfg.pic.m) (MET[cfg.pic.m].components || [null]).forEach(c=>want.push([cfg.pic.m, c]));
    (cfg.table || []).forEach(id=>(MET[id].components || [null]).forEach(c=>want.push([id, c])));
    for(const [mm, c] of want){
      if(!covered(mm, view)) { ok(notReported.has(mm), `${where}: ${mm} should say "Not reported for this category"`); continue; }
      for(const g of ['houston', 'national']){
        ok(shown.has(key(mm, view, g, c)), `${where}: ${key(mm, view, g, c)} not shown`);
      }
    }
    if(cfg.section === 'sector-profile'){
      const comp = v.mode === 'budget' ? 'orgs_by_budget_share' : 'orgs_by_discipline_share';
      for(const c of MET[comp].components) for(const g of ['houston', 'national']){
        ok(shown.has(key(comp, 'overall', g, c)), `${where}: ${comp} ${g} ${c} not shown`);
        ok(shown.has(key(comp.replace('_share', '_count'), 'overall', g, c)), `${where}: count ${g} ${c} not shown`);
      }
      if(v.mode !== 'overall') ok(textOf(card).includes(v.cardDefinition || v.definition), `${where}: group definition missing`);
    }
    if(cfg.section === 'funding'){
      const note = MET.avg_revenue.tableNote;
      ok(card.includes(note) === covered('avg_revenue', view), `${where}: revenue note ${covered('avg_revenue', view) ? 'missing' : 'shown without revenue'}`);
      ok(card.includes(MET.earned_vs_contributed.cardNote), `${where}: earned revenue definition missing`);
    }
  });

  const st = read(E.statusText(view));
  checkValues(`${view} / status`, st.values, view);
  checkFree(`${view} / status`, st.free);
}

/* --------------------------------------------------------- summaries --- */
/* A summary is HAA's wording, so nothing in it can be read off the data file
   the way a figure can. Tokens keep every number honest; claims keep the words
   around the numbers honest, so a new report can't leave a stale sentence. */
const REF = /^(h|n):([a-z_]+)(?:\|([a-z0-9_-]+))?(?:@([a-z0-9-]+))?$/;
const TOKEN = /\{(h|n|lit):([^}]+)\}/g;
function lookup(ref, view){
  const t = ref.match(REF);
  if(!t) return null;
  const [, g, mm, c, at] = t;
  const geo = g === 'h' ? 'houston' : 'national';
  return REC[key(mm, COHORT.has(mm) ? 'overall' : (at || view), geo, c)];
}
function operand(x, view, where){
  if(typeof x === 'number') return x;
  const r = lookup(x, view);
  ok(r && r.status === 'reported', `${where}: claim reads "${x}", which isn't a reported figure`);
  return r ? r.value : NaN;
}
const peersOf = (mode, x) => D.views.filter(w=>w.mode === mode).map(w=>x.replace(/@[a-z0-9-]+$/, '') + '@' + w.id);
function claim(c, view, where){
  const [op, a, b] = c;
  const say = `${where}: claim ${JSON.stringify(c)} is false`;
  if(op === 'gt') return ok(operand(a, view, where) > operand(b, view, where), say);
  if(op === 'lt') return ok(operand(a, view, where) < operand(b, view, where), say);
  if(op === 'eq') return ok(operand(a, view, where) === operand(b, view, where), say);
  if(op === 'near') return ok(Math.abs(operand(a, view, where) - operand(b, view, where)) <= 1, say);
  if(op === 'top'){
    const peers = peersOf(b, a).map(x=>lookup(x, view)).filter(r=>r && r.status === 'reported').map(r=>r.value);
    return ok(operand(a, view, where) === Math.max(...peers), say);
  }
  if(op === 'largest'){
    const [, g, mm, , at] = a.match(REF);
    const v2 = COHORT.has(mm) ? 'overall' : (at || view);
    const parts = MET[mm].components.map(c2=>REC[key(mm, v2, g === 'h' ? 'houston' : 'national', c2)]).filter(r=>r && r.status === 'reported').map(r=>r.value);
    return ok(operand(a, view, where) === Math.max(...parts), say);
  }
  if(op === 'widest'){
    const gap = (h2, n2) => (h2 && n2 && h2.status === 'reported' && n2.status === 'reported') ? Math.abs(h2.value - n2.value) : -1;
    if(b === 'budget-mix'){
      const mm = a.split('|')[0];
      const gaps = MET[mm].components.map(c2=>gap(REC[key(mm, 'overall', 'houston', c2)], REC[key(mm, 'overall', 'national', c2)]));
      return ok(gap(lookup('h:' + a, view), lookup('n:' + a, view)) === Math.max(...gaps), say);
    }
    const gaps = D.views.filter(w=>w.mode === b).map(w=>gap(REC[key(a, w.id, 'houston')], REC[key(a, w.id, 'national')]));
    return ok(gap(REC[key(a, view, 'houston')], REC[key(a, view, 'national')]) === Math.max(...gaps), say);
  }
  if(op === 'closest'){
    const gap = w2 => Math.abs(REC[key(a, w2, 'houston')].value - REC[key(a, w2, 'national')].value);
    return ok(gap(view) === Math.min(...D.views.filter(w=>w.mode === b).map(w=>gap(w.id))), say);
  }
  ok(false, `${where}: unknown claim "${op}"`);
}
const LABELS = D.views.map(w=>w.label + ' ' + (w.definition || '') + ' ' + (D.componentLabels[w.id] || '')).join(' ');
const FRAMING = /\b(better|worse|best|worst|lags?|lagging|behind|falls? short|underperform\w*|outperform\w*|rank\w*|crisis|struggl\w*|thriv\w*)\b/i;
ok(new Set(Object.keys(SUMMARIES.views)).size === D.views.length, 'summaries: wrong number of views');
ok(!('whyLabel' in SUMMARIES), 'summaries: the "Why it matters:" label is back');
for(const w of D.views){
  for(const sec of D.sections){
    const where = `summary ${w.id} / ${sec.id}`;
    const s = SUMMARIES.views[w.id] && SUMMARIES.views[w.id][sec.id];
    ok(!!s, `${where}: missing`);
    if(!s) continue;
    for(const part of ['lead', 'why']){
      const text = s[part];
      ok(!/[\u2013\u2014\u2018\u2019\u201C\u201D&]/.test(text), `${where}: ${part} has a dash, curly quote, or ampersand`);
      ok(!FRAMING.test(text), `${where}: ${part} uses better/worse framing: "${(text.match(FRAMING) || [''])[0]}"`);
      ok(!/\d/.test(text.replace(TOKEN, '')), `${where}: ${part} has a typed digit`);
      for(const t of text.matchAll(TOKEN)){
        if(t[1] === 'lit'){ ok(LABELS.includes(t[2]) || t[2] === '$999K' || t[2] === '$2.99M' || t[2] === '$9.99M', `${where}: label "${t[2]}" isn't in the data file`); continue; }
        const r = lookup(t[1] + ':' + t[2], w.id);
        ok(r && r.status === 'reported', `${where}: token ${t[0]} isn't a reported figure`);
        if(part === 'lead') ok(!t[2].includes('@'), `${where}: another view's figure in the lead`);
      }
    }
    ok(TOKEN.test(s.lead) || /\{/.test(s.lead), `${where}: lead has no figure`);
    TOKEN.lastIndex = 0;
    ok(Array.isArray(s.claims), `${where}: claims missing`);
    (s.claims || []).forEach(c=>claim(c, w.id, where));
    /* approved in the build brief: no commentary on Visual Arts' earned share */
    if(w.id === 'visual') ok(!/earned_vs_contributed/.test(s.lead + s.why), `${where}: comments on the earned share`);
  }
}

/* -------------------------------------------------------- the frame --- */
/* The first layer. For every view: the same four figures in the same order,
   each Houston figure inside its phrase and the national figure beneath it,
   attendance spelled out; one sentence per figure for screen readers; the
   group line and small-group note in their approved wording; and the source
   inside the frame, citing the page of every figure it shows. */
const S = D.source;
const plain = r => r.status !== 'reported' ? E.STATUS_TEXT[r.status]
  : MET[r.metric].unit === 'attendance_thousands' ? (r.value * 1000).toLocaleString('en-US') : r.display;
const FRAME_IDS = 'local_gov_pct_expenses,personnel_pct_expenses,avg_attendance,primary_facility|rent';
ok(E.FRAME.map(f=>f.m + (f.c ? '|' + f.c : '')).join(',') === FRAME_IDS, 'frame: not the four approved figures in order');
for(const v of D.views){
  const view = v.id, where = `${view} / frame`;
  const fr = E.renderFrame(view);
  const { values, free } = read(fr);
  checkValues(where, values, view);
  checkFree(where, free);
  checkBands(where, fr);
  const items = fr.split(/(?=<li class="ff">)/).slice(1);
  ok(items.length === E.FRAME.length, `${where}: ${items.length} figures`);
  E.FRAME.forEach((f, i)=>{
    const it = items[i] || '', at = `${where} / ${f.m}`;
    const h = REC[key(f.m, view, 'houston', f.c)], n = REC[key(f.m, view, 'national', f.c)];
    /* the data file reports all four for both groups in every view; if a new
       report drops one, the frame needs a decision, never a stand-in */
    ok(h && n && h.status === 'reported' && n.status === 'reported', `${at}: not reported for both groups`);
    if(!h || !n) return;
    const nat = `${S.national.label}: ${plain(n)}`;
    const said = it.match(/<p class="visually-hidden">([\s\S]*?)<\/p>/);
    const want = `${f.pre ? f.pre + ' ' : ''}${plain(h)} ${f.post}. ${nat}.`;
    ok(said && textOf(said[1]) === want, `${at}: screen readers hear "${said && textOf(said[1])}", expected "${want}"`);
    const num = it.match(/<span class="ff-num"[^>]*>([\s\S]*?)<\/span><span class="ff-post"/);
    ok(num && textOf(num[1]) === plain(h) && /data-g="houston"/.test(num[1]) && !/data-g="national"/.test(num[1]), `${at}: number reads "${num && textOf(num[1])}"`);
    const line = it.match(/<span class="ff-nat"[^>]*>([\s\S]*?)<\/span><\/li>/);
    ok(line && textOf(line[1]) === nat && /data-g="national"/.test(line[1]) && !/data-g="houston"/.test(line[1]), `${at}: national line reads "${line && textOf(line[1])}"`);
    ok(it.includes(`aria-hidden="true">${esc2(f.post)}</span>`) && (!f.pre || it.includes(`aria-hidden="true">${esc2(f.pre)}</span>`)), `${at}: drawn phrase missing or not hidden from screen readers`);
  });
  const hN = nRec(view, 'houston').display, nN = nRec(view, 'national').display;
  const gl = fr.match(/<span class="groupline">([\s\S]*?\.)<\/span>/);
  ok(gl && textOf(gl[1]) === exact.group(hN, nN), `${where}: group line reads "${gl && textOf(gl[1])}"`);
  const sn = fr.match(/<p class="smallnote">([\s\S]*?)<\/p>/);
  if(nRec(view, 'houston').value < SMALL_GROUP) ok(sn && textOf(sn[1]) === exact.small(hN), `${where}: small-group note reads "${sn && textOf(sn[1])}"`);
  else ok(!sn, `${where}: small-group note on a group of ${hN}`);
  const tag = textOf((fr.match(/<h3 class="fr-tag"[^>]*>([\s\S]*?)<\/h3>/) || [, ''])[1]);
  ok(tag === (v.mode === 'overall' ? 'All organizations' : (v.mode === 'discipline' ? 'Discipline: ' : 'Budget size: ') + v.label), `${where}: tag reads "${tag}"`);
  const top = fr.slice(0, fr.indexOf('<ul class="ffs">'));
  ok((textOf(top).match(new RegExp(S.period, 'g')) || []).length === 1, `${where}: ${S.period} should show once in the group`);
  const order = ['class="fr-tag"', 'class="groupline"', ...(sn ? ['class="smallnote"'] : []), 'class="ffs"', 'class="fr-src"'].map(s=>fr.indexOf(s));
  ok(order.every((x, i)=>x >= 0 && (i === 0 || x > order[i - 1])), `${where}: parts out of order`);
  const pages = [...new Set(values.filter(x=>x.s !== 'not-reported').map(x=>REC[key(x.m, x.v, x.g, x.c)].page))].sort((a, b)=>a - b);
  const src = textOf((fr.match(/<p class="fr-src">([\s\S]*?)<\/p>/) || [, ''])[1]);
  const wantSrc = `Source: ${S.author}, ${S.title} (${S.publicationYear}), ${pages.length > 1 ? 'pp. ' : 'p. '}${pages.join(', ')}. Houston: ${S.houston.description}, not a census. National benchmark: ${S.national.benchmark}.`;
  ok(src === wantSrc, `${where}: source reads "${src}"`);
  ok(!/why it matters/i.test(fr) && !/snap-lead|snap-why|class="notes"|pic-note/.test(fr), `${where}: second-layer text in the frame`);
  ok(!/--(cyan|gold|coral|indigo|green|orange)\b/.test(fr), `${where}: a section color in the frame`);
}
/* The second layer: closed by default and opened by one control between
   the frame and the cards. The CSV and the report sit outside it, so they
   stay in view while it's closed. */
{
  const at = x => html.indexOf(x);
  const box = html.match(/<div class="detail" id="detail"[^>]*>/);
  ok(box && /\shidden(\s|>)/.test(box[0]), 'second layer: not closed by default');
  ok(/<div class="detail" id="detail"[^>]*>\s*<div class="cards" id="cards"><\/div>\s*<\/div>/.test(html), 'second layer: the cards are not inside it');
  const btn = html.match(/<button[^>]*id="seeAll"[^>]*>([\s\S]*?)<\/button>/);
  ok(btn && /aria-expanded="false"/.test(btn[0]) && /aria-controls="detail"/.test(btn[0]) && textOf(btn[1]) === 'See all the figures', 'second layer: the "See all the figures" control');
  ok(at('id="frame"') < at('id="seeAll"') && at('id="seeAll"') < at('id="detail"'), 'second layer: control not between the frame and the cards');
  ok(at('id="frame"') < at('id="csvLink"') && at('id="csvLink"') < at('id="detail"') && at('id="pdfNote"') < at('id="detail"'), 'second layer: the CSV or report link is inside the closed area');
  ok(/getElementById\('csvLink'\)\.insertAdjacentHTML\('afterend', pdf\.html\)/.test(m[1]), 'second layer: the report link no longer sits beside the CSV link');
}
/* Copy: one button per frame figure, named in plain words; a polite live
   region for "Copied"; and the select-the-text fallback, closed until it's
   needed. The buttons themselves are built in the browser. */
{
  const names = E.FRAME.map(f=>f.name);
  ok(names.every(x=>typeof x === 'string' && x.trim() && !/\d/.test(x)) && new Set(names).size === names.length, 'copy: every frame figure needs its own button name');
  ok(/<p class="visually-hidden" id="copyStatus" role="status" aria-live="polite"><\/p>/.test(html), 'copy: no live region for "Copied"');
  ok(/<div class="copyfall" id="copyFall" hidden>\s*<label for="copyText">[^<]+<\/label>\s*<textarea class="copytext" id="copyText"[^>]*readonly><\/textarea>/.test(html), 'copy: the select-the-text fallback is missing or open');
  ok(/copySentences\(current\)\[i\]/.test(m[1]) && /navigator\.clipboard\.writeText\(text\)/.test(m[1]) && /copyText\.setSelectionRange\(0, text\.length\)/.test(m[1]), 'copy: not wired to copySentences() with the fallback');
  ok(at0(html, 'id="frame"') < at0(html, 'id="copyBtns"') && at0(html, 'id="copyBtns"') < at0(html, 'id="seeAll"'), 'copy: the buttons are not between the frame and "See all the figures"');
}
/* the page's script runs as one scope, so a second function with the same
   name would silently replace the first */
{
  const decl = [...m[1].matchAll(/\bfunction\s+([A-Za-z_$][\w$]*)\s*\(/g)].map(x=>x[1]);
  const dup = decl.filter((x, i)=>decl.indexOf(x) !== i);
  ok(!dup.length, `page script: function declared twice: ${[...new Set(dup)].join(', ')}`);
}
/* the frame's CSS keeps to navy and the text colors */
{
  const css = (html.match(/<style>([\s\S]*?)<\/style>/) || [, ''])[1];
  const rules = css.split('}').filter(r=>/(^|[\s,])\.(frame|fr-|ff)/.test(r.split('{')[0]));
  ok(rules.length > 10, `frame CSS: only ${rules.length} rules found`);
  ok(rules.every(r=>!/--(cyan|gold|coral|indigo|green|orange)\b/.test(r)), 'frame CSS uses a section color');
}

/* --------------------------------------------------- copy sentences --- */
/* One plain-text sentence per frame figure, then a source sentence. The
   Houston figure comes first and the national figure after "compared with",
   both as published (attendance spelled out); the source sentence names
   both groups with the view's own sizes; and no other digit appears except
   the budget size's own amounts. */
for(const v of D.views){
  const view = v.id;
  const lines = E.copySentences(view);
  ok(Array.isArray(lines) && lines.length === E.FRAME.length, `${view} / copy: ${lines && lines.length} sentences`);
  const src = `Source: ${S.author}, ${S.title} (${S.publicationYear}). ${S.houston.label}: ${nRec(view, 'houston').display} organizations that applied for ${S.presentedBy} operating support. National: ${nRec(view, 'national').display} organizations in ${S.national.benchmark}.`;
  (lines || []).forEach((line, i)=>{
    const f = E.FRAME[i], where = `${view} / copy / ${f.m}`;
    ok(typeof line === 'string', `${where}: no sentence`);
    if(typeof line !== 'string') return;
    const h = REC[key(f.m, view, 'houston', f.c)], n = REC[key(f.m, view, 'national', f.c)];
    ok(line.endsWith(' ' + src), `${where}: source sentence`);
    const body = line.slice(0, line.length - src.length - 1);
    const tail = ` compared with ${plain(n)} ${S.national.label.toLowerCase()} (${S.period}).`;
    ok(body.endsWith(',' + tail), `${where}: national figure "${body.slice(-60)}"`);
    const lead = body.slice(0, body.length - tail.length - 1);
    const hAt = lead.indexOf(' ' + plain(h) + ' ');
    ok(hAt > 0 && lead.indexOf(' ' + plain(h) + ' ', hAt + 1) === -1, `${where}: Houston figure ${plain(h)} not found once`);
    let rest = lead.replace(' ' + plain(h) + ' ', ' ');
    if(v.mode === 'budget') (v.label.match(/\$[\d.]+[KM]/g) || []).forEach(a=>{ ok(rest.includes(a), `${where}: budget amount ${a} missing`); rest = rest.replace(a, ''); });
    ok(!/\d/.test(rest), `${where}: digits outside the figures: "${rest}"`);
    ok(lead.includes(`${S.houston.label} nonprofit `), `${where}: doesn't name the Houston group`);
    /* the group is named without a parenthetical; the period is the only one */
    ok((body.match(/\(/g) || []).length === 1, `${where}: a parenthetical besides (${S.period})`);
    ok(!/[\u2013\u2014\u2018\u2019\u201C\u201D&]/.test(line), `${where}: a dash, curly quote, or ampersand`);
    ok(!FRAMING.test(line), `${where}: better/worse framing`);
  });
}

/* exact approved wording in the data file */
ok(MET.avg_revenue.tableNote === "Average revenue minus average expenses doesn't equal the operating surplus or deficit. The report gives the operating result separately.", 'revenue note wording');
ok(MET.earned_vs_contributed.cardNote === 'Earned revenue includes admissions, ticket sales, and program fees.', 'earned revenue wording');
ok(/media and communications/i.test(VIEW.visual.cardDefinition) && /NTEE A3/.test(VIEW.visual.cardDefinition), 'Visual Arts definition names media and communications (NTEE A3)');

/* PDF link or fallback: the approved line shows wherever the PDF link would,
   only while source.url is null; with a URL, the link shows and the line doesn't */
const FALLBACK = "The full report isn't posted online yet. For a copy, email data@haatx.com.";
ok(D.source.pdfFallback === FALLBACK, 'source.pdfFallback wording');
function pdfStates(E2, url){
  const hero = E2.reportPdf(), about = E2.aboutHTML();
  const where = url ? 'with source.url' : 'without source.url';
  if(url){
    ok(hero.where === 'link' && hero.html.includes(`href="${url}"`), `hero ${where}: PDF button missing`);
    ok(about.includes(`href="${url}"`), `About ${where}: PDF link missing`);
    ok(!textOf(hero.html + about).includes(FALLBACK), `${where}: fallback line still shown`);
  } else {
    ok(hero.where === 'note' && textOf(hero.html) === FALLBACK, `hero ${where}: fallback reads "${textOf(hero.html)}"`);
    ok(textOf(about).includes(FALLBACK), `About ${where}: fallback line missing`);
    ok(!/Read the full report/.test(hero.html + about), `${where}: PDF link shown`);
    ok(hero.html.includes('href="mailto:data@haatx.com"'), `hero ${where}: email not linked`);
  }
}
pdfStates(E, D.source.url);
{
  const D2 = JSON.parse(JSON.stringify(D));
  D2.source.url = D.source.url || 'https://houstonartsalliance.com/example-report.pdf';
  D2.source.url = D.source.url ? null : D2.source.url;
  const box = { window: { SMU_HOUSTON_PROFILE: D2, SMU_HOUSTON_SUMMARIES: SUMMARIES } };
  vm.runInNewContext(m[1], box, { filename: 'explore.html#explorer-app' });
  pdfStates(box.window.SMU_EXPLORER, D2.source.url);
}

/* surrounding text */
for(const [name, fn] of [['about', E.aboutHTML], ['standfirst', E.standfirst], ['hero meta', E.heroMeta], ['credit', E.creditHTML]]){
  const out = fn();
  const r = read(out);
  checkValues(name, r.values, 'overall');
  checkFree(name, r.free);
  checkBands(name, out);
}
ok(E.keepBands('$250k-$999k') === '<span class="nw">$250k-$999k</span>', 'keepBands: $250k-$999k');
ok(E.keepBands('$1M-$2.99M') === '<span class="nw">$1M-$2.99M</span>', 'keepBands: $1M-$2.99M');
ok(E.keepBands('0-20%') === '<span class="nw">0-20%</span>', 'keepBands: 0-20%');

/* ------------------------------------------- generated files, endings --- */
ok(fs.readFileSync(build.CSV, 'utf8') === build.buildCSV(D), 'data/smu-houston-profile.csv is stale: run node scripts/build-smu-profile.js');
ok(fs.readFileSync(build.INVENTORY, 'utf8') === build.buildInventory(D), 'docs/smu-houston-profile-inventory.md is stale: run node scripts/build-smu-profile.js');
for(const f of ['index.html', 'explore.html', 'data/smu-houston-profile.js', 'data/smu-houston-summaries.js', 'data/smu-houston-profile.csv',
  'docs/smu-houston-profile-inventory.md', 'docs/explorer.md', 'scripts/build-smu-profile.js', 'scripts/check-explorer.js',
  'scripts/check-release.js']){
  const p = path.join(ROOT, f);
  if(!fs.existsSync(p)) { ok(false, `${f} missing`); continue; }
  const s = fs.readFileSync(p, 'utf8');
  ok(!/(^|[^\r])\n/.test(s), `${f}: has LF-only line endings`);
}

/* -------------------------------------------------------------- report --- */
if(failures.length){
  console.error(`FAIL: ${failures.length} of ${checks} checks failed`);
  failures.slice(0, 50).forEach(f=>console.error('  - ' + f));
  process.exit(1);
}
console.log(`PASS: ${checks} checks across ${D.views.length} views`);
