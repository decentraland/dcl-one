import Std
import Transition

namespace Idle

structure Row where
  epoch : Nat
  through : Option Int
  deriving DecidableEq

-- A missing walk row is different from an existing row with a NULL pivot.
-- Token comparisons use the current snapshot under the reads lock.
def token (owner : Option Nat) (row : Option Row) :=
  owner.map fun generation => (generation, (row.map Row.epoch).getD 0)

def reference (row : Option Row) (undo : Nat) (pivot : Option Int) : Row :=
  ⟨(row.map Row.epoch).getD 0 + (if undo > 0 then 1 else 0), pivot⟩

def skip (row : Option Row) (undo : Nat) (pivot : Option Int) :=
  skipWalk row.isSome (undo == 0) (row.bind Row.through == pivot)

def applyTurn (observed : Option (Nat × Nat)) (owner : Option Nat)
    (row : Option Row) (undo : Nat) (pivot : Option Int) :=
  if token owner row != observed then row
  else if skip row undo pivot then row else some (reference row undo pivot)

theorem unchanged (row : Option Row) (undo : Nat) (pivot : Option Int) :
    skip row undo pivot = true ↔ some (reference row undo pivot) = row := by
  cases row with
  | none => simp [skip, skipWalk]
  | some r =>
    cases r
    simp [skip, skipWalk, reference]
    grind

theorem equivalent (observed : Option (Nat × Nat)) (owner : Option Nat)
    (row : Option Row) (undo : Nat) (pivot : Option Int) :
    applyTurn observed owner row undo pivot =
      if token owner row = observed then some (reference row undo pivot) else row := by
  unfold applyTurn
  by_cases same : token owner row = observed
  · simp [same]
    intro h
    exact ((unchanged _ _ _).mp h).symm
  · simp [same]

theorem invalidates (owner : Nat) (row : Option Row) (undo : Nat)
    (positive : undo > 0) (pivot : Option Int) :
    token (some owner) (applyTurn (token (some owner) row) (some owner) row undo pivot) ≠
      token (some owner) row := by
  rw [equivalent]
  simp [token, reference, positive]

theorem rotation (owner : Option Nat) (row : Option Row) (pivot : Option Int) :
    let next := applyTurn (token owner row) owner row 0 pivot
    next.isSome = true ∧ next.bind Row.through = pivot ∧ token owner next = token owner row := by
  simp [equivalent, token, reference]

end Idle
#print axioms Idle.unchanged
#print axioms Idle.equivalent
#print axioms Idle.invalidates
#print axioms Idle.rotation
