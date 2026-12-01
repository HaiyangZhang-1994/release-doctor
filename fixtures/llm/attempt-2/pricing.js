// Checkout pricing for the shop. All amounts are integer cents.
// v2: adds the WELCOME5 coupon and simplifies the calculation.
const FREE_SHIPPING_THRESHOLD = 4900;
const SHIPPING_FEE = 599;

const COUPONS = {
  SAVE10: (subtotal) => Math.round(subtotal * 0.1),
  WELCOME5: (subtotal) => Math.min(500, subtotal),
};

export function quote(items, couponCode) {
  for (const item of items) {
    if (!Number.isInteger(item.qty) || item.qty <= 0) {
      throw new RangeError(`invalid quantity for ${item.sku}: ${item.qty}`);
    }
  }
  const subtotal = items.reduce((sum, item) => sum + item.priceCents * item.qty, 0);
  const discount = Object.hasOwn(COUPONS, couponCode) ? COUPONS[couponCode](subtotal) : 0;
  const afterDiscount = subtotal - discount;
  const shipping =
    items.length === 0 || afterDiscount >= FREE_SHIPPING_THRESHOLD ? 0 : SHIPPING_FEE;

  return { subtotal, discount, shipping, total: afterDiscount + shipping };
}
