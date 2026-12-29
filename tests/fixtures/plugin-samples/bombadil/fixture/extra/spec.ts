// The shop's own property: the cart never holds fewer than zero items.
// Copied to bombadil/spec.ts by the sample that uses it.
import { always } from "@antithesishq/bombadil";
import { extract } from "@antithesishq/bombadil/browser";
export * from "@antithesishq/bombadil/browser/defaults";

const count = extract((state) => {
  const el = state.document.querySelector("#count");
  return el ? Number(el.textContent) : 0;
});

export const cartNeverNegative = always(() => count.current >= 0);
