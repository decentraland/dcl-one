import Idle

private def sql (n : Option Int) := n.elim "NULL" toString

def main : IO Unit := do
  let pivots : List (Option Int) := [none, some 0, some 9]
  let existing := pivots.map fun h => some (Idle.Row.mk 7 h)
  for row in none :: existing do
    for pivot in pivots do
      for undo in [0, 1, 5] do
        let old := (row.map Idle.Row.epoch).elim "NULL" toString
        let prior := sql (row.bind Idle.Row.through)
        let next := Idle.reference row undo pivot
        let written := if Idle.skip row undo pivot then 0 else 1
        IO.println s!"{old} {prior} {undo} {sql pivot} {written} {next.epoch} {sql next.through}"
