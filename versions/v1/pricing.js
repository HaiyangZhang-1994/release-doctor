// Checkout pricing for the shop. All amounts are integer cents.
const FREE_SHIPPING_THRESHOLD = 4900;
const SHIPPING_FEE = 599;

const COUPONS = {
  SAVE10: (subtotal) => Math.round(subtotal * 0.1),
};

export function quote(items, couponCode) {
  let subtotal = 0;
  for (const item of items) {
    if (!Number.isInteger(item.qty) || item.qty <= 0) {
      throw new RangeError(`invalid quantity for ${item.sku}: ${item.qty}`);
    }
    subtotal += item.priceCents * item.qty;
  }

  // Only the shop's own coupons, never a name every object inherits.
  const coupon = Object.hasOwn(COUPONS, couponCode) ? COUPONS[couponCode] : null;
  const discount = coupon ? coupon(subtotal) : 0;
  const afterDiscount = subtotal - discount;

  // Free shipping is decided on the amount the customer actually pays for goods.
  const shipping =
    items.length === 0 || afterDiscount >= FREE_SHIPPING_THRESHOLD ? 0 : SHIPPING_FEE;

  return { subtotal, discount, shipping, total: afterDiscount + shipping };
}
