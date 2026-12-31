import { sourceVersion } from './evidence.js';
import type { Mention } from './find-mentions.js';

// A plain expansion can reopen the whole selector with its default limit.
export const pagePinLimit = 8;

type Shared = Pick<Mention, 'text' | 'expand'> & { same_page_as: number };
export type LinkedPassage = Mention | Shared;
export type PackedPassage =
  LinkedPassage | { text: string; same_page_as: number; chunk_index: number };

// The caller already compared the full page metadata and created every
// single-block pin in the same snapshot, with the same filters. Keep the
// original pin for a restoration so clients can compare it to their source.
export function appendPagePin(
  packed: PackedPassage[],
  item: LinkedPassage,
  editions: ReadonlyMap<string, string>,
  restored: ReadonlySet<string>,
  fits?: () => boolean,
) {
  const index = 'same_page_as' in item ? item.same_page_as : -1;
  const owner = packed[index];
  const member = 'chunk_ids' in item.expand && item.expand.chunk_ids[0];
  let next: PackedPassage = item;
  if (owner && 'page_id' in owner && member && !restored.has(member)) {
    const pin = owner.expand;
    if (
      'chunk_ids' in pin &&
      pin.chunk_ids.length < pagePinLimit &&
      !restored.has(pin.chunk_ids[0]!)
    ) {
      const expand = { ...pin, chunk_ids: [...pin.chunk_ids, member] };
      const edition = editions.get(owner.page_id)!;
      packed[index] = {
        ...owner,
        expand: { ...expand, expected_version: sourceVersion(expand, [edition]) },
      };
      next = { text: item.text, same_page_as: index, chunk_index: pin.chunk_ids.length };
    }
  }
  packed.push(next);
  if (!fits || fits()) return true;
  // A rejected addition must not leave a larger or unrepresented selection.
  packed.pop();
  if (owner) packed[index] = owner;
  return false;
}
