// Validation of a shop cart, shared by the quote endpoint and saved test cases.

export const isNonEmptyString = (v) => typeof v === 'string' && v.length > 0 && v.length <= 200;

/** Returns a message describing what is wrong with { items, coupon }, or null if it is valid. */
export function cartProblem({ items, coupon }) {
  if (!Array.isArray(items) || items.length > 100) return 'items must be an array';
  for (const item of items) {
    if (
      !item ||
      !isNonEmptyString(item.sku) ||
      !Number.isInteger(item.priceCents) ||
      item.priceCents < 0 ||
      typeof item.qty !== 'number' ||
      !Number.isFinite(item.qty)
    ) {
      return 'each item needs sku, integer priceCents and numeric qty';
    }
  }
  if (coupon !== undefined && coupon !== null && !isNonEmptyString(coupon)) {
    return 'coupon must be a string';
  }
  return null;
}
