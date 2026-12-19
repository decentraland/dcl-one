import Reader
open Reader

def markers : List (String × Marker) :=
  [("missing", none), ("pending", some true), ("ack", some false)]

def main : IO Unit := do
  for cursor in ["missing", "unpublished", "published"] do
    for (a, nft) in markers do
      for (b, orders) in markers do
        for includeOrders in [false, true] do
          let ms := if includeOrders then [nft, orders] else [nft]
          for (name, required) in [("none", none), ("nft", some nft), ("nft_order", some orders)] do
            let answer := visible (cursor == "published") ms required
            IO.println s!"{cursor} {a} {b} {includeOrders} {name} {answer}"
