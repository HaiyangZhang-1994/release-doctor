Two regressions came in with the v2 refactor.

1. Free shipping is decided on the wrong amount. v2 compares the subtotal (5000) with the 4900
   threshold, but the rule is to compare the amount after the discount (5000 - 500 = 4500). The
   SAVE10 order therefore gets free shipping it should not get: shipping 0 instead of 599.

2. Quantity validation was dropped. v1 threw a RangeError for a quantity that is not a positive
   integer; the v2 reduce() accepts 0 and 1.5 and prices them. Both "rejected" scenarios now
   return a value instead of throwing.

The WELCOME5 coupon itself is fine and should stay.
