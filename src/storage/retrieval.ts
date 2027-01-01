import type { DatabaseSync, SQLInputValue, StatementSync, SQLOutputValue } from 'node:sqlite';
import { mentionScore, mentionTopics, type MentionTopics } from '../search/mention-rank.js';
import { literalParagraph } from '../notion/markdown-codec.js';
import { paragraphMatcher } from '../search/paragraph-match.js';
import { untrustedEnvelope, type TrustTier } from '../security/memory-trust.js';
import { formatTimeRange } from '../ai/segments.js';
import {
  fullChunkText,
  nativeFragment,
  isCurrentChunk,
  isExternalMediaChunk,
} from './content-chunks.js';
import { memoryWhere, type MemoryFilter } from './memory-store.js';
import { recallQuery } from './recall-query.js';
import { PprGraph } from '../search/ppr-graph.js';
import { transaction } from './transaction.js';
import { normalizeId, type Kind, type Modality, type SearchInput } from '../domain/types.js';
import {
  literalIdentifier,
  matchExpression,
  matchedExcerpt,
  retrievalExcerptLength,
  searchable,
  tokenize,
} from './segmenter.js';

/** Add heading postings without changing the IDs used by the existing content/FTS rows. */
export function migrateRetrieval(db: DatabaseSync) {
  db.exec(`
    DROP TRIGGER chunk_index_insert; DROP TRIGGER chunk_index_delete; DROP TRIGGER chunk_index_update;
    DROP TABLE chunks_fts;
    ALTER TABLE search_chunks ADD COLUMN heading TEXT NOT NULL DEFAULT '';
    CREATE VIRTUAL TABLE chunks_fts USING fts5(page_id UNINDEXED,block_id UNINDEXED,title,tags,content,heading,
      content='search_chunks',content_rowid='rowid',tokenize='unicode61');
  `);
  const write = db.prepare('UPDATE search_chunks SET heading=? WHERE chunk_id=?');
  for (const row of db
    .prepare("SELECT chunk_id,heading_path FROM content_chunks WHERE heading_path<>'[]'")
    .iterate()) {
    write.run(
      searchable((JSON.parse(String(row.heading_path)) as string[]).join(' ')),
      row.chunk_id!,
    );
  }
  db.exec(`
    INSERT INTO chunks_fts(chunks_fts) VALUES('rebuild');
    CREATE TRIGGER chunk_index_insert AFTER INSERT ON search_chunks BEGIN
      INSERT INTO chunks_fts(rowid,page_id,block_id,title,tags,content,heading)
      VALUES(new.rowid,new.page_id,new.block_id,new.title,new.tags,new.content,new.heading);
    END;
    CREATE TRIGGER chunk_index_delete AFTER DELETE ON search_chunks BEGIN
      INSERT INTO chunks_fts(chunks_fts,rowid,page_id,block_id,title,tags,content,heading)
      VALUES('delete',old.rowid,old.page_id,old.block_id,old.title,old.tags,old.content,old.heading);
    END;
    CREATE TRIGGER chunk_index_update AFTER UPDATE ON search_chunks BEGIN
      INSERT INTO chunks_fts(chunks_fts,rowid,page_id,block_id,title,tags,content,heading)
      VALUES('delete',old.rowid,old.page_id,old.block_id,old.title,old.tags,old.content,old.heading);
      INSERT INTO chunks_fts(rowid,page_id,block_id,title,tags,content,heading)
      VALUES(new.rowid,new.page_id,new.block_id,new.title,new.tags,new.content,new.heading);
    END;
  `);
}

const active = `JOIN sources s ON s.page_id=u.page_id AND s.status='active'
  JOIN active_data_sources d ON d.data_source_id=s.data_source_id`;

// Both directions of the existence probe and the full text search
// must agree on the time, project and source of the previous page.
const priorLink = `p.superseded_by_page_id=s.page_id AND p.valid_from<=?
  AND p.data_source_id=s.data_source_id AND p.scope=s.scope
  AND p.status='active' AND p.epistemic_status='superseded'`;
const hasPredecessor = `EXISTS(
  SELECT 1 FROM sources p INDEXED BY memory_superseded_by WHERE ${priorLink})`;
const upcoming = `SELECT 1 FROM sources s INDEXED BY memory_scope_tier
  WHERE s.status='active' AND s.scope=?
    AND s.memory_tier IN ('core','semantic','procedural','episodic') AND s.valid_from>?`;
const priors = `SELECT 1 FROM sources INDEXED BY memory_superseded_scope
  WHERE scope=? AND status='active' AND epistemic_status='superseded'`;

function dateBound(value: string, upper: boolean) {
  const day = /^\d{4}-\d{2}-\d{2}$/.test(value);
  if (
    !day &&
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/i.test(value)
  )
    throw new Error('Search date_range requires ISO dates or timestamps with a time zone');
  const date = value.slice(0, 10);
  const midnight = new Date(date + 'T00:00:00.000Z');
  const ms = Date.parse(day ? date + (upper ? 'T23:59:59.999Z' : 'T00:00:00.000Z') : value);
  if (
    !Number.isFinite(ms) ||
    !Number.isFinite(midnight.getTime()) ||
    midnight.toISOString().slice(0, 10) !== date
  )
    throw new Error('Invalid search date_range');
  return new Date(ms).toISOString();
}

/** Internal query restriction. Existing kb_search requests use the original projections. */
export type RetrievalInput = SearchInput & {
  memory?: MemoryFilter;
  memoryNow?: () => string;
  /** First pass of memory ranking only. All disclosed hits are rehydrated in a fresh snapshot. */
  deferPassages?: true;
  clueTier?: TrustTier;
};

function filters(input: RetrievalInput) {
  const conditions: string[] = [],
    params: SQLInputValue[] = [];
  if (input.clueTier !== undefined) {
    conditions.push('s.trust_tier=?');
    params.push(input.clueTier);
  }
  for (const [column, value] of [
    ['scope', input.scope],
    ['kind', input.kind],
    ['data_source_id', input.data_source_id],
  ] as const)
    if (value !== undefined) {
      conditions.push('s.' + column + '=?');
      params.push(column === 'data_source_id' ? normalizeId(value) : value);
    }
  if (input.tags?.length) {
    conditions.push(
      'NOT EXISTS (SELECT 1 FROM json_each(?) wanted WHERE NOT EXISTS (SELECT 1 FROM json_each(s.tags_json) t WHERE t.value=wanted.value))',
    );
    params.push(JSON.stringify(input.tags));
  }
  if (input.modality !== undefined) {
    conditions.push(
      'EXISTS (SELECT 1 FROM media_assets m WHERE m.page_id=u.page_id AND (u.block_id IS NULL OR m.block_id=u.block_id) AND m.modality=?)',
    );
    params.push(input.modality);
  }
  if (input.date_range) {
    const from =
      input.date_range.from === undefined ? undefined : dateBound(input.date_range.from, false);
    const to = input.date_range.to === undefined ? undefined : dateBound(input.date_range.to, true);
    if ((!from && !to) || (from && to && from > to))
      throw new Error('Invalid search date_range bounds');
    if (from) {
      conditions.push('julianday(s.last_edited_time)>=julianday(?)');
      params.push(from);
    }
    if (to) {
      conditions.push('julianday(s.last_edited_time)<=julianday(?)');
      params.push(to);
    }
  }
  const memory = input.memory && memoryWhere(input.memory, input.memoryNow?.());
  return {
    sql: conditions.map((condition) => ' AND ' + condition).join('') + (memory?.sql ?? ''),
    params: memory ? [...params, ...memory.params] : params,
  };
}

// Text passages use the actual siblings of the citing block. A timed or paged
// passage takes its immediate neighbors from that same media binding.
function adjacent(before: boolean) {
  const direction = before ? '<' : '>',
    order = before ? 'DESC' : 'ASC',
    slice = before ? '-240' : '1,240';
  return `CASE WHEN u.asset_id IS NOT NULL THEN (
    SELECT substr(n.content_text,${slice}) FROM content_chunks n WHERE n.asset_id=u.asset_id AND n.chunk_kind=u.chunk_kind
    AND n.chunk_index=u.chunk_index${before ? '-1' : '+1'}
  ) ELSE (
    SELECT substr(n.plain_text,${slice}) FROM blocks n WHERE n.page_id=b.page_id AND n.parent_block_id IS b.parent_block_id
    AND n.position${direction}b.position ORDER BY n.position ${order},n.block_id LIMIT 1
  ) END`;
}
const attributes = `u.page_id,u.block_id,b.block_type,m.modality,s.data_source_id,s.title,s.tags_json,s.kind,s.scope,s.content_hash,s.last_edited_time,
    u.chunk_id,u.chunk_index,u.chunk_kind,u.content_hash AS chunk_content_hash,u.asset_id,${isExternalMediaChunk} AS external_media,
    u.heading_path,u.start_ms,u.end_ms,u.speaker,u.page_number`;
const deferred = `${attributes},'' AS excerpt,NULL AS context_before,NULL AS context_after`;
const fields = `${attributes},u.content_text AS excerpt,
    ${adjacent(true)} AS context_before,${adjacent(false)} AS context_after`;
const metadata = `${active} LEFT JOIN blocks b ON b.block_id=u.block_id LEFT JOIN media_assets m ON m.block_id=u.block_id`;
type Row = Record<string, SQLOutputValue>;
function hit(row: Row, terms: readonly string[]) {
  const page_id = String(row.page_id),
    block_id = row.block_id === null ? null : String(row.block_id);
  const url =
    'https://www.notion.so/' +
    page_id.replaceAll('-', '') +
    (block_id ? '#' + block_id.replaceAll('-', '') : '');
  return {
    page_id,
    block_id,
    url,
    score: -Number(row.rank) || 0,
    data_source_id: String(row.data_source_id),
    block_type: row.block_type === null ? null : String(row.block_type),
    modality: row.modality as Modality | null,
    content_hash: String(row.content_hash),
    chunk_id: String(row.chunk_id),
    chunk_index: Number(row.chunk_index),
    chunk_kind: String(row.chunk_kind),
    chunk_content_hash: String(row.chunk_content_hash),
    asset_id: row.asset_id === null ? null : String(row.asset_id),
    external_media: !!row.external_media,
    start_ms: row.start_ms === null ? null : Number(row.start_ms),
    end_ms: row.end_ms === null ? null : Number(row.end_ms),
    time_range:
      row.start_ms === null ? null : formatTimeRange(Number(row.start_ms), Number(row.end_ms)),
    page_number: row.page_number === null ? null : Number(row.page_number),
    speaker: row.speaker === null ? null : String(row.speaker),
    last_edited_time: String(row.last_edited_time),
    title: String(row.title),
    heading_path: JSON.parse(String(row.heading_path)) as string[],
    kind: row.kind as Kind,
    scope: String(row.scope),
    tags: JSON.parse(String(row.tags_json)) as string[],
    excerpt: matchedExcerpt(String(row.excerpt), terms),
    context_before: row.context_before === null ? null : String(row.context_before),
    context_after: row.context_after === null ? null : String(row.context_after),
  };
}
export type SearchHit = ReturnType<typeof hit>;

export interface ExpansionRow {
  data_source_id: string;
  block_type: string | null;
  scope: string;
  trust_tier: import('../security/memory-trust.js').TrustTier;
  epistemic_status: string;
  valid_from: string;
  valid_until: string | null;
  page_id: string;
  page_hash: string;
  page_edited: string;
  sync_revision: number;
  chunk_id: string;
  block_id: string | null;
  kind: string;
  chunk_hash: string;
  title: string;
  heading_path: string;
  speaker: string | null;
  text: string;
  text_length: number;
  asset_id: string | null;
  modality: string | null;
  hosting_type: string | null;
  blob_sha256: string | null;
  binding_version: string | null;
  ai_revision: number | null;
  start_ms: number | null;
  end_ms: number | null;
  page_number: number | null;
}

export class RetrievalStore {
  readonly ppr: PprGraph;
  private readonly statements = new Map<string, StatementSync>();
  constructor(private readonly db: DatabaseSync) {
    this.ppr = new PprGraph(db);
    db.function(
      'kb_literal_paragraph',
      { deterministic: true, directOnly: true },
      (plain, markdown) =>
        Number(
          typeof plain === 'string' &&
            typeof markdown === 'string' &&
            literalParagraph(plain, markdown),
        ),
    );
    // SQLite tokenization ignores punctuation. Resolve literal identifiers against
    // native text before the recall cutoff, even when many candidates share postings.
    let previous: string | undefined, pattern: RegExp | undefined;
    db.function('kb_has_identifier', { deterministic: true }, (query, text) => {
      if (query !== previous) {
        previous = String(query);
        pattern = literalIdentifier(previous);
      }
      return pattern?.test(String(text)) ? 1 : 0;
    });
    // Segmented postings cannot exclude a literal match. In particular, a
    // two-character Han name may be part of one longer token on another page.
    let lastPhrase: string | undefined, matches: ReturnType<typeof paragraphMatcher>;
    db.function(
      'kb_mention',
      { deterministic: true, directOnly: true },
      (phrase, plain, rendered) => {
        if (typeof phrase !== 'string' || typeof plain !== 'string' || typeof rendered !== 'string')
          return 0;
        if (lastPhrase !== phrase) {
          matches = paragraphMatcher(phrase);
          lastPhrase = phrase;
        }
        if (!matches(plain) || (plain !== rendered && !matches(rendered))) return 0;
        // Ignore unusable matches before assigning each page its share of slots.
        if (
          untrustedEnvelope(plain, '').warnings.length ||
          (plain !== rendered && untrustedEnvelope(rendered, '').warnings.length)
        )
          return 0;
        return 1;
      },
    );
    let previousTopics: string | undefined, score: ReturnType<typeof mentionScore>;
    db.function(
      'kb_mention_score',
      { deterministic: true, directOnly: true },
      (topics, plain, rendered) => {
        if (typeof topics !== 'string' || typeof plain !== 'string' || typeof rendered !== 'string')
          return 0;
        if (topics !== previousTopics) {
          score = mentionScore(JSON.parse(topics) as MentionTopics);
          previousTopics = topics;
        }
        return score(plain, rendered);
      },
    );
  }
  private stmt(sql: string) {
    let stmt = this.statements.get(sql);
    if (!stmt) {
      stmt = this.db.prepare(sql);
      this.statements.set(sql, stmt);
    }
    return stmt;
  }
  /** Keep citation text, permission checks and memory metadata in one SQLite read snapshot. */
  withSnapshot<T>(read: () => T, mode: 'read' | 'write' = 'read'): T {
    return transaction(this.db, read, mode);
  }

  /** Read original native fragments or extraction passages; apply memory authorization before pagination. */
  expansionRows(
    input: {
      pageId?: string;
      chunkIds?: readonly string[];
      limit: number;
      offset: number;
      textOffset: number;
      textLimit: number;
    },
    memory: MemoryFilter,
  ): ExpansionRow[] {
    const filter = memoryWhere(memory);
    // Iterate the requested IDs first. With a page constraint SQLite can
    // otherwise scan every chunk on the page for a handful of pinned IDs.
    const from = input.chunkIds
      ? 'json_each(?) ids CROSS JOIN content_chunks u ON u.chunk_id=ids.value'
      : 'content_chunks u';
    return this.stmt(
      `SELECT u.page_id,s.data_source_id,s.trust_tier,s.sync_revision,s.content_hash AS page_hash,s.last_edited_time AS page_edited,
      s.scope,s.epistemic_status,s.valid_from,s.valid_until,
      u.chunk_id,u.block_id,b.block_type,u.chunk_kind AS kind,u.content_hash AS chunk_hash,s.title,u.heading_path,u.speaker,
      substr(${fullChunkText},?,?) AS text,length(${fullChunkText}) AS text_length,m.asset_id,m.modality,m.hosting_type,
      m.blob_sha256,m.binding_version,m.ai_revision,u.start_ms,u.end_ms,u.page_number FROM ${from} ${metadata}
      WHERE ${isCurrentChunk} AND (u.asset_id IS NULL OR u.asset_id=m.asset_id)
        AND (m.page_id IS NULL OR m.page_id=u.page_id) ${filter.sql}${input.pageId ? ' AND u.page_id=?' : ''}
      ORDER BY ${input.chunkIds ? 'ids.key' : 'u.block_id IS NOT NULL,u.rowid'} LIMIT ? OFFSET ?`,
    ).all(
      input.textOffset + 1,
      input.textLimit,
      ...(input.chunkIds ? [JSON.stringify(input.chunkIds)] : []),
      ...filter.params,
      ...(input.pageId ? [input.pageId] : []),
      input.limit,
      input.offset,
    ) as unknown as ExpansionRow[];
  }
  /** Read the physical neighborhood before applying eligibility. Keep distances
   * even if a block has no chunk, so readers cannot bridge a missing paragraph.
   * Call in the snapshot where the complete source selector was validated. */
  paragraphWindow(
    pageId: string,
    blockId: string,
    direction: 'before' | 'after' | 'both',
    memory: MemoryFilter,
    mode: 'nearby' | 'checked' | 'literal' = 'nearby',
  ) {
    const radius = mode === 'literal' ? 32 : 4;
    const near = (after: boolean) => {
      const order = after ? 'ASC' : 'DESC';
      return this.stmt(
        `SELECT n.block_id, n.block_type FROM blocks b JOIN blocks n
         ON n.page_id=b.page_id AND n.parent_block_id IS b.parent_block_id
         WHERE b.page_id=? AND b.block_id=? AND b.block_type='paragraph'
         AND (n.position,n.block_id)${after ? '>' : '<'}(b.position,b.block_id)
         ORDER BY n.position ${order},n.block_id ${order} LIMIT ?`,
      ).all(pageId, blockId, radius);
    };
    const ids = new Map([['block:' + blockId, 0]]);
    const add = (rows: Row[], sign: number) => {
      for (const [i, row] of rows.entries()) {
        if (row.block_type !== 'paragraph') break;
        ids.set('block:' + row.block_id, (i + 1) * sign);
      }
    };
    if (direction !== 'before') add(near(true), 1);
    if (direction !== 'after') add(near(false), -1);
    return new Map(
      this.paragraphRows([...ids.keys()], memory, mode !== 'nearby', pageId).map(
        (row) => [ids.get(row.chunk_id)!, row] as const,
      ),
    );
  }

  /** Hydrate only visible selections. SQLite length and substr stop at U+0000.
   * Reject those fragments rather than exposing a prefix as a full paragraph. */
  paragraphRows(ids: string[], memory: MemoryFilter, original: boolean, pageId?: string) {
    const rows = this.expansionRows(
      {
        ...(pageId ? { pageId } : {}),
        chunkIds: ids,
        offset: 0,
        limit: ids.length,
        textOffset: 0,
        textLimit: 8192,
      },
      memory,
    );
    const sources = this.stmt(
      `SELECT block_id, CASE WHEN ? THEN substr(plain_text,1,8193) END AS original FROM blocks
       WHERE block_id IN (SELECT value FROM json_each(?))
       AND NOT instr(plain_text,char(0)) AND NOT instr(markdown_fragment,char(0))`,
    ).all(Number(original), JSON.stringify(rows.map((r) => r.block_id)));
    const originals = new Map(sources.map((r) => [r.block_id, r.original]));
    const result: (ExpansionRow & { original?: string })[] = [];
    for (const row of rows) {
      if (!row.block_id || !originals.has(row.block_id)) continue;
      const text = originals.get(row.block_id);
      result.push(typeof text === 'string' ? { ...row, original: text } : row);
    }
    return result;
  }

  /** Select within the visible project. Rank before the cap so a frequent
   * name cannot crowd out a nearby paragraph or a relevant page. */
  mentionCandidates(
    page: string,
    selected: string[],
    phrase: string,
    memory: MemoryFilter,
    nearby: string[],
    question?: string,
    anchorQuote?: string,
  ) {
    const filter = memoryWhere(memory);
    const topics = mentionTopics(question, phrase, anchorQuote);
    const context = Array.isArray(topics) && !topics.length ? null : JSON.stringify(topics);
    const shown = `coalesce(nullif(${nativeFragment},''),b.plain_text)`;
    const hits = this.stmt(
      `WITH visible AS MATERIALIZED (
         SELECT s.page_id FROM sources s JOIN active_data_sources d USING(data_source_id)
         JOIN sources anchor ON anchor.page_id=? AND s.data_source_id=anchor.data_source_id
           AND s.scope=anchor.scope AND s.trust_tier=anchor.trust_tier
         WHERE s.status='active' ${filter.sql}
       ), matched AS MATERIALIZED (
         SELECT b.block_id,b.page_id,b.position,
           CASE WHEN ? IS NULL THEN 0 ELSE kb_mention_score(?,b.plain_text,
             ${shown}) END AS relevance
         FROM visible v JOIN blocks b ON b.page_id=v.page_id
         WHERE b.block_type='paragraph'
           AND CASE WHEN NOT instr(b.plain_text,char(0)) AND NOT instr(b.markdown_fragment,char(0))
             AND length(b.plain_text)<=8192
             AND (length(b.markdown_fragment)<=8192 OR length(${shown})<=8192)
             THEN kb_mention(?,b.plain_text,${shown}) END
       ), ranked AS (
         SELECT u.chunk_id,u.page_id,b.relevance,n.key AS proximity,
           row_number() OVER (PARTITION BY u.page_id
             ORDER BY b.relevance DESC,n.key NULLS LAST,b.position,b.block_id) AS occurrence
         FROM matched b JOIN content_chunks u ON u.chunk_id='block:'||b.block_id AND u.page_id=b.page_id
         LEFT JOIN json_each(?) n ON n.value=u.chunk_id
         WHERE u.chunk_kind='text_block' AND u.asset_id IS NULL
           AND NOT EXISTS (SELECT 1 FROM media_assets m WHERE m.block_id=b.block_id)
           AND u.chunk_id NOT IN (SELECT value FROM json_each(?))
       ), prioritized AS (
         SELECT *,row_number() OVER (ORDER BY page_id=?,relevance DESC,occurrence,page_id) AS remote_rank
         FROM ranked
       )
       SELECT chunk_id,relevance FROM prioritized
       ORDER BY CASE WHEN proximity=0 THEN 0 WHEN remote_rank=1 AND page_id<>? THEN 1 ELSE 2 END,
         relevance DESC,proximity NULLS LAST,occurrence,page_id=?,page_id LIMIT 65`,
    ).all(
      page,
      ...filter.params,
      context,
      context,
      phrase,
      JSON.stringify(nearby.slice(0, 32)),
      JSON.stringify(selected),
      page,
      page,
      page,
    );
    const relevance = new Map(
      hits.slice(0, 64).map((r) => [String(r.chunk_id), Number(r.relevance)]),
    );
    return {
      limited: hits.length > 64,
      rows: this.paragraphRows([...relevance.keys()], memory, true).map((row) => ({
        ...row,
        relevance: relevance.get(row.chunk_id)!,
      })),
    };
  }

  lexical(input: RetrievalInput, limit: number): SearchHit[] {
    const rows = this.lexicalRows(input, limit);
    const terms = tokenize(input.query);
    return rows.map((row) => hit(row, terms));
  }
  /** Use the full ranking and visibility rules, without generating context
   * for hits that still need a checked paragraph read. */
  lexicalIds(input: RetrievalInput, limit: number) {
    return this.lexicalRows(input, limit, { idsOnly: true }).map((row) => String(row.chunk_id));
  }
  private lexicalRows(
    input: RetrievalInput,
    limit: number,
    projection?:
      { idsOnly: true } | { closedAt: string; inspect?: boolean } | { scheduledAfter: string },
  ) {
    const closedAt = projection && 'closedAt' in projection ? projection.closedAt : undefined;
    const scheduled =
      projection && 'scheduledAfter' in projection ? projection.scheduledAfter : undefined;
    const filter = filters(input);
    const expression = input.memory
      ? recallQuery(input.query).expression
      : matchExpression(input.query);
    if (!expression) return [];
    const query = input.query.trim();
    const identifier = literalIdentifier(query);
    // Only literal identifiers use passage text in the initial fusion score.
    // Reranking and final disclosure read their own current, visible text.
    const columns =
      closedAt || scheduled
        ? 'u.page_id'
        : projection && 'idsOnly' in projection
          ? 'u.chunk_id'
          : input.memory && input.deferPassages && !identifier
            ? deferred
            : fields;
    const weight = identifier
      ? `*(1+kb_has_identifier(?,u.content_text||char(10)||u.heading_path||char(10)||
      CASE WHEN u.block_id IS NULL THEN s.tags_json ELSE '' END))`
      : '';
    // A historical match contributes only a page ID and a comparable lexical score.
    // Do not hydrate its text, context or citations as current evidence.
    const closed = closedAt
      ? projection && 'inspect' in projection && projection.inspect
        ? " AND s.epistemic_status='superseded' AND s.valid_until<=?"
        : ' AND s.superseded_by_page_id IS NOT NULL AND s.valid_until<=?'
      : scheduled
        ? ` AND s.valid_from>? AND ${hasPredecessor}`
        : '';
    // Keep FTS outside the scheduled page loop. On fresh caches SQLite
    // may otherwise repeat the entire text search for every successor.
    const joins = scheduled ? `CROSS ${active}` : closedAt ? active : metadata;
    return this.stmt(
      `SELECT ${columns},bm25(chunks_fts,0,0,12,3,1,6)${weight} AS rank
      FROM chunks_fts JOIN search_chunks c ON c.rowid=chunks_fts.rowid JOIN content_chunks u ON u.chunk_id=c.chunk_id
      ${joins} WHERE chunks_fts MATCH ? AND ${isCurrentChunk}${filter.sql}${closed}
      ORDER BY rank,u.page_id,u.block_id,u.chunk_kind,u.chunk_index LIMIT ?`,
    ).all(
      ...(identifier ? [query] : []),
      expression,
      ...filter.params,
      ...(closedAt ? [closedAt] : scheduled ? [scheduled, scheduled] : []),
      Math.max(1, Math.min(250, limit)),
    );
  }
  private priorWindow(scope: string, at: string) {
    // A project can have scheduled replacements but no already-closed
    // versions. Inspect at most 32 end dates before falling back to FTS.
    // Include unlinked and disputed rows. Only absence can skip a search.
    const many = !!this.stmt(`${priors} LIMIT 1 OFFSET 32`).get(scope);
    const mayHaveEnded = many || !!this.stmt(`${priors} AND valid_until<=? LIMIT 1`).get(scope, at);
    return { scope, at, many, mayHaveEnded };
  }
  private mayHaveScheduledPair({ scope, at, many }: ReturnType<RetrievalStore['priorWindow']>) {
    if (!this.stmt(`${upcoming} LIMIT 1`).get(scope, at)) return false;
    // Probe from a small side of the relationship. When both sides
    // have more than 32 pages, defer to the full search. The bound
    // limits the cost of proving absence, never the search results.
    if (many) {
      if (this.stmt(`${upcoming} LIMIT 1 OFFSET 32`).get(scope, at)) return true;
      return !!this.stmt(`${upcoming} AND ${hasPredecessor} LIMIT 1`).get(scope, at, at);
    }
    return !!this.stmt(
      `SELECT 1 FROM sources p INDEXED BY memory_superseded_scope CROSS JOIN sources s
       WHERE p.scope=? AND s.status='active' AND s.valid_from>? AND ${priorLink} LIMIT 1`,
    ).get(scope, at, at);
  }
  /** Follow old wording only toward replacements, inside the final visibility snapshot. */
  replacementScores(
    input: RetrievalInput,
    memory: MemoryFilter & { as_of_iso: string },
    live: number,
    inspect?: Set<string>,
  ) {
    const scores = new Map<string, number>();
    const linked = !!this.stmt(
      "SELECT 1 FROM knowledge_edges INDEXED BY memory_successor WHERE edge_type='supersedes' LIMIT 1",
    ).get();
    if (!linked && !inspect) return scores;
    // A multi-token identifier may have matched only a shared number.
    const skip = !!live && new Set(tokenize(input.query)).size === 1;
    if (skip && !inspect) return scores;
    // The compatibility path (no inspection) checks a successor ID, not
    // epistemic status. It must not use the narrower project probe.
    const prior =
      inspect && memory.scope !== undefined
        ? this.priorWindow(memory.scope, memory.as_of_iso)
        : undefined;
    const closed =
      prior && !prior.mayHaveEnded
        ? []
        : this.lexicalRows({ ...input, memory: { ...memory, include_history: true } }, 100, {
            closedAt: memory.as_of_iso,
            inspect: !!inspect,
          });
    // A cold index can have a gap with no current hits. Retain only IDs
    // for the date check, never historical snippets or ranking credit.
    if (inspect) {
      for (const row of closed) inspect.add(String(row.page_id));
      // With only a scheduled name as a clue, a gap can hide both sides.
      // Identify candidate pairs only. Never add future matches to ranking,
      // pins or quotes. The visibility-checked pair must itself be disputed.
      // Skip the extra text search if a bounded probe rules out a pair.
      // Only a negative result is final. Positive and unscoped
      // requests still use the full visibility check in this snapshot.
      if (linked && (!prior || this.mayHaveScheduledPair(prior))) {
        const scheduled = this.lexicalRows(
          {
            ...input,
            memory: { ...memory, include_history: true, as_of_iso: '9999-12-31T23:59:59.999Z' },
          },
          100,
          { scheduledAfter: memory.as_of_iso },
        );
        for (const row of scheduled) inspect.add(String(row.page_id));
      }
    }
    if (skip || !linked) return scores;
    const past = closed.filter((row) => -Number(row.rank) > live);
    if (!past.length) return scores;
    const seeds = [...new Set(past.map((row) => String(row.page_id)))];
    const next = new Map(
      this.memoryLineage(seeds, memory).map((e) => [e.to_page_id, e.from_page_id]),
    );
    // Rows are strongest first. A visited successor already has its best score,
    // including when two paths converge or imported relations contain a cycle.
    for (const row of past) {
      let id = next.get(String(row.page_id));
      while (id && !scores.has(id)) {
        scores.set(id, -Number(row.rank));
        id = next.get(id);
      }
    }
    return scores;
  }
  hydrate(
    chunkIds: readonly string[],
    input: RetrievalInput,
    withText: true,
  ): (SearchHit & { rerank_text: string })[];
  hydrate(chunkIds: readonly string[], input: RetrievalInput): SearchHit[];
  hydrate(chunkIds: readonly string[], input: RetrievalInput, withText = false) {
    if (!chunkIds.length) return [];
    const filter = filters(input);
    // Drive this lookup from the requested IDs. Without a fixed join order
    // a fresh cache can scan an entire project and test the JSON list once
    // per chunk. Keep the ordinal, including repeated IDs, on the outer loop.
    const rows = this.stmt(
      `SELECT ${fields},0 AS rank FROM json_each(?) ids
      CROSS JOIN content_chunks u ON u.chunk_id=ids.value CROSS ${metadata}
      WHERE ${isCurrentChunk}${filter.sql} ORDER BY ids.key`,
    ).all(JSON.stringify(chunkIds), ...filter.params);
    const terms = tokenize(input.query);
    return rows.map((row) =>
      withText
        ? { ...hit(row, terms), rerank_text: matchedExcerpt(String(row.excerpt), terms, 8000) }
        : hit(row, terms),
    );
  }
  /** The vector matrix already enforces visibility; an allowlist is needed only for extra search filters. */
  hasEligibleChunk(input: RetrievalInput): boolean {
    const filter = filters(input);
    return (
      !filter.sql ||
      !!this.stmt(
        `SELECT 1 FROM content_chunks u ${active} WHERE ${isCurrentChunk}${filter.sql} LIMIT 1`,
      ).get(...filter.params)
    );
  }
  allowedChunkIds(input: RetrievalInput): ReadonlySet<string> | undefined {
    const filter = filters(input);
    if (!filter.sql) return undefined;
    const rows = this.stmt(
      `SELECT u.chunk_id FROM content_chunks u ${active} WHERE ${isCurrentChunk}${filter.sql}`,
    ).iterate(...filter.params);
    return new Set(Array.from(rows, (r) => String(r.chunk_id)));
  }
  /** Check real paragraph endings. A matched search excerpt may stop mid-sentence. */
  pairedParagraphs(blocks: string[], input: RetrievalInput) {
    if (!blocks.length) return [];
    const question = (alias: string) =>
      `substr(rtrim(${alias}.plain_text, ' ' || char(9,10,13,12288)),-1) IN ('?', '？')`;
    const neighbor = (after: boolean) => `(SELECT n.block_id FROM blocks n WHERE n.page_id=b.page_id
      AND n.parent_block_id IS b.parent_block_id AND n.position${after ? '>' : '<'}b.position
      ORDER BY n.position ${after ? 'ASC' : 'DESC'},n.block_id LIMIT 1)`;
    // Choose the immediate sibling before filtering by type. A heading or
    // media item in between breaks the pair, as do two consecutive questions.
    const rows = this.stmt(
      `SELECT r.block_id AS id FROM json_each(?) p JOIN blocks b ON b.block_id=p.value
       JOIN blocks r ON r.block_id=CASE WHEN ${question('b')} THEN ${neighbor(true)} ELSE ${neighbor(false)} END
       WHERE b.block_type='paragraph' AND r.block_type='paragraph'
         AND (${question('b')}) != (${question('r')})`,
    ).all(JSON.stringify(blocks));
    return this.hydrate(
      rows.map((r) => 'block:' + r.id),
      input,
    );
  }

  /** Offsets count actual siblings, including barriers. Never skip over a
   * missing, filtered, empty or non-text block to reach another paragraph. */
  paragraphNeighbors(
    blocks: string[],
    input: RetrievalInput,
  ): Map<string, { hit: SearchHit; offset: number }[]> {
    const result = new Map<string, { hit: SearchHit; offset: number }[]>();
    if (!blocks.length || input.modality) return result;
    if (!this.db.isTransaction)
      return this.withSnapshot(() => this.paragraphNeighbors(blocks, input));
    const sibling = (after: boolean, skip: 0 | 1) => {
      const order = after ? 'ASC' : 'DESC';
      return `(SELECT CASE WHEN n.block_type='paragraph' THEN n.block_id END FROM blocks n WHERE n.page_id=b.page_id
        AND n.parent_block_id IS b.parent_block_id
        AND (n.position,n.block_id)${after ? '>' : '<'}(b.position,b.block_id)
        ORDER BY n.position ${order},n.block_id ${order} LIMIT 1 OFFSET ${skip})`;
    };
    const lookup = this.stmt(
      `SELECT b.block_id AS anchor,${sibling(false, 0)} AS prev,${sibling(false, 1)} AS prev2,
         ${sibling(true, 0)} AS next,${sibling(true, 1)} AS next2
       FROM json_each(?) ids CROSS JOIN blocks b ON b.block_id=ids.value
       WHERE b.block_type='paragraph'`,
    );
    // Bound each batch to one recall candidate pool. Hydration can remove
    // arbitrary IDs, so a row's array index never identifies its neighbor.
    const anchors = [...new Set(blocks)];
    for (let start = 0; start < anchors.length; start += 100) {
      const rows = lookup.all(JSON.stringify(anchors.slice(start, start + 100)));
      const ids = new Set<string>();
      for (const { anchor, prev, prev2, next, next2 } of rows) {
        ids.add('block:' + anchor);
        if (prev) ids.add('block:' + prev);
        if (prev && prev2) ids.add('block:' + prev2);
        if (next) ids.add('block:' + next);
        if (next && next2) ids.add('block:' + next2);
      }
      const visible = new Map<string, SearchHit>();
      for (const h of this.hydrate([...ids], input)) {
        // A clipped whitespace-only block can otherwise look non-empty.
        const body =
          h.excerpt.length > retrievalExcerptLength ? h.excerpt.replace(/^…|…$/gu, '') : h.excerpt;
        if (
          h.block_id &&
          h.chunk_id === 'block:' + h.block_id &&
          h.chunk_kind === 'text_block' &&
          h.block_type === 'paragraph' &&
          !h.modality &&
          !h.asset_id &&
          !h.external_media &&
          body.trim()
        )
          visible.set(h.block_id, h);
      }
      for (const row of rows) {
        const anchor = String(row.anchor);
        const main = visible.get(anchor);
        if (!main) continue;
        const near: { hit: SearchHit; offset: number }[] = [];
        for (const direction of [-1, 1]) {
          const path = direction < 0 ? [row.prev, row.prev2] : [row.next, row.next2];
          for (const [i, id] of path.entries()) {
            const hit = typeof id === 'string' && visible.get(id);
            if (!hit || hit.page_id !== main.page_id) break;
            near.push({ hit, offset: direction * (i + 1) });
          }
        }
        if (near.length)
          result.set(
            anchor,
            near.sort((a, b) => a.offset - b.offset),
          );
      }
    }
    return result;
  }

  /** Reopen a representative citation when a query reaches a page through a belief lineage. */
  representativeHits(pageIds: readonly string[], input: RetrievalInput): SearchHit[] {
    if (!pageIds.length) return [];
    const filter = filters(input);
    const rows = this.stmt(
      `SELECT (SELECT u.chunk_id FROM content_chunks u
      ${metadata} WHERE u.page_id=ids.value AND ${isCurrentChunk}${filter.sql}
      ORDER BY u.block_id IS NULL,u.asset_id IS NULL,b.position,u.chunk_index,u.chunk_id LIMIT 1) AS id
      FROM json_each(?) ids`,
    ).all(...filter.params, JSON.stringify(pageIds));
    return this.hydrate(
      rows.flatMap((row) => (row.id ? [String(row.id)] : [])),
      input,
    );
  }
  /** Walk supersession in both directions but never traverse a hidden or future page. */
  memoryLineage(seeds: readonly string[], filter: MemoryFilter) {
    if (!seeds.length) return [];
    const where = memoryWhere({ ...filter, include_history: true });
    // Anchor each step at the discovered page. Use both edge indexes and
    // recheck membership on each endpoint. Scanning all visible pages for
    // every edge makes a single obsolete name expensive on a large index.
    const rows = this.stmt(
      `WITH RECURSIVE
      visible(id,scope) AS NOT MATERIALIZED (SELECT s.page_id,s.scope FROM sources s CROSS JOIN active_data_sources d USING(data_source_id)
        WHERE s.status='active'${where.sql}),
      chain(id,scope) AS (
        SELECT v.id,v.scope FROM json_each(?) ids CROSS JOIN visible v ON v.id=ids.value
        UNION SELECT member.id,member.scope FROM chain CROSS JOIN knowledge_edges e
          ON e.edge_type='supersedes' AND (e.from_page_id=chain.id OR e.to_page_id=chain.id)
          CROSS JOIN visible member ON member.id=CASE WHEN e.from_page_id=chain.id THEN e.to_page_id ELSE e.from_page_id END
            AND member.scope=chain.scope
        LIMIT 513)
      SELECT DISTINCT e.from_page_id,e.to_page_id FROM chain a
        CROSS JOIN knowledge_edges e INDEXED BY edges_from ON e.from_page_id=a.id
        CROSS JOIN visible b ON b.id=e.to_page_id AND b.scope=a.scope
        WHERE e.edge_type='supersedes' ORDER BY e.from_page_id,e.to_page_id LIMIT 257`,
    ).all(...where.params, JSON.stringify(seeds));
    return rows.map((row) => ({
      from_page_id: String(row.from_page_id),
      to_page_id: String(row.to_page_id),
      edge_type: 'supersedes' as const,
    }));
  }
  /** Bounded samples across chunk types give page comparison access to media as well as native text. */
  pageSamples(
    pageId: string,
    limit = 8,
    scope: Pick<SearchInput, 'scope' | 'data_source_id'> = {},
  ): string[] {
    const filter = filters({ query: '', ...scope });
    const rows = this.stmt(
      `SELECT substr(u.content_text,1,1200) AS sample
      FROM content_chunks u ${active} LEFT JOIN blocks b ON b.block_id=u.block_id
      WHERE u.page_id=? AND u.content_text<>'' AND ${isCurrentChunk}${filter.sql}
      ORDER BY row_number() OVER (PARTITION BY u.chunk_kind ORDER BY u.block_id IS NOT NULL,b.position,u.block_id,u.chunk_index),
      u.block_id IS NOT NULL,u.asset_id IS NULL,b.position,u.block_id,u.chunk_index LIMIT ?`,
    ).all(normalizeId(pageId), ...filter.params, Math.min(32, Math.max(1, limit)));
    return rows.map((row) => String(row.sample));
  }
  graphSignals(candidates: readonly string[], seeds: readonly string[]) {
    const signals = new Map<string, { inbound: number; seedNeighbors: number }>();
    if (!candidates.length) return signals;
    const rows = this.stmt(
      `WITH candidates AS (SELECT value id FROM json_each(?)), seeds AS (SELECT value id FROM json_each(?)),
      incident(page,peer,incoming) AS (
        SELECT e.to_page_id,e.from_page_id,1 FROM knowledge_edges e JOIN candidates c ON c.id=e.to_page_id
        UNION ALL SELECT e.from_page_id,e.to_page_id,0 FROM knowledge_edges e JOIN candidates c ON c.id=e.from_page_id
      )
      SELECT i.page,count(DISTINCT CASE WHEN i.incoming THEN i.peer END) AS inbound,
      count(DISTINCT CASE WHEN i.peer IN (SELECT id FROM seeds) THEN i.peer END) AS proximity
      FROM incident i JOIN sources a ON a.page_id=i.page AND a.status='active' JOIN active_data_sources da ON da.data_source_id=a.data_source_id
      JOIN sources b ON b.page_id=i.peer AND b.status='active' JOIN active_data_sources dbb ON dbb.data_source_id=b.data_source_id
      WHERE i.page<>i.peer GROUP BY i.page`,
    ).all(JSON.stringify(candidates), JSON.stringify(seeds));
    for (const row of rows)
      signals.set(String(row.page), {
        inbound: Number(row.inbound),
        seedNeighbors: Number(row.proximity),
      });
    return signals;
  }
}
