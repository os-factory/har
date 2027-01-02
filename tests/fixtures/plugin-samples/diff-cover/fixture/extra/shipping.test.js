const test = require('node:test');
const assert = require('node:assert');
const { shipping } = require('../src/prices');

test('shipping is free from 50', () => {
  assert.strictEqual(shipping(50), 0);
});

test('shipping below 50 costs 5 plus 1 per started 10', () => {
  assert.strictEqual(shipping(12), 7);
});
