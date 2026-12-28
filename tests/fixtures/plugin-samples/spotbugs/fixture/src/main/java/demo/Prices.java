package demo;

public final class Prices {
  private Prices() {}

  public static int discounted(int price, int percent) {
    return price - price * percent / 100;
  }
}
