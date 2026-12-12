import test from 'node:test';
import assert from 'node:assert/strict';
import { aliasCue } from '../dist/search/alias-cues.js';
const choose = (...notes) =>
  aliasCue(
    'Where can I collect the display boards?',
    notes.map((text, i) => ({ text, id: String(i) })),
  );

test('competing names have no tie breaker and a confirmed rename can supersede one', () => {
  const a = 'The boards are labelled Copper.',
    b = 'The boards are labelled Olive.';
  for (const notes of [
    [a, b],
    [b, a],
  ])
    assert.equal(choose(...notes), undefined);
  assert.equal(choose(a, 'The display was renamed to Redwood.').find, 'Redwood');
  assert.equal(choose('The display was renamed to Redwood.', a).find, 'Redwood');
  assert.equal(choose(a, 'Copper was retired.'), undefined);
  assert.equal(choose('用的代号是银杏。', '银杏已停用。'), undefined);
  assert.equal(choose('原来叫石榴，改名为白杨。').find, '白杨');
});

test('a renaming expression retains only its new literal including real punctuation', () => {
  for (const [text, find] of [
    ['The crew renamed it Golden Orchard.', 'Golden Orchard'],
    ['It was renamed from Old Bell to Night Fox.', 'Night Fox'],
    ['The artist calls it “l’été bleu”.', 'l’été bleu'],
    ['Store it under the label “red and blue”.', 'red and blue'],
    ['我们管它叫小雨。', '小雨'],
    ['外墙录音，大家叫它小雨。', '小雨'],
    ['新的代号是「Q-92」。', 'Q-92'],
    ['收据上标着 A-17。', 'A-17'],
  ])
    assert.deepEqual(choose(text), { id: '0', find, anchor_quote: text }, text);
});

test('no telephone calls, unresolved choices, negations or conditional suggestions', () => {
  for (const text of [
    'I called Peter.',
    'We called Alex on Thursday.',
    'Do we call it Rowan?',
    'The boards may be named Finch.',
    'It was not renamed from Slate to Elm.',
    'We could have named it Thorn.',
    'It was named Cedar or Oak.',
    '如果可以，就叫青松。',
    '它从未叫过蓝天。',
    '代号是银杏或白帆。',
    '建议代号是青松。',
    '代号是「青松」，已作废。',
    '备选方案，叫它小雨。',
    '名字是待定。',
    '我叫小雨。',
  ])
    assert.equal(choose(text), undefined, text);
});

test('a quotation has to remain intact on one visible note', () => {
  assert.equal(choose('The new name is “Copper', 'Beech”.'), undefined);
  assert.equal(choose('名字是“绿叶。'), undefined);
  assert.equal(choose('代号是“银杏”。', '代号是“银杏”。').find, '银杏');
  assert.equal(
    choose('Our display, Lantern Gale, is ready.', 'It was named Riverbank.').find,
    'Riverbank',
  );
  assert.equal(choose('The new name is “Display Boards”.'), undefined);
  assert.equal(choose('代号是银杏。'.repeat(100)), undefined);
});

test('an explicit withdrawal elsewhere in the group applies to the whole name only', () => {
  const lead = 'The boards were labelled Oak.';
  assert.equal(choose(lead, 'We retired Oak.'), undefined);
  assert.equal(choose(lead, 'We retired Oakley.').find, 'Oak');
  assert.equal(choose(lead, 'We never retired Oak.').find, 'Oak');
  assert.equal(choose('代号是秋叶。', '这次停用秋叶。'), undefined);
  assert.equal(choose('代号是秋叶。', '提议停用秋叶。').find, '秋叶');
});

test('another paragraph must establish a connection to the subject before it can supply a name', () => {
  const first = 'The boards need a custom bracket.';
  assert.equal(choose(first, 'The show boat was renamed to Tuscan Rose.'), undefined);
  assert.equal(choose(first, 'I filed the bracket under Larch.').find, 'Larch');
  assert.equal(choose('这段录音存成云朵。', '配了海鸥的叫声很好听。').find, '云朵');
});
