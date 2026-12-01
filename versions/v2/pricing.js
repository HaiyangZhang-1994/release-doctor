// Checkout pricing for the shop. All amounts are integer cents.
// v2: adds the WELCOME5 coupon and simplifies the calculation.
const FREE_SHIPPING_THRESHOLD = 4900;
const SHIPPING_FEE = 599;

const COUPONS = {
  SAVE10: (subtotal) => Math.round(subtotal * 0.1),
  WELCOME5: (subtotal) => Math.min(500, subtotal),
};

export function quote(items, couponCode) {
  const subtotal = items.reduce((sum, item) => sum + item.priceCents * item.qty, 0);
  const discount = Object.hasOwn(COUPONS, couponCode) ? COUPONS[couponCode](subtotal) : 0;
  const shipping = items.length === 0 || subtotal >= FREE_SHIPPING_THRESHOLD ? 0 : SHIPPING_FEE;

  return { subtotal, discount, shipping, total: subtotal - discount + shipping };
}
