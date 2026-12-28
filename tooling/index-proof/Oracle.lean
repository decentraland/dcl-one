import Lifecycle
open Market Lifecycle

def statusName : Option Bid.Status → String
  | none => "absent"
  | some .active => "open"
  | some .invalidated => "invalidated"
  | some .accepted => "accepted"
  | some .cancelled => "cancelled"

def main (args : List String) : IO Unit := do
  let [path] := args | throw (IO.userError "expected a history file")
  let mut xs : List (Row Action) := []
  let mut sales : List (Row Asset) := []
  for line in (← IO.FS.lines path) do
    let [op, raw] := line.splitOn " " | throw (IO.userError line)
    let some n := raw.toNat? | throw (IO.userError line)
    let mut h := xs.length + 1
    if op == "rewind" then
      h := min n xs.length
      xs := rewind h xs
      sales := rewind h sales
    else if op != "abort" then
      let a ← match op with
        | "transfer" | "retry" => pure (Action.transfer n)
        | "create" => pure (.create n)
        | "accept" => pure (.accept n)
        | "cancel" => pure (.cancel n)
        | "sale" | "empty" => pure .empty
        | _ => throw (IO.userError line)
      xs := xs ++ [⟨h, a⟩]
      if op == "sale" then
        let asset : Asset := ⟨some 1, n != 1, n != 2, true, n == 3, h⟩
        sales := sales ++ [⟨h, asset⟩]
    let state := replay xs
    let ow := match state.ownership with
      | none => "absent"
      | some r => toString (r.value.getD 0)
    let sale := ((latest (publicSale 1) sales).map Row.value).getD 0
    IO.println s!"{line} {h} {ow} {statusName (state.bids 1)} {statusName (state.bids 2)} {sale}"
