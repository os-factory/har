"""Price helpers for the shop."""


def subtotal(items):
    """Sum of price times quantity for each item."""
    return sum(item["price"] * item["qty"] for item in items)


def with_tax(amount, rate=0.2):
    """Amount with tax added, rounded to cents."""
    return round(amount * (1 + rate), 2)
