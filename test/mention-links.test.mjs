import assert from 'node:assert/strict';
import test from 'node:test';
import { mentionScore, mentionTopics } from '../dist/search/mention-rank.js';

function rank(question, phrase, quote) {
  // The SQL function receives JSON and compiles it once per set of topics.
  const score = mentionScore(JSON.parse(JSON.stringify(mentionTopics(question, phrase, quote))));
  return (plain, displayed = plain) => score(plain, displayed);
}

test('omitting the quote preserves the array API, scores and plural matching', () => {
  const question = 'Which Cobalt garden reservations?';
  assert.deepEqual(mentionTopics(question, 'Cobalt'), ['garden', 'reservations']);
  assert.deepEqual(mentionTopics(question, 'Cobalt', undefined), mentionTopics(question, 'Cobalt'));
  const score = rank(question, 'Cobalt');
  assert.equal(score('Cobalt gardens and a reservation.'), 2);
  assert.equal(score('Cobalt', 'Cobalt garden reservation'), 0);
});

test('the anchor supplies a new link without voting again for the query or the phrase', () => {
  const score = rank('Which Juniper parcels?', 'Juniper', 'Juniper parcel with a plum seal.');
  assert.equal(score('Juniper'), 0);
  assert.equal(score('Juniper parcels'), 1);
  assert.ok(score('Juniper plum') > score('Juniper parcels'));
  assert.equal(score('Juniper seal seals'), score('Juniper seal'));
  assert.equal(score('Juniper seals'), score('Juniper seal'));
});

test('names and codes require complete matches in both representations', () => {
  const score = rank(undefined, '银杉', '银杉交给Li，登记号是Ｑ８６。');
  assert.ok(score('银杉 Li') > 0);
  assert.ok(score('银杉Q86', '银杉**Ｑ８６**') > 0);
  assert.equal(score('银杉 Lisa Q860'), 0);
  assert.equal(score('银杉 Li', '银杉 Q86'), 0);
  assert.equal(score('银杉', '[银杉](https://host/Q86)'), 0);
  assert.equal(score('银杉Q86', '银杉'), 0);
});

test('a letter needs its own nearby designator in English and Chinese', () => {
  const score = rank(undefined, 'Mica', 'Mica B wing, F组。');
  assert.ok(score('Mica B wing') > score('Mica D wing'));
  assert.ok(score('Mica F组') > score('Mica G组'));
  assert.equal(score('Mica B F 组'), 0);
  assert.equal(score('Mica AB wing'), score('Mica D wing'));
  assert.equal(score('Mica F组', 'Mica G组'), 0);
});

test('only contiguous Han terms in the note link the later paragraph', () => {
  const score = rank('古渡需要哪种工具？', '古渡', '古渡，冷萃壶。');
  assert.ok(score('古渡冷萃壶') > 0);
  assert.equal(score('古渡冷，萃，壶'), 0);
  assert.equal(score('古渡冷萃壶', '古渡冷，萃，壶'), 0);
});

test('labels, conversational filler and isolated letters are not link evidence', () => {
  const score = rank(undefined, 'Mica', 'Morgan: Mica, yeah thanks. A, X, Z. Theo.');
  assert.equal(score('Mica Morgan A X Z yeah thanks'), 0);
  assert.equal(score('Theo: Mica'), 0);
  assert.ok(score('Mica Theo') > 0);
});

test('an inflection must match on both sides and repeated cues vote once', () => {
  const score = rank(undefined, 'Mica', 'Mica pin pins pin');
  assert.equal(score('Mica pin', 'Mica pins'), 0);
  assert.ok(score('Mica pins') > 0);
  assert.equal(score('Mica pin pins'), score('Mica pin'));
});

test('a long anchor has separate finite budgets for prose and codes', () => {
  const words =
    'amber canvas lantern castle bicycle grass crimson pumpkin path autumn bottle coast bread stone chairs copper bridge paper rivers';
  const codes = Array.from({ length: 40 }, (_, i) => 'N' + i);
  const topics = mentionTopics('Delta hall', 'Delta', words + ' ' + codes.join(' '));
  assert.deepEqual(topics.question, ['hall']);
  assert.ok(topics.anchor.length > 0 && topics.anchor.length <= 16);
  assert.ok(topics.identifiers.includes('n0') && topics.identifiers.length <= 8);
  assert.ok(topics.anchor.every((word) => !/\d/u.test(word)));
  const unique = new Set([...topics.anchor, ...topics.identifiers]);
  assert.equal(unique.size, topics.anchor.length + topics.identifiers.length);
});

test('compound codes are exact and an explicit designator is not a new link', () => {
  const score = rank('Mica C wing', 'Mica', 'Mica C wing uses REF-19.');
  assert.equal(score('Mica C wing'), 1);
  assert.equal(score('Mica REF-190'), 0);
  assert.ok(score('Mica REF-19') > 0);
});
