import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalHash } from '../dist/domain/types.js';
import { createFocusLocator } from '../dist/storage/segmenter.js';
import { locateLinePreview, locateOverviewPreview } from '../dist/service/line-preview.js';

function locate(text, visible, terms = ['amber']) {
  return locateLinePreview(text, canonicalHash(visible), createFocusLocator(terms));
}

test('a short focused preview keeps literal ellipses inside the UTF-16 range', () => {
  const prefix = '🧭\nearly\t';
  const snippet = '…' + 'x'.repeat(20) + ' amber ' + 'y'.repeat(59) + '…';
  const text = prefix + snippet + ' tail';
  assert.deepEqual(locate(text, '…' + snippet + '…'), {
    start: prefix.length,
    end: prefix.length + snippet.length,
  });
  assert.equal(locate(text, snippet), undefined);
  assert.equal(locate(text, '[text] …' + snippet + '…'), undefined);
});

test('a dated crop and either or both completed edges map to the original lines', () => {
  const prefix = 'Earlier entry.\n'.repeat(55);
  const first = 'Start:\t' + 'x'.repeat(30) + ' amber';
  const second = 'y'.repeat(32) + ' district.';
  const text = prefix + first + '\n' + second + '\nLater entry.'.repeat(60);
  const left = prefix.length;
  const right = left + first.length + 1 + second.length;
  const start = left + first.length - 13;
  const end = left + first.length + 1 + 18;
  assert.deepEqual(locate(text, '…' + 'x'.repeat(7) + ' amber ' + 'y'.repeat(18) + '…'), {
    start,
    end,
  });
  for (const [a, b] of [
    [left, right],
    [left, end],
    [start, right],
  ]) {
    assert.deepEqual(locate(text, '…' + text.slice(a, b) + '…'), { start: a, end: b });
  }
});

test('wide previews use the 24 and 12 unit cuts, even within a long overview', () => {
  const prefix = '行\n'.repeat(100) + '云'.repeat(48);
  const text = prefix + ' amber ' + '雨'.repeat(60) + '\n末'.repeat(100);
  for (const [left, right] of [
    [5, 12],
    [2, 3],
  ]) {
    const visible = '…' + '云'.repeat(left) + ' amber ' + '雨'.repeat(right) + '…';
    assert.deepEqual(locate(text, visible), {
      start: prefix.length - left,
      end: prefix.length + 7 + right,
    });
  }
});

test('SQL prefixes count code points in the sample before flattening or header cuts', () => {
  const narrow = 'amber\n🧭' + 'x'.repeat(95) + '雨'.repeat(500);
  assert.deepEqual(locate(narrow, 'amber 🧭' + 'x'.repeat(81)), { start: 0, end: 89 });
  assert.deepEqual(locate(narrow, 'amber 🧭' + 'x'.repeat(24) + '…'), { start: 0, end: 32 });
  const wide = 'amber\n🧭' + '云'.repeat(90);
  assert.deepEqual(locate(wide, 'amber 🧭' + '云'.repeat(17)), { start: 0, end: 25 });
});

test('focus can select a later duplicate, but conflicting cached and focused ranges are skipped', () => {
  // Both surrogate pairs straddle the 88-unit cut, leaving 86 original units.
  const middle = 'x'.repeat(20) + ' amber ' + 'y'.repeat(59);
  const visible = '…' + middle + '…';
  const prefix = visible + '\n' + 'z'.repeat(700) + '\n🧭';
  const text = prefix + middle + '🧭\n' + 'z'.repeat(65) + ' opal';
  const terms = ['amber', 'opal'];
  assert.deepEqual(locate('a' + text, visible, terms), {
    start: 1 + prefix.length,
    end: 1 + prefix.length + middle.length,
  });
  assert.equal(locate(text, visible, terms), undefined);
});

test('trimmed or out-of-domain originals cannot supply coordinates', () => {
  assert.equal(locate(' amber\nnotes', 'amber notes'), undefined);
  assert.equal(locate('x'.repeat(92) + ' amber \n', '…' + 'x'.repeat(80) + ' amber'), undefined);
  const head = 'amber' + 'x'.repeat(83);
  for (const tail of ['', '\n\r', '\n\0', '\n\ud800', '\n\udfff', '\n' + 'x'.repeat(8104)]) {
    assert.equal(locate(head + tail, head), undefined);
  }
});

function overview(text, visible, terms = ['amber']) {
  return locateOverviewPreview(text, canonicalHash(visible), createFocusLocator(terms));
}

test('L1 SQL preserves line breaks and uses the leading sample to measure code point width', () => {
  const opening = 'Jo:\tamber\nKai: 🛶';
  const display = opening.replace('\t', ' ');
  for (const [width, fill, tail] of [
    [620, 'x', '雨'.repeat(900)],
    [158, '雨', '雨'.repeat(500) + 'x'.repeat(1800)],
  ]) {
    const padding = fill.repeat(width - [...opening].length);
    const text = opening + padding + tail;
    const visible = display + padding;
    assert.deepEqual(overview(text, visible), { start: 0, end: width + 1 });
    assert.equal(overview(text, visible.replace('\n', ' ')), undefined);
    assert.equal(overview(text, 'Heading\n' + visible), undefined);
    assert.equal(overview(text, visible + '\n#block'), undefined);
    assert.equal(overview(text, visible + '…'), undefined);
  }
});

test('L1 focus keeps literal ellipses inside a nested cut and replaces tabs only in display', () => {
  const prefix = 'Kai: 🛶\n';
  const body = '…' + 'x'.repeat(153) + ' amber\t' + 'y'.repeat(458) + '…';
  const text = prefix + body + '\nSky: later';
  assert.equal(body.length, 620);
  const visible = '…' + body.replace('\t', ' ') + '…';
  assert.deepEqual(overview(text, visible), { start: prefix.length, end: prefix.length + 620 });
  assert.equal(overview(text, visible, ['absent']), undefined);
  assert.equal(overview(text, visible.slice(1, -1)), undefined);
});

test('L1 focus can clip a paragraph of fewer than 158 code points', () => {
  const text = 'Kai: \n' + '雨'.repeat(116) + '🛶'.repeat(16) + ' amber';
  assert.ok([...text].length < 158 && text.length > 158);
  const start = text.length - 158;
  assert.deepEqual(overview(text, '…' + text.slice(start)), { start, end: text.length });
  assert.equal(overview(text, text), undefined);
  // The same literal ellipsis could also be the generated leading mark.
  const duplicate = '…' + text.slice(start);
  assert.equal(overview(duplicate, duplicate), undefined);
});

test('L1 dialogue skips identical digests with conflicting cached and focused ranges', () => {
  // Both surrogate pairs straddle the focus cut. Only the second phrase has
  // a literal space in the source, but the cached rendering converts its tab.
  const middle = 'x'.repeat(153) + ' amber ' + 'y'.repeat(458);
  const visible = '…' + middle + '…';
  const prefix = visible.replace('amber ', 'amber\t') + '\n🛶';
  const text = prefix + middle + '🛶\n';
  const terms = ['amber yyy'];
  assert.equal(visible.length, 620);
  assert.deepEqual(overview('z' + text, visible, terms), {
    start: 1 + prefix.length,
    end: 1 + prefix.length + middle.length,
  });
  assert.equal(overview(text, visible, terms), undefined);
});

test('L1 dialogue requires a stable clipped multiline source', () => {
  const head = 'x'.repeat(620);
  for (const tail of ['', 'a', '\n\r', '\n\0', '\n\ud800', '\n\udfff', '\n' + 'x'.repeat(7572)]) {
    assert.equal(overview(head + tail, head), undefined);
  }
  assert.equal(overview(' ' + head + '\n', head.slice(1)), undefined);
  assert.equal(overview(head.slice(1) + '\t\n', head.slice(1)), undefined);
  const text = head + ' amber\n';
  assert.equal(overview(text, '…' + text.slice(-620).trim()), undefined);
});
