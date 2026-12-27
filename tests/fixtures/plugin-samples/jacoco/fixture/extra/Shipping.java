package demo;

public final class Shipping {
  private Shipping() {}

  public static int cost(int weightKg, boolean express) {
    int base = weightKg <= 1 ? 5 : 5 + (weightKg - 1) * 2;
    if (express) {
      base = base * 2;
    }
    if (base > 100) {
      base = 100;
    }
    return base;
  }
}
