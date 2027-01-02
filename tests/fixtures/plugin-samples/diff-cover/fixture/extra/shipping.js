
function shipping(amount) {
  if (amount >= 50) {
    return 0;
  }
  const base = 5;
  const perTen = Math.ceil(amount / 10);
  return base + perTen;
}

module.exports.shipping = shipping;
