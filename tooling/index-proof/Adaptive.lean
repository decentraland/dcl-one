import Protocol
import Std

namespace Adaptive

inductive Cause where
  | unknown | range | explicitLimit
  deriving DecidableEq

structure Width where
  current : Nat
  full : Nat
  short : Bool
  limit : Option Nat

-- A valid committed range has requested >= covered >= 1. A change of
-- group starts a fresh estimate. Failed commits never update the hint.
def observe (s : Width) (maximum requested covered : Nat) (cause : Cause) (enabled : Bool) :=
  if !enabled || covered == 0 || covered > requested then s
  else if covered < requested then
    if cause = .unknown then ⟨s.current, 0, false, none⟩
    else
      let limit := if cause = .explicitLimit then some covered else none
      if s.short then
        let next := if limit.isSome && limit == s.limit then covered
                    else max covered ((requested + 1) / 2)
        ⟨min next maximum, 0, false, none⟩
      else ⟨s.current, 0, true, limit⟩
  else if covered = s.current ∧ s.current < maximum then
    if s.full + 1 = 4 then ⟨min (s.current * 2) maximum, 0, false, none⟩
    else ⟨s.current, s.full + 1, false, none⟩
  else ⟨s.current, s.full, false, none⟩

theorem bounded (s : Width) (maximum requested covered : Nat) (cause : Cause) (enabled : Bool)
    (valid : 1 ≤ s.current ∧ s.current ≤ maximum) :
    let w := observe s maximum requested covered cause enabled
    1 ≤ w.current ∧ w.current ≤ maximum := by
  simp only [observe]
  split
  · exact valid
  · rename_i ok
    simp at ok
    repeat' first | omega | split
    all_goals simp only <;> omega

theorem confirmed (s : Width) (maximum requested covered : Nat) (cause : Cause)
    (short : covered < requested) (first : s.short = false) :
    (observe s maximum requested covered cause true).current = s.current := by
  simp [observe, first, short]
  repeat' first | rfl | split

theorem probe (s : Width) (maximum : Nat) (cause : Cause) (pos : 0 < s.current)
    (narrow : s.current < maximum) (prior : s.full = 3) :
    (observe s maximum s.current s.current cause true).current =
      min (s.current * 2) maximum := by
  simp [observe, prior, narrow, Nat.ne_of_gt pos]

-- The only source of the next start is the durable signed cursor. The
-- clipped endpoint remains nonempty and cannot exceed the learned width.
theorem adjacent (committed target : Nat) (w : Width) (positive : 0 < w.current)
    (ahead : committed < target) (fits : target < 2^63) :
    ∃ hi, Protocol.scanAfter committed w.current target = some (committed + 1, hi) ∧
      committed < hi ∧ hi ≤ target ∧ hi - committed ≤ w.current := by
  rw [Protocol.scanAfterCorrect _ _ _ (by omega), ite_eq_left (by omega)]
  refine ⟨_, rfl, ?_⟩
  unfold Protocol.windowEnd
  omega

end Adaptive
#print axioms Adaptive.bounded
#print axioms Adaptive.confirmed
#print axioms Adaptive.probe
#print axioms Adaptive.adjacent
