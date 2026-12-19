import Accounting
open Accounting

def main : IO Unit := do
  for gross in [0, 1, 503, 999999, 1000001, 2^190, 2^256 - 1] do
    for (fee, royalty) in ([(0, 0), (50000, 100000), (1, 999999), (1000000, 1),
        (-1, 0), (0, -1), (1000001, 0), (0, 1000001), (0, 1000000)] : List (Int × Int)) do
      for n in [0, 1, 3, 7] do
        for collector in [true, false] do
          let payout := allocate gross fee royalty n collector
          let result := match payout with
            | none => "reject"
            | some p => s!"{p.seller} {p.fee} {p.perRecipient} {p.retained}"
          IO.println s!"{gross} {fee} {royalty} {n} {collector} {result}"
