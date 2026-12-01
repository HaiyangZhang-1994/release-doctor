The reported order is wrong: it got free shipping it should not get.

The cart is 2 × 25.00 = 50.00 with WELCOME5, which takes 5.00 off, so the customer pays 45.00 for goods. The specification decides free shipping on the amount after the discount, and 45.00 is below the 49.00 threshold, so shipping should be 5.99. The live release compares the subtotal (50.00) with the threshold instead, and gives free shipping.

Root cause: the v2 refactor moved the shipping check to `subtotal >= FREE_SHIPPING_THRESHOLD`. Every coupon can trigger it, SAVE10 as well as the new WELCOME5.

While reading the code: v2 also dropped quantity validation. A quantity of 0 or 1.5 is priced instead of being refused with a RangeError.
