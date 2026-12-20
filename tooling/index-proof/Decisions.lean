import Transition
import Ingestion

-- Evaluate the same specification functions used by Anneal on the
-- arithmetic facts available to the production callers.
namespace Decisions
theorem positions (a b : Ingestion.Event) (ha : a.index < 2^31) (hb : b.index < 2^31) :
    ordered.allowed (decide (a.block < b.block)) (decide (a.block = b.block))
        (decide (a.index < b.index)) = true ↔ Ingestion.pos a < Ingestion.pos b := by
  rw [Ingestion.positionOrder a b ha hb]
  simp [ordered.allowed]

theorem range (start reached stop : Nat) :
    coverage.allowed (decide (start ≤ reached)) (decide (reached ≤ stop))
        (decide (reached < 2^63)) = true ↔ start ≤ reached ∧ reached ≤ stop ∧ reached < 2^63 := by
  simp [coverage.allowed]
  omega

theorem candidate (start height tip : Int) (sameHash : Bool) :
    checkpoint.allowed (decide (height ≥ start)) (decide (height < tip)) sameHash = true ↔
      start ≤ height ∧ height < tip ∧ sameHash = true := by
  cases sameHash <;> simp [checkpoint.allowed] <;> omega

theorem landRead (same fresh current later : Bool) :
    land.allowed same fresh current later = true ↔
      same = true ∧ fresh = true ∧ (current = true ∨ later = false) := by
  cases same <;> cases fresh <;> cases current <;> cases later <;> decide
end Decisions
#print axioms Decisions.positions
#print axioms Decisions.range
#print axioms Decisions.candidate
#print axioms Decisions.landRead
