import { DecisionWindow } from './decision-window.js';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { fullChunkText, isCurrentChunk, isExternalMediaChunk } from './content-chunks.js';
import type { TrustTier } from '../security/memory-trust.js';
import { canonicalHash, type Block } from '../domain/types.js';
import {
  occurrenceColumn,
  occurrenceMaxLength,
  sourceOccurrence,
} from '../notion/memory-properties.js';

// Snapshot summaries use native SQLite expressions. Independent connections can
// import or repair chunks without registering JavaScript functions.
function summaryPrefix(column: string, ascii: number, wide: number, multiline = false) {
  const sample = `substr(${column},1,${ascii})`;
  const clipped = `substr(${column},1,CASE WHEN length(CAST(${sample} AS BLOB))>
    length(${sample})*1.6 THEN ${wide} ELSE ${ascii} END)`;
  if (multiline) return `trim(replace(replace(${clipped},char(13),''),char(9),' '))`;
  return `trim(replace(replace(replace(${clipped},char(10),' '),char(13),' '),char(9),' '))`;
}

const badge = `'[' || CASE chunk_kind WHEN 'text_block' THEN 'text' WHEN 'image_vlm' THEN 'image'
  WHEN 'audio_segment' THEN 'audio' WHEN 'video_segment' THEN 'video' ELSE 'pdf' END ||
  CASE WHEN start_ms IS NOT NULL THEN ' ' || start_ms || '–' || end_ms || ' ms'
       WHEN page_number IS NOT NULL THEN ' p.' || page_number ELSE '' END || '] '`;
const chunkSummary = `l0_abstract=${badge} || ${summaryPrefix('content_text', 88, 24)},
  l1_overview=${badge} || coalesce(substr(json_extract(heading_path,'$[#-1]'),1,64) || char(10),'')
    || ${summaryPrefix('content_text', 620, 158, true)}
    || CASE WHEN block_id IS NOT NULL THEN char(10) || '#' || block_id ELSE '' END`;
const sourceBadge = `'[' || kind || coalesce(' ' || (SELECT group_concat(modality,'+')
  FROM (SELECT DISTINCT modality FROM media_assets WHERE page_id=sources.page_id ORDER BY modality)),'')
  || coalesce(' ' || date(occurred_at),'') || '] '`;
const sourceHeading = `${sourceBadge} || ${summaryPrefix('title', 126, 40)}`;
const sourceSummary = `l0_abstract=${sourceBadge} || ${summaryPrefix('title', 88, 24)},
  l1_overview=${sourceHeading}`;

export function migrateDisclosure(db: DatabaseSync): void {
  for (const table of ['sources', 'content_chunks']) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN l0_abstract TEXT NOT NULL DEFAULT '';
      ALTER TABLE ${table} ADD COLUMN l1_overview TEXT NOT NULL DEFAULT '';`);
  }
  db.exec(`UPDATE content_chunks SET ${chunkSummary};
    UPDATE sources SET ${sourceSummary};
    CREATE TRIGGER disclosure_chunk_insert AFTER INSERT ON content_chunks BEGIN
      UPDATE content_chunks SET ${chunkSummary} WHERE chunk_id=NEW.chunk_id; END;
    CREATE TRIGGER disclosure_chunk_update AFTER UPDATE OF content_text,heading_path,chunk_kind,start_ms,end_ms,page_number,block_id ON content_chunks
      WHEN (OLD.content_text,OLD.heading_path,OLD.chunk_kind,OLD.start_ms,OLD.end_ms,OLD.page_number,OLD.block_id)
      IS NOT (NEW.content_text,NEW.heading_path,NEW.chunk_kind,NEW.start_ms,NEW.end_ms,NEW.page_number,NEW.block_id)
      BEGIN UPDATE content_chunks SET ${chunkSummary} WHERE chunk_id=NEW.chunk_id; END;
    CREATE TRIGGER disclosure_source_insert AFTER INSERT ON sources BEGIN
      UPDATE sources SET ${sourceSummary} WHERE page_id=NEW.page_id; END;
    CREATE TRIGGER disclosure_source_update AFTER UPDATE OF title,kind,occurred_at ON sources
      WHEN (OLD.title,OLD.kind,OLD.occurred_at) IS NOT (NEW.title,NEW.kind,NEW.occurred_at) BEGIN
      UPDATE sources SET ${sourceSummary} || CASE WHEN instr(l1_overview,char(10))>0
        THEN substr(l1_overview,instr(l1_overview,char(10))) ELSE '' END WHERE page_id=NEW.page_id; END;`);
  const store = new DisclosureStore(db);
  for (const row of db.prepare('SELECT DISTINCT page_id FROM blocks').iterate())
    store.refreshPage(String(row.page_id));
}

export interface DisclosureRow {
  chunk_id: string;
  trust_tier: TrustTier;
  external_media: number;
  badge: string;
  l0_abstract: string;
  l1_overview: string;
}

export class DisclosureStore {
  private readonly statements = new Map<string, StatementSync>();
  constructor(
    private readonly db: DatabaseSync,
    private readonly pageBlocks?: (id: string) => Block[],
  ) {}

  private decisions?: DecisionWindow;
  get decisionWindow() {
    return (this.decisions ??= new DecisionWindow(this.db));
  }

  private stmt(sql: string) {
    let statement = this.statements.get(sql);
    if (!statement) {
      statement = this.db.prepare(sql);
      this.statements.set(sql, statement);
    }
    return statement;
  }

  /** Only for an already visible page in the caller's snapshot. Match the
   * native date column as in memoryColumns, counting even an empty duplicate.
   * Only bounded scalar values from the selected page cross into JavaScript. */
  sourceOccurrence(pageId: string): string | undefined {
    const matches = this.stmt(
      `SELECT s.occurred_at,
        CASE WHEN length(CAST(p.value->>'$.date.start' AS BLOB))<=?
          THEN p.value->>'$.date.start' END AS start
       FROM sources s JOIN active_data_sources d USING(data_source_id)
       CROSS JOIN json_each(CASE WHEN json_valid(s.raw_properties_json) THEN s.raw_properties_json END) p
       WHERE s.page_id=? AND s.status='active' AND d.enabled=1
         AND length(CAST(s.occurred_at AS BLOB))<=?
         AND p.key=? COLLATE NOCASE
         AND CASE WHEN p.type='object' THEN p.value->>'$.type' END='date'
       LIMIT 2`,
    ).all(occurrenceMaxLength, pageId, occurrenceMaxLength, occurrenceColumn);
    if (matches.length === 1) return sourceOccurrence(matches[0]!.start, matches[0]!.occurred_at);
  }

  /** Structural hint only. No body is returned for a header or overview. */
  hasRenderedParagraph(id: string): boolean {
    return !!this.stmt(
      `SELECT 1 FROM blocks WHERE page_id=? AND block_type='paragraph'
         AND markdown_fragment<>plain_text LIMIT 1`,
    ).get(id);
  }

  /** Call only for already visible pages in the caller's read snapshot.
   * A moved block can bump the local revision without changing the Notion
   * edit time. Media processing can change text without a page sync. */
  sourceEdition(
    id: string,
    occurrences?: Map<string, string | undefined>,
    rendered?: Map<string, boolean>,
  ): string {
    const page = this.stmt(
      `SELECT s.page_id,s.data_source_id,s.scope,s.content_hash,s.last_edited_time,
        s.sync_revision,s.trust_tier,s.memory_tier,s.epistemic_status,s.confidence,
        s.valid_from,s.valid_until,s.superseded_by_page_id
       FROM sources s JOIN active_data_sources d USING(data_source_id)
       WHERE s.page_id=? AND s.status='active' AND d.enabled=1`,
    ).get(id);
    if (!page) throw new Error('Requested memory is unavailable in this scope');
    const media = this.stmt(
      `SELECT m.block_id,m.asset_id,m.modality,m.hosting_type,m.binding_version,
        m.blob_sha256,m.ai_revision,e.revision
       FROM media_assets m LEFT JOIN blob_ai_extractions e USING(blob_sha256)
       WHERE m.page_id=? ORDER BY m.block_id`,
    ).all(id);
    // A local correction can invalidate an explicit date without a sync.
    const occurrence = this.sourceOccurrence(id);
    occurrences?.set(id, occurrence);
    // Old pins for rendered paragraphs must not resume partway into the
    // new literal text. Re-pin conservatively on any rendered difference,
    // even a rich paragraph that will continue to use Markdown.
    const parts: unknown[] = occurrence === undefined ? [page, media] : [page, media, occurrence];
    const changed = this.hasRenderedParagraph(id);
    rendered?.set(id, changed);
    if (changed) parts.push('literal-paragraphs-v1');
    return canonicalHash(parts);
  }

  /** For an already visible native page or block, exclude generated Markdown
   * syntax and quotations assembled across different blocks. */
  containsQuote(pageId: string, blockId: string | null, text: string) {
    if (blockId)
      return !!this.stmt(
        'SELECT 1 FROM blocks WHERE block_id=? AND page_id=? AND instr(plain_text,?)>0',
      ).get(blockId, pageId, text);
    return !!this.stmt(
      'SELECT 1 FROM blocks WHERE page_id=? AND instr(plain_text,?)>0 LIMIT 1',
    ).get(pageId, text);
  }

  /** Page L1 samples only native author text. Extracted media always retains
   * its own citation and provenance and is disclosed from the matching chunk. */
  refreshPage(id: string) {
    const page = this.stmt(
      `SELECT ${sourceHeading} AS heading, ${sourceBadge} || ${summaryPrefix('title', 88, 24)} AS header
      FROM sources WHERE page_id=?`,
    ).get(id);
    if (!page) return;
    const parts = this.stmt(
      `SELECT ${summaryPrefix('plain_text', 154, 40)} AS sample, block_id FROM blocks
      WHERE page_id=? AND block_type IN ('paragraph','heading_1','heading_2','heading_3','code','quote','numbered_list_item','bulleted_list_item')
      AND trim(plain_text)<>'' ORDER BY parent_block_id IS NOT NULL,position,block_id LIMIT 3`,
    ).all(id);
    if (parts.length < 3)
      parts.push(
        ...this.stmt(
          `SELECT '[' || modality || ']' AS sample,block_id
      FROM media_assets WHERE page_id=? ORDER BY block_id LIMIT ?`,
        ).all(id, 3 - parts.length),
      );
    const overview = [page.heading, ...parts.map((p) => '- ' + p.sample + ' #' + p.block_id)].join(
      '\n',
    );
    this.stmt(
      'UPDATE sources SET l0_abstract=?,l1_overview=? WHERE page_id=? AND (l0_abstract,l1_overview) IS NOT (?,?)',
    ).run(page.header!, overview, id, page.header!, overview);
  }

  /** Only accepted hits from the ranking snapshot are passed here. Read full
   * text solely on request, and skip oversize candidates before allocation. */
  rows(ids: readonly string[]) {
    if (!ids.length) return new Map<string, DisclosureRow>();
    const rows = this.stmt(
      `SELECT u.chunk_id,s.trust_tier,
      ${isExternalMediaChunk} AS external_media,
      ${badge} AS badge,
      CASE WHEN u.block_id IS NULL THEN s.l0_abstract ELSE u.l0_abstract END AS l0_abstract,
      CASE WHEN u.block_id IS NULL THEN s.l1_overview ELSE u.l1_overview END AS l1_overview
      FROM json_each(?) ids JOIN content_chunks u ON u.chunk_id=ids.value
      JOIN sources s USING(page_id) JOIN active_data_sources d USING(data_source_id)
      LEFT JOIN media_assets m ON m.block_id=u.block_id
      WHERE s.status='active' AND d.enabled=1 AND ${isCurrentChunk}`,
    ).all(JSON.stringify(ids)) as unknown as DisclosureRow[];
    return new Map(rows.map((row) => [row.chunk_id, row]));
  }

  /** Read one already-authorized lexical hit at a time in the ranking snapshot.
   * Keep oversized documents on the bounded retrieval excerpt. */
  passage(id: string): string | null {
    const value = this.stmt(
      'SELECT content_text FROM content_chunks WHERE chunk_id=? AND length(CAST(content_text AS BLOB))<=1048576',
    ).get(id)?.content_text;
    return typeof value === 'string' ? value : null;
  }

  /** Called only for an already-authorized primary chunk in the same read snapshot. */
  full(
    hit: { page_id: string; block_id: string | null; chunk_id: string },
    maxBytes: number,
    render: (blocks: Block[]) => string,
  ): string | null {
    if (maxBytes < 1) return null;
    if (hit.block_id === null) {
      const sizes = this.stmt(
        `SELECT coalesce(sum(length(CAST(rich_metadata_json AS BLOB))
        +length(CAST(plain_text AS BLOB))+length(CAST(markdown_fragment AS BLOB))+256),0) AS bytes,
        coalesce(sum(min(length(CAST(markdown_fragment AS BLOB)),
          length(CAST(plain_text AS BLOB)))),0) AS body_bytes
        FROM blocks WHERE page_id=?`,
      ).get(hit.page_id)!;
      // Rich Notion JSON duplicates plain text and carries structural fields. Bound
      // that allocation separately. Either the original or the rendered body
      // may be smaller. Price the selected representation again below.
      if (
        Number(sizes.bytes) > 1024 * 1024 ||
        Number(sizes.body_bytes) > maxBytes ||
        !this.pageBlocks
      )
        return null;
      const blocks = this.pageBlocks(hit.page_id);
      if (blocks.length) {
        const body = render(blocks);
        return Buffer.byteLength(body) <= maxBytes ? body : null;
      }
    }
    const row = this.stmt(
      `SELECT CASE WHEN length(CAST(body AS BLOB))<=? THEN body END AS text FROM (
      SELECT ${fullChunkText} AS body FROM content_chunks u LEFT JOIN blocks b ON b.block_id=u.block_id
      LEFT JOIN media_assets m ON m.block_id=u.block_id WHERE u.chunk_id=?)`,
    ).get(maxBytes, hit.chunk_id);
    return typeof row?.text === 'string' ? row.text : null;
  }

  /** A bootstrap line combines native and extracted samples. When any sample
   * might come from outside, enclose the entire line in the same trust boundary. */
  untrustedBootstrap(pageId: string): boolean {
    const row = this.stmt(
      `SELECT s.trust_tier='external_untrusted' OR EXISTS(
      SELECT 1 FROM media_assets m WHERE m.page_id=s.page_id AND
      (m.hosting_type='external' OR length(m.transcript_or_ocr)>0 OR EXISTS (SELECT 1 FROM content_chunks u WHERE u.asset_id=m.asset_id)))
      AS external FROM sources s JOIN active_data_sources d USING(data_source_id)
      WHERE s.page_id=? AND s.status='active' AND d.enabled=1`,
    ).get(pageId);
    return !row || !!row.external;
  }
}
