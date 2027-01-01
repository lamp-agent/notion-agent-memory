import { constants, copyFileSync, mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { currentSchema } from './schema.js';
import { ensureSourceScope } from './source-scope.js';

const errors = {
  missing_cache: 'No cache. Sync the selected primary source first.',
  unavailable_cache: 'Check local file access and temporary storage.',
  busy_cache:
    'The cache changed or needs recovery. Pause writers and retry after a clean shutdown.',
  incompatible_cache: 'Use the matching application and schema. No migration was attempted.',
  damaged_cache: 'Keep the original cache and receipts. Check a verified backup before recovery.',
} as const;

export function unchecked<T extends string>(status: T, advice: string) {
  return { ok: false, status, advice, checked: 0, items: [] } as const;
}

function files(path: string) {
  return ['', '-wal', '-journal'].map((suffix) => {
    const s = statSync(path + suffix, { bigint: true, throwIfNoEntry: false });
    if (!s) return;
    if (!s.isFile()) throw new Error('Expected a regular cache');
    return { size: s.size, stamp: [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join('/') };
  });
}

/** SQLite can create -shm/-wal even on a read-only handle. For a quiescent
 * file use immutable mode. If committed pages may be in a WAL, read a private
 * copy including that WAL instead. Discard results on a concurrent change. */
export function offlineSnapshot<T>(
  requested: string,
  read: (db: DatabaseSync) => T,
  sources?: readonly [string, ...string[]],
) {
  let temp: string | undefined;
  let db: DatabaseSync | undefined;
  let failure: keyof typeof errors = 'unavailable_cache';
  const fail = (status: keyof typeof errors) => unchecked(status, errors[status]);
  try {
    if (!statSync(requested, { throwIfNoEntry: false })) return fail('missing_cache');
    // SQLite locates journals beside the real database, not its symlink.
    const path = realpathSync.native(requested);
    const before = files(path);
    if (!before[0]) return fail('missing_cache');
    if (before[2]?.size) return fail('busy_cache');
    const changed = () =>
      realpathSync.native(requested) !== path ||
      files(path).some((s, i) => s?.stamp !== before[i]?.stamp);
    let input = pathToFileURL(path).href + '?immutable=1';
    if (before[1]?.size) {
      temp = mkdtempSync(join(tmpdir(), 'notion-memory-inspect-'));
      input = join(temp, 'snapshot.sqlite');
      for (const suffix of ['', '-wal'])
        copyFileSync(
          path + suffix,
          input + suffix,
          constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE,
        );
      if (changed()) return fail('busy_cache');
    }
    db = new DatabaseSync(input, { readOnly: true });
    failure = 'damaged_cache';
    db.exec('PRAGMA trusted_schema=OFF');
    if (sources) {
      // Restrict the shared reader queries to this profile. Only TEMP is
      // writable, on this connection and before handing it to the reader.
      db.exec('PRAGMA temp_store=MEMORY');
      ensureSourceScope(db);
      const select = db.prepare('INSERT INTO temp.connection_source_ids VALUES(?)');
      for (const source of sources) select.run(source);
    }
    db.exec('PRAGMA query_only=ON; BEGIN');
    if (!currentSchema(db)) return fail('incompatible_cache');
    const result = read(db);
    return changed() ? fail('busy_cache') : result;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return fail(code === 'EACCES' || code === 'EPERM' ? 'unavailable_cache' : failure);
  } finally {
    try {
      db?.close();
    } finally {
      if (temp) rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}
