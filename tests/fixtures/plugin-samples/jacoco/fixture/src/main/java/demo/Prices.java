package demo;

public final class Prices {
  private Prices() {}

  public static int discount(int price, int percent) {
    if (percent < 0 || percent > 100) {
      throw new IllegalArgumentException("percent must be 0-100");
    }
    return price - price * percent / 100;
  }
}
