import Ingestion
import Transition

namespace Normalize
open Ingestion
variable (pos : Event → Nat)

def collision (xs : List Event) :=
  ∃ a ∈ xs, ∃ b ∈ xs, pos a = pos b ∧ a ≠ b

-- Model each optional field at a fixed position after decoding its value.
-- A failed merge is terminal. Some none denotes successful absence.
def field (kept : Option Nat) : List (Option Nat) → Option (Option Nat)
  | [] => some kept
  | none :: tail => field kept tail
  | some x :: tail =>
    if transition false true (kept.isNone || kept == some x) = 1 then
      field (some x) tail
    else none

-- Success records exactly the observed values. A missing observation
-- cannot erase a previous value or hide contradictory evidence.
theorem fieldExact (xs : List (Option Nat)) (kept result : Option Nat) :
    field kept xs = some result ↔
    ∀ v, result = some v ↔ kept = some v ∨ some v ∈ xs := by
  induction xs generalizing kept with
  | nil =>
    simp [field]
    constructor
    · rintro rfl v
      rfl
    · intro h
      cases result with
      | some v => exact (h v).mp rfl
      | none =>
        cases kept with
        | none => rfl
        | some v => exact absurd ((h v).mpr rfl) (by simp)
  | cons x xs ih =>
    cases x with
    | none => simp [field, ih]
    | some n =>
      cases kept with
      | none => simp [field, transition, ih, eq_comm]
      | some m =>
        by_cases h : m = n
        · subst m
          simp [field, transition, ih, eq_comm]
        · have fail : field (some m) (some n :: xs) = none := by
            simp [field, transition, h]
          rw [fail]
          refine iff_of_false (by simp) ?_
          intro all
          have a := (all m).mpr (.inl rfl)
          have b := (all n).mpr (.inr (by simp))
          exact h (Option.some.inj (a.symm.trans b))

-- Vec::dedup_by compares the next element with the last retained one.
-- Once rejected, no subsequent callback can change the error result.
theorem sticky (same identical : Bool) : transition true same identical = 2 := by
  rfl

def scan (a : Event) : List Event → Option (List Event)
  | [] => some [a]
  | b :: bs =>
    match transition false (decide (pos a = pos b)) (decide (pos a = pos b) && decide (a = b)) with
    | 0 => (scan b bs).map (a :: ·)
    | 1 => scan a bs
    | _ => none

def certificate (xs : List Event) : Option (List Event) → Prop
  | none => collision pos xs
  | some ys => ys.Pairwise (fun a b => pos a < pos b) ∧ ∀ e, e ∈ ys ↔ e ∈ xs

theorem steps (xs : List Event) (a : Event)
    (sorted : (a :: xs).Pairwise (fun x y => pos x ≤ pos y)) :
    certificate pos (a :: xs) (scan pos a xs) := by
  induction xs generalizing a with
  | nil => simp [scan, certificate]
  | cons b bs ih =>
    obtain ⟨ha, hb⟩ := List.pairwise_cons.mp sorted
    have step := ih b hb
    by_cases eq : a = b
    · subst a
      rw [scan]
      simp only [transition, decide_true, Bool.true_and, Bool.false_eq_true, ite_false, ite_true]
      cases h : scan pos b bs <;> rw [h] at step
      · obtain ⟨x, hx, y, hy, he⟩ := step
        exact ⟨x, List.mem_cons_of_mem _ hx, y, List.mem_cons_of_mem _ hy, he⟩
      · refine ⟨step.1, ?_⟩
        intro e
        rw [step.2]
        simp
    by_cases tie : pos a = pos b
    · rw [scan]
      simp [transition, tie, eq]
      exact ⟨a, by simp, b, by simp, tie, eq⟩
    have ab : pos a < pos b := by have := ha b (by simp); omega
    rw [scan]
    simp only [transition, tie, decide_false, Bool.false_and, Bool.false_eq_true, ite_false]
    cases h : scan pos b bs with
    | none =>
      rw [h] at step
      obtain ⟨x, hx, y, hy, he⟩ := step
      exact ⟨x, List.mem_cons_of_mem _ hx, y, List.mem_cons_of_mem _ hy, he⟩
    | some ys =>
      rw [h] at step
      obtain ⟨order, kept⟩ := step
      refine ⟨List.pairwise_cons.mpr ⟨?_, order⟩, ?_⟩
      · intro y hy
        rcases List.mem_cons.mp ((kept y).mp hy) with rfl | mem
        · exact ab
        · exact Nat.lt_of_lt_of_le ab ((List.pairwise_cons.mp hb).1 y mem)
      · intro e
        rw [List.mem_cons, List.mem_cons, kept]

def run (xs : List Event) :=
  match xs.mergeSort (fun a b => decide (pos a ≤ pos b)) with
  | [] => some []
  | a :: tail => scan pos a tail

theorem complete (xs : List Event) : certificate pos xs (run pos xs) := by
  let cmp := fun a b => decide (pos a ≤ pos b)
  have sorted := List.pairwise_mergeSort (le := cmp)
    (by simp [cmp]; intros; omega) (by simp [cmp]; intros; omega) xs
  have mem : ∀ e, e ∈ xs.mergeSort cmp ↔ e ∈ xs := fun _ => List.mem_mergeSort
  change certificate pos xs (match xs.mergeSort cmp with | [] => some [] | a :: tail => scan pos a tail)
  generalize xs.mergeSort cmp = ys at *
  simp only [cmp, decide_eq_true_eq] at sorted
  cases ys with
  | nil => simp [certificate, ← mem]
  | cons a tail =>
    have ok := steps pos tail a sorted
    cases h : scan pos a tail <;> rw [h] at ok <;>
      simpa only [h, certificate, collision, mem] using ok

theorem rejects (xs : List Event) : run pos xs = none ↔ collision pos xs := by
  have ok := complete pos xs
  cases h : run pos xs <;> rw [h] at ok
  · exact iff_of_true rfl ok
  · refine iff_of_false (by simp) ?_
    rintro ⟨a, ha, b, hb, he, hn⟩
    exact Protocol.conflict pos xs a b ha hb he hn ⟨_, ok.1, fun e => (ok.2 e).mpr⟩

theorem refines (xs ys : List Event) (acceptedWindow : accept xs = some ys) :
    run Ingestion.pos xs = some ys := by
  obtain ⟨order, members⟩ := accepted acceptedWindow
  have proof := complete Ingestion.pos xs
  cases h : run Ingestion.pos xs <;> rw [h] at proof
  · obtain ⟨a, ha, b, hb, he, hn⟩ := proof
    exact False.elim (Protocol.conflict Ingestion.pos xs a b ha hb he hn
      ⟨ys, order, fun e => (members e).mpr⟩)
  · exact congrArg some (Protocol.normalized Ingestion.pos _ _ proof.1 order
      (fun e => (proof.2 e).trans (members e).symm))

end Normalize
#print axioms Normalize.fieldExact
#print axioms Normalize.sticky
#print axioms Normalize.complete
#print axioms Normalize.rejects
#print axioms Normalize.refines
