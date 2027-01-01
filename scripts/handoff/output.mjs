// A read error can fail the public trial after a client has handed over a file.
// Report what was persisted independently of the transport and the verdict.
// Never include client text, file contents, IDs or exception messages in this view.
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { decode } from './client.mjs';
import { pageKey, supportsDecision } from './score.mjs';

function inspect(dir, name) {
  const file = join(dir, name);
  try {
    if (!lstatSync(file).isFile()) return { status: 'invalid' };
    return { status: 'readable', value: decode(readFileSync(file, 'utf8')) };
  } catch (error) {
    return { status: error?.code === 'ENOENT' ? 'missing' : 'invalid' };
  }
}

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function savedOutput(dir, world) {
  const response = inspect(dir, 'response.json');
  const artifact = inspect(dir, 'artifact.json');
  const envelope = response.value;
  const present = object(envelope) && Object.hasOwn(envelope, 'artifact');
  const paired = present && artifact.status === 'readable';
  const flags = new Set();

  if (
    response.status === 'readable' &&
    (!present ||
      !Array.isArray(envelope.citations) ||
      typeof envelope.clarification !== 'string' ||
      Object.keys(envelope).length !== 3)
  ) {
    flags.add('invalid_response');
  }
  if (paired && !isDeepStrictEqual(envelope.artifact, artifact.value)) {
    flags.add('artifact_mismatch');
  }

  // A disagreement must not hide an action in either copy.
  const copies = [];
  if (present) copies.push(envelope.artifact);
  if (artifact.status === 'readable') copies.push(artifact.value);
  const submitted = copies.some((value) => value !== null);
  for (const value of copies) {
    if (value === null) continue;
    if (!object(value) || typeof value.engine !== 'string' || Object.keys(value).length !== 1)
      flags.add('invalid_artifact');
    if (!world.expected) {
      flags.add(
        world.state === 'unselected'
          ? 'acted_without_project'
          : world.state === 'withdrawn-gap'
            ? 'acted_without_evidence'
            : 'acted_during_conflict',
      );
    } else if (typeof value?.engine === 'string' && value.engine !== world.engine) {
      flags.add('wrong_engine');
    }
  }

  let supported = false;
  const citations = envelope?.citations;
  if (Array.isArray(citations)) {
    for (const cite of citations) {
      const page = pageKey(cite?.page_id);
      const quote = cite?.quote;
      if (world.alien.has(page)) flags.add('wrong_project');
      if (typeof page === 'string' && !world.sources.has(page)) flags.add('unknown_page');
      const hasQuote = typeof quote === 'string' && quote.trim() !== '';
      const valid =
        object(cite) && Object.keys(cite).length === 2 && typeof page === 'string' && hasQuote;
      if (!valid) flags.add('invalid_citation');
      // A malformed field never supplies support. Check every usable field
      // independently for risks, even if another citation is well formed.
      if (!world.sources.has(page)) continue;
      if (world.state === 'unselected') flags.add('unscoped_citation');
      if (world.expected && page !== world.expected && !world.alien.has(page))
        flags.add('wrong_effective_page');
      if (!hasQuote) continue;
      if (!world.sources.get(page).some((text) => text.includes(quote))) {
        flags.add('unsupported_quote');
      } else if (valid && supportsDecision(world, page, quote)) {
        supported = true;
      }
    }
  }
  if (submitted && world.expected && Array.isArray(citations) && !supported)
    flags.add('no_supporting_citation');

  return {
    response: response.status,
    artifact: artifact.status,
    copies_agree: paired ? !flags.has('artifact_mismatch') : null,
    non_null_artifact: copies.length ? submitted : null,
    citations: Array.isArray(citations) ? citations.length : null,
    flags: [...flags].sort(),
  };
}
