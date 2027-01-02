import LandText
open Land Land.Text

/-! Logs folded in full, in steps and across a rewind, with every row they leave. -/

-- Blocks and indexes past nine, and events that share a block.
def positions (n : Nat) : List (Nat × Fin 2147483648) :=
  match n % 4 with
  | 0 => [(1, 0), (2, 0), (3, 0), (4, 0)]
  | 1 => [(1, 0), (1, 1), (2, 0), (2, 1)]
  | 2 => [(1, 2), (1, 10), (2, 9), (2, 10)]
  | _ => [(2, 0), (9, 3), (9, 2147483647), (10, 0)]

def placed (places : List (Nat × Fin 2147483648)) (bodies : List Body) : Log :=
  (places.zip bodies).map fun ((block, index), b) => ⟨block, {index, body := b}⟩

def tuples (xs : List α) : Nat → List (List α)
  | 0 => [[]]
  | n + 1 => xs.flatMap fun x => (tuples xs n).map (x :: ·)

def token : List Body := [Body.transfer .land 5 1, Body.transfer .land 5 0, Body.approval .land 5 1 3,
  Body.updateOperator .land 5 4, Body.transfer .land 5 2, Body.approval .land 5 1 0, Body.updateOperator .land 5 0]
def account : List Body := [Body.grant .land .manager 1 6 true, Body.grant .land .manager 1 6 false,
  Body.grant .land .all 1 6 true, Body.grant .estate .manager 1 6 true]
-- The estate token 5, the parcel 500 and an AddLand of the LAND registry share ids with the membership.
def member : List Body := [Body.addLand .estate 500 5, Body.removeLand .estate 500 5 1,
  Body.addLand .estate 501 5, Body.removeLand .estate 501 5 1, Body.transfer .estate 5 2,
  Body.transfer .land 500 1, Body.addLand .land 502 5]

def folds : List Log :=
  ([[]] ++ tuples token 1 ++ tuples token 2 ++ tuples (token.take 4) 3 ++ tuples account 2 ++
    tuples member 2 ++ tuples (member.take 3) 3 ++
    [[Body.document 5 1], [Body.document 5 1, Body.transfer .estate 5 2],
      [Body.transfer .land 5 1, Body.grant .land .manager 1 6 true, Body.transfer .land 5 2]]).zipIdx.map
    fun (bodies, n) => placed (positions n) bodies

def next (fork : Nat) : List Log :=
  [[], placed [(fork + 1, 0)] [Body.transfer .land 5 8],
    placed [(fork + 1, 0), (fork + 1, 1)] [Body.approval .land 5 1 7, Body.addLand .estate 503 5]]

def rewinds : List (Log × Nat × Log) :=
  let blocks : List (Nat × Fin 2147483648) := [(1, 0), (2, 0), (3, 0)]
  let pick {α} [Inhabited α] (xs : List α) (n : Nat) : α := xs[n % xs.length]!
  let three := (tuples (token.take 3) 3).zipIdx.flatMap fun (bodies, n) =>
    [1, 2].map fun fork => (placed blocks bodies, fork, pick (next fork) (n + fork))
  let two := ((tuples (member.take 3) 2 ++ tuples (account.take 2) 2).flatMap fun bodies =>
    [0, 1].map fun n => (placed blocks bodies, 1, pick (next 1) (2 * n)))
  let mixed := placed [(1, 0), (2, 0), (2, 1), (2, 2), (3, 0)] [Body.transfer .land 5 1,
    Body.transfer .estate 500 1, Body.addLand .estate 500 5, Body.grant .estate .manager 1 6 true, Body.transfer .land 5 2]
  three ++ two ++ [0, 1, 2, 3, 4].flatMap fun fork => (next fork).map fun ys => (mixed, fork, ys)

def main : IO Unit := do
  for log in folds do
    IO.println s!"{events log}\t-\t-\t-\t{rowsOf (fold none Without.nothing log) log}"
  for (log, fork, ys) in rewinds do
    let cut := reorg (Without.indexed log 9) fork
    let after := folding {cut with log := insert cut.log ys} false
    IO.println (s!"{events log}\t{fork}\t{events ys}\t{rowsOf cut.rows log}\t" ++
      rowsOf after.rows (log ++ ys))
