import Wallet
import WalletPasses
open Wallet

private def name : Status → String
  | .authorized => "authorized"
  | .retired => "retired"
  | .consumed => "consumed"
  | .expired => "expired"
  | .released => "released"

private def opt (n : Option Nat) := n.elim "-" toString
private def yes (b : Bool) := if b then "yes" else "no"
private def list (xs : List String) := if xs.isEmpty then "-" else ",".intercalate xs

private def readUse (above : Nat) : Use := { block := 1, above, phase := .read }

-- Whether a pledge is granted: the balance, the open pledges, a debit owed for
-- a use whose hold ended, and the charge asked for.
private def pledges : IO Unit := do
  for balance in [0, 100, 305] do
    for holds in [[], [100], [150, 55], List.replicate 9 10, List.replicate 10 10] do
      for debt in [0, 10, 100] do
        let open' := holds.map fun charge => ({ charge, expires := 9 } : Credit)
        let used : Credit := { charge := debt, expires := 1, status := .released, uses := [readUse 0] }
        let s : State := { balance, credits := if debt = 0 then open' else open' ++ [used] }
        let left := (spendable s).toNat
        for charge in (if left ≤ 1 then [1, 2] else [1, left, left + 1]) do
          let answer :=
            if grants rules s charge then "granted"
            else if maxLive ≤ live s then s!"live {left}" else s!"insufficient {left}"
          IO.println s!"pledge\t{balance} {list (holds.map toString)} {debt} {charge}\t{answer}"

-- Whether the sweep ends a hold: the credit's expiry, the fold's time, the
-- clock, the manager it was signed for, its state and whether a use is read.
private def sweeps : IO Unit := do
  let row (folded : Option Nat) (now : Nat) (manager : String) (status : Status)
      (withheld used : Bool) : IO Unit := do
    let c : Credit := { charge := 10, expires := 100, withheld, status,
                        uses := if used then [readUse 0] else [] }
    -- fold_bound_sql: a credit that names no manager is of the cursor's
    let bound := if manager = "own" ∨ manager = "none" then folded else none
    let after := if lapses rules bound now c then lapsed c else status
    IO.println s!"sweep\t{c.expires} {opt folded} {now} {manager} {name status} {yes withheld} {yes used}\t{name after}"
  for folded in [none, some 99, some 100, some 101] do
    for now in [99, 100, 101] do
      for status in [Status.authorized, .retired] do
        for manager in ["own", "none", "other"] do
          for withheld in [false, true] do
            row folded now manager status withheld false
        row folded now "own" status false true
  for status in [Status.authorized, .retired] do
    row (some 101) 101 "unindexed" status false false
    row (some 101) 101 "unindexed" status true false
  for status in [Status.consumed, .expired, .released] do
    row (some 101) 101 "own" status false false

-- What settling one use does: the balance, what other credits hold, the credit's
-- state, its charge, and the headroom of a first use or the price of a later one.
private def settlements : IO Unit := do
  for status in [Status.authorized, .retired, .expired, .released, .consumed] do
    for others in [0, 50] do
      for above in [0, 30] do
        for balance in (if above = 0 then [0, 49, 50, 99, 100, 149, 150]
            else [29, 30, 79, 80, 99, 100, 129, 130, 149, 150, 179, 180]) do
          let later := status = .consumed
          let c : Credit := { charge := 100, expires := 9, status, paid := if later then 100 else 0,
                              uses := (if later then [{ block := 0, above := 0, phase := .settled }]
                                else []) ++ [readUse above] }
          let k := if later then 1 else 0
          let s := settle { balance, credits := [c, { charge := others, expires := 9 }] } 0 k
          for d in s.credits.take 1 do
            let answer :=
              if d.uses[k]?.any (·.phase = .settled) then s!"{d.paid - c.paid} {d.unpaid}" else "refused"
            IO.println s!"settle\t{balance} {others} {name status} {c.charge} {above}\t{answer} {name d.status} {s.balance}"

-- The logs each pass finds unpaid: uses of empty wallets, and passes of two
-- processes up to a finalized block. A process starts again (`r`), a pass runs
-- with writes off (`o`), or a log left out before is found (`+`). Then every
-- wallet can pay, and process 1 settles what is left in one pass.
private inductive Turn where
  | pass (p : Nat) (target : Int)
  | off (target : Int)
  | restart (p : Nat)
  | found (block : Int)

private def Turn.show : Turn → String
  | .pass p target => s!"{p}:{target}"
  | .off target => s!"o{target}"
  | .restart p => s!"r{p}"
  | .found block => s!"+{block}"

private def turns (blocks : List Int) (ts : List Turn) : List Nat × Nat :=
  let logs := blocks.map fun b => (⟨b, 0⟩ : WalletPasses.Log)
  let go := fun (s, seen) (t : Turn) => match t with
    | .restart p => (WalletPasses.step s (.restart p), seen)
    | .found b => (WalletPasses.step s (.found ⟨b, 1⟩), seen)
    | .off target => (WalletPasses.step s (.window target logs), seen)
    | .pass p target =>
      let s := WalletPasses.step s (.window target logs)
      let tried := (s.owed.filter (WalletPasses.tries s p target)).length
      let s := WalletPasses.step s (.fold p target (fun _ => false) WalletPasses.all true)
      (WalletPasses.step s (.publish target), seen ++ [tried])
  let (s, seen) := ts.foldl go (({ last := 999 } : WalletPasses.Index), [])
  let s := WalletPasses.step s (.window 4100 logs)
  let t := WalletPasses.step s (.fold 1 4100 (fun _ => true) WalletPasses.all true)
  (seen, s.owed.length - t.owed.length)

private def passes : IO Unit := do
  let sequences : List (List Turn) := [
    [.pass 0 2000, .pass 0 2000, .pass 0 2100, .pass 0 4000],
    [.pass 0 2000, .pass 1 2100, .pass 0 4000, .pass 1 4010],
    [.pass 0 2000, .restart 0, .pass 0 4000],
    [.pass 0 2000, .off 2100, .pass 0 4000],
    [.off 2000, .pass 0 2100, .off 4000, .pass 0 4000],
    [.pass 0 2000, .pass 0 1950, .pass 0 2100],
    [.pass 0 2000, .pass 1 1700, .pass 0 2100, .pass 1 2100],
    [.pass 0 2000, .found 1950, .pass 0 2100, .pass 0 4000],
    [.pass 0 2000, .pass 1 2000, .found 1873, .pass 1 2100, .pass 0 4000]]
  for blocks in ([[1000], [1872], [1000, 1872, 1873], [1999, 2000, 2001], [1900, 3999]] :
      List (List Int)) do
    for ts in sequences do
      let shown := " ".intercalate (ts.map Turn.show)
      let (seen, settled) := turns blocks ts
      IO.println s!"pass\t{list (blocks.map toString)} {shown}\t{list (seen.map toString)} {settled}"

-- Whole wallets: each token is one call. A use of `v` credits' worth of MANA
-- costs `v` as a later use and what exceeds 10 as headroom of a 10-credit charge.
private inductive Call where
  | topUp (cents : Nat)
  | chargeBack (cents : Nat)
  | reserve (cents expires : Nat)
  | cancel (i : Nat)
  | use (i block v : Nat)
  | late (i block v first : Nat)
  | fold (block : Nat)
  | sweep (now : Nat)
  | settle

private def Call.show : Call → String
  | .topUp n => s!"top:{n}"
  | .chargeBack n => s!"back:{n}"
  | .reserve n e => s!"pledge:{n}:{e}"
  | .cancel i => s!"cancel:{i}"
  | .use i b v | .late i b v _ => s!"use:{i}:{b}:{v}"
  | .fold b => s!"fold:{b}"
  | .sweep n => s!"sweep:{n}"
  | .settle => "settle"

private def head (v : Nat) := (v - 10) * 10

-- settle_fenced: the unsettled uses in the order of the chain, then the headroom
-- that earlier passes left unpaid.
private def pass (s : State) : List Event :=
  let uses := s.credits.zipIdx.flatMap fun (c, i) => c.uses.zipIdx.map fun (u, k) => (c, u, i, k)
  let sorted := uses.mergeSort fun (_, a, _) (_, b, _) => decide (a.block ≤ b.block)
  (sorted.filter fun (_, u, _) => u.phase = .read).map (fun (_, _, i, k) => .settle i k) ++
    (sorted.filter fun (c, u, _) => u.phase = .settled ∧ 0 < c.unpaid).map
      fun (_, _, i, k) => .settle i k

private def run' (s : State) (events : List Event) : State := events.foldl (step rules) s

private def call (s : State) : Call → State
  | .topUp n => step rules s (.topUp n)
  | .chargeBack n => step rules s (.reverse n true)
  | .reserve charge expires => step rules s (.reserve charge 100000 expires false)
  | .cancel i => step rules s (.cancel i)
  | .use i block v =>
    let k := ((s.credits[i]?).map (·.uses.length)).getD 0
    run' s [.mine i block (if k = 0 then head v else v * 10), .read i k]
  -- found after a later use of `first` credits' worth paid as the purchase
  | .late i block v first =>
    let u : Use := { block, above := head v + first * 10 - head first, phase := .read }
    onCredit s i (fun _ => true) fun c => { c with uses := u :: c.uses }
  | .fold block => step rules s (.publish block)
  | .sweep now => (List.range s.credits.length).foldl (fun s i => step rules s (.sweep i now)) s
  | .settle => run' s (pass s)

private def wallets : IO Unit := do
  let row (calls : List Call) : IO Unit := do
    let s := calls.foldl call {}
    let states := list (s.credits.map (name ·.status))
    IO.println s!"wallet\t{" ".intercalate (calls.map Call.show)}\t{s.balance} {states} {held s} {owes s} {total Credit.unpaid s.credits} {yes s.blocked}"
  for funds in [100, 150] do
    for cancelled in [false, true] do
      for used in [none, some 5, some 13] do
        for reversed in [false, true] do
          for early in [false, true] do
            for again in [false, true] do
              if used.isSome || !again then
                row <| [.topUp funds, .reserve 100 50] ++ (if cancelled then [.cancel 0] else []) ++
                  (used.elim [] fun v => [.use 0 20 v]) ++
                  (if reversed then [.chargeBack 100] else []) ++
                  (if early then [.settle] else []) ++ [.reserve 50 90] ++
                  (if again then [.use 0 30 3] else []) ++
                  [.fold 60, .sweep 60, .settle, .topUp 100, .settle]
  for (first, v) in [(5, 5), (13, 5), (13, 12), (5, 13)] do
    for more in [0, 100] do
      row [.topUp 100, .reserve 100 50, .use 0 30 first, .settle, .topUp more, .late 0 20 v first,
        .reserve 50 90, .settle]
      row [.topUp 100, .reserve 100 50, .use 0 30 first, .settle, .late 0 20 v first,
        .use 0 40 2, .topUp more, .settle, .reserve 10 90]

def main : IO Unit := do
  pledges
  sweeps
  settlements
  passes
  wallets
