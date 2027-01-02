const test = require('node:test');
const assert = require('node:assert');
const { subtotal, withTax } = require('../src/prices');

test('subtotal adds price times quantity', () => {
  assert.strictEqual(subtotal([{ price: 2, quantity: 3 }, { price: 1, quantity: 4 }]), 10);
});

test('withTax rounds to cents', () => {
  assert.strictEqual(withTax(10, 0.2), 12);
});
