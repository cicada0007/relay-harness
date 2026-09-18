// Totals a cart. The discount is taken off twice, which the second check catches.
function total(items, discount = 0) {
  const sum = items.reduce((running, item) => running + item.price, 0);
  return sum * (1 - discount) * (1 - discount);
}

module.exports = { total };
