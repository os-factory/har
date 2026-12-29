package demo;

public final class Names {
  private Names() {}

  public static int length(String name) {
    if (name == null) {
      return name.length();
    }
    return 0;
  }
}
