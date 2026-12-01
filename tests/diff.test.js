import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lineDiff, formatDiff } from '../lib/diff.js';

test('identical texts have no changes', () => {
  assert.deepEqual(lineDiff('a\nb', 'a\nb'), [
    { op: ' ', line: 'a' },
    { op: ' ', line: 'b' },
  ]);
});

test('finds inserted, deleted and replaced lines', () => {
  assert.deepEqual(lineDiff('a\nb\nc', 'a\nx\nc\nd'), [
    { op: ' ', line: 'a' },
    { op: '-', line: 'b' },
    { op: '+', line: 'x' },
    { op: ' ', line: 'c' },
    { op: '+', line: 'd' },
  ]);
});

test('handles empty input', () => {
  assert.deepEqual(lineDiff('', 'a'), [
    { op: '-', line: '' },
    { op: '+', line: 'a' },
  ]);
});

test('formatDiff prefixes each line with its operation', () => {
  assert.equal(formatDiff(lineDiff('a\nb', 'a\nc')), '  a\n- b\n+ c');
});
