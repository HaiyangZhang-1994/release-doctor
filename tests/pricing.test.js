import { test } from 'node:test';
import assert from 'node:assert/strict';

// Every pricing.js the project ships: the seed versions and the replay model's patches.
const files = ['versions/v1', 'versions/v2', 'fixtures/llm/attempt-1', 'fixtures/llm/attempt-2'];

// Names every object inherits. As coupon codes they must be ignored like any unknown coupon,
// not looked up on Object.prototype ('constructor' used to make the discount equal the subtotal).
const inherited = ['constructor', 'toString', 'valueOf', 'hasOwnProperty', '__proto__'];

for (const file of files) {
  const { quote } = await import(new URL(`../${file}/pricing.js`, import.meta.url));
  test(`${file}: inherited names are not coupons`, () => {
    const cart = [{ sku: 'TEE', priceCents: 1500, qty: 2 }];
    const plain = quote(cart);
    for (const code of inherited) {
      assert.deepEqual(quote(cart, code), plain, `coupon ${code}`);
    }
  });
}
