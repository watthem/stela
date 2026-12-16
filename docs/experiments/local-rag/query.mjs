#!/usr/bin/env node
// Hybrid retrieval with provenance: dense (pgvector) + lexical (Postgres FTS), fused with RRF.
// Search sentences and parents, then return context per --return:
//   sentence  the matched unit only
//   window    matched sentence ±1 neighbor inside its parent (merged byte range)
//   parent    the whole enclosing paragraph
// Every result is an exact byte range of a source file plus its SHA-256.
//   node query.mjs "question" [--k 5] [--return window] [--json] [--root <indexed-dir>]
// --root re-reads every returned range from disk and checks it byte-for-byte (stale => ✗).
// Near-duplicate parents collapse into the best-ranked one and are listed under `similar`:
// templated lines (same opening words once dates/IDs are stripped, cosine >= 0.75) and
// copies (cosine >= 0.97). --no-collapse turns this off.
// --model <name> searches that model's vectors (see db.mjs profiles); --dense-kind parent limits the
// dense side to paragraphs. Collapse always compares the primary model's paragraph vectors.
// --prior 'glob=factor,...' multiplies the fused score of chunks whose path matches (e.g. 'glossary/**=0.5').
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PRIMARY, VEC_TABLE, embed, pool, toVec } from './db.mjs';

const args = process.argv.slice(2);
const flagArgs = new Set(['--k', '--return', '--root', '--prior', '--model', '--dense-kind', '--max-bytes']);
const q = args.find((a, i) => !a.startsWith('--') && !flagArgs.has(args[i - 1]));
if (!q) { console.error('usage: query.mjs "question" [--k 5] [--return sentence|window|parent] [--json]'); process.exit(2); }
const opt = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const k = Number(opt('--k', 5));
const mode = opt('--return', 'window');
const maxBytes = Number(opt('--max-bytes', 4000));
const asJson = args.includes('--json');
const root = opt('--root');
const collapse = !args.includes('--no-collapse');
const denseKind = opt('--dense-kind');
if (denseKind && !['parent', 'sentence'].includes(denseKind)) throw new Error('--dense-kind is parent or sentence');
const denseSrc = PRIMARY
  ? `SELECT id, embedding FROM chunks WHERE embedding IS NOT NULL${denseKind ? ` AND kind = '${denseKind}'` : ''}`
  : `SELECT v.id, v.embedding FROM ${VEC_TABLE} v${denseKind ? ` JOIN chunks c USING (id) WHERE c.kind = '${denseKind}'` : ''}`;
const globRe = (g) => new RegExp('^' + g.split('**').map(p => p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')).join('.*') + '$');
const priors = (opt('--prior', '') || '').split(',').filter(Boolean).map(x => { const [g, f] = x.split('='); return [globRe(g), Number(f)]; });
const prior = (path) => priors.reduce((m, [re, f]) => (re.test(path) ? m * f : m), 1);

await pool.query('SET hnsw.ef_search = 100');
await pool.query("SET hnsw.iterative_scan = 'relaxed_order'");
const [qv] = await embed([q], { query: true });

// Lexical rank uses ts_rank_cd flag 4 (term proximity): the raw score grew with chunk length, so a pasted 21 KB log that
// merely contained many query words outranked real notes (stela-wiki ticket 2026-12-15-concept-query-top-hit-is-log-dump).
// RRF over two ranked lists (k=60). Candidates: 50 dense + 50 lexical.
// Lexical ORs the query's terms: a question ANDed word-for-word matches almost nothing.
const { rows: hits } = await pool.query(`
  WITH dense AS (
    SELECT id, row_number() OVER (ORDER BY embedding <=> $1::halfvec) AS r
    FROM (${denseSrc} ORDER BY embedding <=> $1::halfvec LIMIT 50) d
  ), lexical AS (
    SELECT id, row_number() OVER (ORDER BY ts_rank_cd(tsv, query, 4) DESC) AS r
    FROM chunks, CAST(replace(plainto_tsquery('english', $2)::text, ' & ', ' | ') AS tsquery) query
    WHERE tsv @@ query ORDER BY ts_rank_cd(tsv, query, 4) DESC LIMIT 50
  ), fused AS (
    SELECT id, sum(1.0 / (60 + r)) AS score FROM (
      SELECT * FROM dense UNION ALL SELECT * FROM lexical) u GROUP BY id
  )
  SELECT c.id, c.kind, c.parent_id, c.doc_path, c.byte_start, c.byte_end, c.text, f.score,
         (SELECT r FROM dense WHERE dense.id = c.id) AS dense_rank,
         (SELECT r FROM lexical WHERE lexical.id = c.id) AS lexical_rank
  FROM fused f JOIN chunks c USING (id) ORDER BY f.score DESC LIMIT 100`, [toVec(qv), q]);
if (priors.length) { for (const h of hits) h.score = Number(h.score) * prior(h.doc_path); hits.sort((a, b) => b.score - a.score); }

// Opening words with dates, hashes, numbers, links and markup removed: equal for templated lines.
const opening = (t) => t.toLowerCase()
  .replace(/\[\[(?:[^\]|]*\|)?([^\]]*)\]\]/g, '$1').replace(/https?:\S+/g, ' ')
  .replace(/\b[0-9a-f]{7,40}\b/g, ' ').replace(/[^a-z]+/g, ' ').trim().split(' ').slice(0, 6).join(' ');
const cosine = (a, b) => { let d = 0, x = 0, y = 0; for (let i = 0; i < a.length; i++) { d += a[i] * b[i]; x += a[i] * a[i]; y += b[i] * b[i]; } return d / Math.sqrt(x * y); };

// Promote each hit to its parent; keep the best-scoring hit per parent, then collapse near-duplicates.
const byParent = new Map();
const kept = [];   // { pid, open, vec }
for (const h of hits) {
  const pid = h.kind === 'parent' ? h.id : h.parent_id;
  if (byParent.has(pid) || kept.some(x => x.similar?.includes(pid))) continue;
  if (collapse) {
    const { rows: [p] } = await pool.query('SELECT text, embedding::text AS v FROM chunks WHERE id=$1', [pid]);
    const open = opening(p.text), vec = p.v ? JSON.parse(p.v) : null;
    const dup = vec && kept.find(x => x.vec && (() => {
      const c = cosine(vec, x.vec);
      return c >= 0.97 || (c >= 0.75 && open && open === x.open);
    })());
    if (dup) { dup.similar.push(pid); continue; }
    kept.push({ pid, open, vec, similar: [] });
  } else kept.push({ pid, similar: [] });
  byParent.set(pid, h);
  if (byParent.size >= k) break;
}
const similarOf = new Map(kept.map(x => [x.pid, x.similar]));

const results = [];
for (const [pid, hit] of byParent) {
  const { rows: [parent] } = await pool.query(
    'SELECT doc_path, byte_start, byte_end, content_sha256, text FROM chunks WHERE id=$1', [pid]);
  let ctx = { start: parent.byte_start, end: parent.byte_end, text: parent.text };
  if (mode !== 'parent' && hit.kind === 'sentence') {
    const { rows: sibs } = await pool.query(
      'SELECT byte_start, byte_end FROM chunks WHERE parent_id=$1 ORDER BY byte_start', [pid]);
    const i = sibs.findIndex(s => Number(s.byte_start) === Number(hit.byte_start));
    const lo = mode === 'window' ? sibs[Math.max(0, i - 1)] : sibs[i];
    const hi = mode === 'window' ? sibs[Math.min(sibs.length - 1, i + 1)] : sibs[i];
    const pbuf = Buffer.from(parent.text, 'utf8');
    const s = Number(lo.byte_start), e = Number(hi.byte_end);
    ctx = { start: s, end: e, text: pbuf.subarray(s - parent.byte_start, e - parent.byte_start).toString('utf8') };
  }
  // Cap each hit so one call can't exceed the harness result limit (a sentence-less file is one
  // huge "sentence"). Cut on a UTF-8 boundary and shrink the cited range to match, so the
  // citation stays byte-exact and verifiable; `truncated` tells the reader to `read` the rest.
  let truncated = false;
  if (Buffer.byteLength(ctx.text, 'utf8') > maxBytes) {
    const buf = Buffer.from(ctx.text, 'utf8');
    let cut = maxBytes;
    while (cut > 0 && (buf[cut] & 0xc0) === 0x80) cut--;
    ctx = { start: ctx.start, end: Number(ctx.start) + cut, text: buf.subarray(0, cut).toString('utf8') };
    truncated = true;
  }
  results.push({
    source: `${parent.doc_path}#bytes=${ctx.start}-${ctx.end}`,
    truncated,
    match: { kind: hit.kind, bytes: [Number(hit.byte_start), Number(hit.byte_end)], dense_rank: hit.dense_rank, lexical_rank: hit.lexical_rank },
    parent_sha256: parent.content_sha256,
    score: Number(hit.score).toFixed(4),
    similar: await Promise.all((similarOf.get(pid) ?? []).map(async (id) => {
      const { rows: [r] } = await pool.query('SELECT doc_path, byte_start, byte_end FROM chunks WHERE id=$1', [id]);
      return `${r.doc_path}#bytes=${r.byte_start}-${r.byte_end}`;
    })),
    text: ctx.text,
    verified: root ? (() => {
      try { return readFileSync(join(root, parent.doc_path)).subarray(ctx.start, ctx.end).equals(Buffer.from(ctx.text, 'utf8')); }
      catch { return false; }
    })() : undefined,
  });
}

if (asJson) console.log(JSON.stringify(results, null, 2));
else for (const r of results) {
  console.log(`\n${r.verified === undefined ? '▸' : r.verified ? '✓' : '✗ STALE'} ${r.source}  (match ${r.match.kind} ${r.match.bytes.join('-')}, dense #${r.match.dense_rank ?? '-'}, lexical #${r.match.lexical_rank ?? '-'})`);
  console.log('  ' + r.text.replace(/\s+/g, ' ').slice(0, 400));
  if (r.similar.length) console.log(`  (+${r.similar.length} near-duplicate${r.similar.length > 1 ? 's' : ''}: ${r.similar.slice(0, 3).join(', ')}${r.similar.length > 3 ? ', …' : ''})`);
}
await pool.end();
