function subtotal(items) {
  return items.reduce((sum, item) => sum + item.price * item.quantity, 0);
}

function withTax(amount, rate) {
  return Math.round(amount * (1 + rate) * 100) / 100;
}

module.exports = { subtotal, withTax };
