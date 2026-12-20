import Accounting
open Accounting

def main : IO Unit := do
  for gross in [0, 1, 503, 999999, 1000001, 2^190, 2^256 - 1] do
    for (fee, royalty) in [(0, 0), (50000, 100000), (1, 999999), (1000000, 1)] do
      for n in [0, 1, 3, 7] do
        let payout := split gross (cut gross fee) (if n == 0 then 0 else cut gross royalty) n
        let result := match payout with
          | none => "reject"
          | some p => s!"{p.seller} {p.fee} {p.perRecipient} {p.retained}"
        IO.println s!"{gross} {fee} {royalty} {n} {result}"
