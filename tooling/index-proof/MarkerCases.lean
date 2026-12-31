import Repairs
open Repairs

-- Each line: the step, the marker, the cursor, its next block, the result.

def deployed : Int := 7270906
def tip : Int := deployed + 100

def point (p : Point) (rewinds : Nat) : String := s!"{p.1}:{p.2}:{rewinds}"
def marker : Option Marker → String
  | none => "none"
  | some m => s!"{m.position}:{m.ceiling}:{m.prior}:{m.rewinds}:{m.seen.1}:{m.seen.2}"

def recordCase (old : Option Marker) (cursor next : Point) (rewinds : Nat) : IO Unit :=
  let m := record deployed rewinds old cursor next
  IO.println s!"record {marker old} {point cursor rewinds} {next.1}:{next.2} {marker m} {m.complete next rewinds}"

def rewindCase (m : Marker) (cursor to : Point) (rewinds : Nat) : IO Unit :=
  let after := m.rewind cursor rewinds to.1 to.2
  IO.println s!"rewind {marker (some m)} {point cursor rewinds} {to.1}:{to.2} {marker (some after)} {after.complete to (rewinds + 1)}"

def main : IO Unit := do
  let cursor : Point := (tip, 8)
  let spans : List (Int × Nat) := [(deployed - 1, 0), (deployed + 40, 6), (tip - 20, 6)]
  let build := fun (span : Int × Nat) (rewinds : Nat) (seen : Point) =>
    Marker.mk span.1 (tip - 20) span.2 rewinds seen
  let foreign : List (Nat × Point) := [(2, cursor), (4, cursor), (3, (tip, 9)), (3, (tip, 0)), (3, (tip - 1, 8))]
  for next in [cursor, (tip + 10, 9)] do
    recordCase none cursor next 3
    for span in spans do
      for (rewinds, seen) in (3, cursor) :: foreign do
        recordCase (some (build span rewinds seen)) cursor next 3
    recordCase (some (build (deployed + 40, 6) 3 (tip, 0))) (tip, 0) (if next = cursor then (tip, 0) else next) 3
  for first in ([(-1, 0), (0, 8), (deployed - 5, 8), (deployed - 1, 8), (deployed, 8)] : List Point) do
    for next in [first, (deployed + 10, 9)] do
      recordCase none first next 0
  for span in spans do
    for to in [tip - 1, tip - 20, tip - 21, deployed + 41, deployed + 40, deployed + 39,
        deployed - 1, deployed - 2, 0] do
      for kept in [0, 7] do
        rewindCase (build span 3 cursor) cursor (to, kept) 3
    rewindCase (build span 3 cursor) cursor (-1, 0) 3
    for (rewinds, seen) in foreign do
      for to in [tip - 1, deployed + 40] do
        rewindCase (build span rewinds seen) cursor (to, 7) 3
