import Accounting

namespace Reversal
open Accounting

-- A settled payment and all payout rows under its composite foreign key.
structure Entry where
  network : Nat
  height : Nat
  payment : Payment

def removed (target fork : Nat) (x : Entry) :=
  x.network == target && decide (fork < x.height)

def gross (xs : List Entry) (net currency : Nat) :=
  (xs.map fun x => if x.network = net ∧ x.payment.currency = currency then x.payment.gross else 0).sum

def payouts (xs : List Entry) (net currency : Nat) :=
  (xs.map fun x => if x.network = net ∧ x.payment.currency = currency then x.payment.legs.sum else 0).sum

def balanced (x : Entry) :=
  x.payment.gross < 2^256 ∧ accumulate (2^256) 0 x.payment.legs = some x.payment.gross

theorem complete (xs : List Nat) :
    refundLegs xs xs = some (List.replicate xs.length 0) := by
  induction xs with
  | nil => rfl
  | cons x xs ih => simp [refundLegs, ih, List.replicate_succ]

-- The amount removed by cascading a sale deletion equals the loss of
-- gross in each network and currency, including retained rounding.
theorem cascade (xs : List Entry) (net currency target fork : Nat)
    (ok : ∀ x ∈ xs, balanced x) :
    gross (xs.filter (fun x => !removed target fork x)) net currency +
      payouts (xs.filter (removed target fork)) net currency = gross xs net currency := by
  induction xs with
  | nil => rfl
  | cons x xs ih =>
    have h := ih (fun y hy => ok y (List.mem_cons_of_mem _ hy))
    obtain ⟨fits, saved⟩ := ok x (by simp)
    have eq := (saveExact _ _ fits).mp saved
    unfold gross payouts at *
    cases hr : removed target fork x <;> simp [hr, eq] <;> omega

theorem other (xs : List Entry) (net currency target fork : Nat) (different : net ≠ target) :
    payouts (xs.filter (removed target fork)) net currency = 0 := by
  induction xs with
  | nil => rfl
  | cons x xs ih =>
    unfold payouts at *
    cases hr : removed target fork x
    · simp [hr, ih]
    · have same : x.network = target := (Bool.and_eq_true _ _ |>.mp hr).1 |> eq_of_beq
      simp [hr, ih, same, Ne.symm different]

end Reversal
#print axioms Reversal.complete
#print axioms Reversal.cascade
#print axioms Reversal.other
