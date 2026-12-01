The fractional quantity 1.5 still passed the "qty <= 0" check. Require an integer quantity as well,
as v1 did, with Number.isInteger.
