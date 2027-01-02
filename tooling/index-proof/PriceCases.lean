import Price
open Price

-- One line per call: value, rate, decimals, signed amount and purchase's
-- share, then `remainder_credits` and `first_use_excess_credits`. `-` is NULL
-- or no price.
def text : Option Int → String
  | none => "-"
  | some n => toString n

def line (value : Int) (rate decimals : Option Int) (amount : Int) (share : Option Int) : String :=
  let t : Terms := { cents := 1, amount, rate, decimals }
  s!"{value} {text rate} {text decimals} {amount} {text share} " ++
    s!"{text ((rest t value).map Int.ofNat)} {text ((excess t ⟨value, share⟩).map Int.ofNat)}"

-- 0.30 USD per MANA at 18 and at 8 decimals, one USD-wei per wei, the widest
-- scale, and the rates `ManaUsdRate::new` refuses.
def rates : List (Option Int × Option Int) :=
  [(some (3 * 10^17), some 18), (some (3 * 10^7), some 8), (some 1, some 0),
   (some (3 * 10^35), some 36), (some (3 * 10^35), some 37), (some (3 * 10^17), some (-1)),
   (some (3 * 10^17), none), (none, some 18), (none, none), (some 0, some 18),
   (some (-3), some 18), (some (2^256 - 1), some 36), (some (2^256), some 36)]

-- Around no MANA, a USD-wei, a cent, a credit, the share and the signed value.
def values : List Int :=
  [0, 1, 3, 4, 33333333333333333, 33333333333333334, 33333333333333337,
   333333333333333333, 333333333333333334, 333333333333333337,
   mana 30, mana 30 + 3, mana 30 + 4, mana 204, mana 204 + 1, mana 300, mana 306, mana 306 + 1,
   mana 400]

def bounds : List (Int × Option Int) :=
  [(mana 306, none), (mana 306, some (mana 306)), (mana 204, some (mana 306)),
   (mana 306, some 0), (0, some 0), (-1, some (mana 204)), (2^256, some (mana 204)),
   (mana 306, some (-1)), (mana 306, some (2^256))]

def main : IO Unit := do
  for (rate, decimals) in rates do
    for value in values do
      IO.println (line value rate decimals (mana 306) (some (mana 204)))
  for (amount, share) in bounds do
    for value in ([-1, 0, 1, mana 204, mana 204 + 1, mana 300, mana 306 + 1, 2^256 - 1,
        2^256] : List Int) do
      IO.println (line value (some (3 * 10^17)) (some 18) amount share)
  -- The last whole credit an `i64` of cents holds, its last cent, and the first past it.
  for value in ([922337203685477580 * 10^17, (2^63 - 1) * 10^16, (2^63 - 1) * 10^16 + 2,
      2^256 - 1] : List Int) do
    for share in [none, some 0, some 1] do
      IO.println (line value (some 1) (some 0) (2^256 - 1) share)
