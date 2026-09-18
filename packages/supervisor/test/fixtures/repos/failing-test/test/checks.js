const assert = require("node:assert/strict");
const test = require("node:test");
const { total } = require("../src/cart.js");

test("adds up the items", () => {
  assert.equal(total([{ price: 2 }, { price: 3 }]), 5);
});

test("takes the discount off once", () => {
  assert.equal(total([{ price: 10 }], 0.1), 9);
});
