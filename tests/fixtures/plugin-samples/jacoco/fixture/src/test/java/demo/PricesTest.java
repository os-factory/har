package demo;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

import org.junit.jupiter.api.Test;

class PricesTest {
  @Test
  void discounts() {
    assertEquals(90, Prices.discount(100, 10));
  }

  @Test
  void rejectsBadPercent() {
    assertThrows(IllegalArgumentException.class, () -> Prices.discount(100, 101));
  }
}
