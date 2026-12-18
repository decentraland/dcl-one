namespace Accounting

def unit : Nat := 1000000

-- The Rust cut multiplies the quotient and remainder separately.
def cut (gross rate : Nat) :=
  gross / unit * rate + (gross % unit * rate) / unit

theorem cutExact (gross rate : Nat) : cut gross rate = gross * rate / unit := by
  have h : gross * rate = gross % unit * rate + unit * (gross / unit * rate) := by
    rw [← Nat.mul_assoc, ← Nat.add_mul, Nat.mod_add_div]
  unfold cut
  conv => rhs; rw [h, Nat.add_mul_div_left _ _ (by decide : 0 < unit)]
  exact Nat.add_comm _ _

theorem bounded (gross rate : Nat) (fits : gross < 2^256) (ok : rate ≤ unit) :
    cut gross rate ≤ gross ∧ gross / unit * rate < 2^256 ∧ gross % unit * rate < 2^256 := by
  have a : cut gross rate ≤ gross := by
    rw [cutExact]
    exact Nat.le_trans (Nat.div_le_div_right (Nat.mul_le_mul_left gross ok))
      (by simp only [Nat.mul_div_cancel _ (by decide : 0 < unit), Nat.le_refl])
  have b := Nat.mul_le_mul (Nat.le_of_lt (Nat.mod_lt gross (by decide : 0 < unit))) ok
  refine ⟨a, ?_, Nat.lt_of_le_of_lt b (by decide)⟩
  unfold cut at a
  exact Nat.lt_of_le_of_lt (Nat.le_trans (Nat.le_add_right _ _) a) fits

structure Payout where
  seller : Nat
  fee : Nat
  perRecipient : Nat
  retained : Nat

def split (gross fee royalty n : Nat) : Option Payout :=
  if fee + royalty > gross ∨ (n = 0 ∧ royalty ≠ 0) then none
  else some ⟨gross - fee - royalty, fee, royalty / n, royalty % n⟩

def total (p : Payout) (n : Nat) :=
  p.seller + p.fee + n * p.perRecipient + p.retained

theorem conserved {g f r n : Nat} {p : Payout} (h : split g f r n = some p) :
    total p n = g ∧ (n = 0 → p.retained = 0) ∧ (0 < n → p.retained < n) := by
  unfold split at h
  split at h
  · contradiction
  · cases h
    simp only [total]
    have div := Nat.mod_add_div r n
    refine ⟨by omega, ?_, fun hn => Nat.mod_lt _ hn⟩
    intro hn
    have : r = 0 := by omega
    simp [this]

-- Explicit returns of funds debit the party that funded the refund.
-- Rounding retained by the payer never counts as a second refund.
theorem refund {g f r n : Nat} {p : Payout} (h : split g f r n = some p)
    (fromSeller fromFee fromRoyalties : Nat)
    (s : fromSeller ≤ p.seller) (v : fromFee ≤ p.fee)
    (a : fromRoyalties ≤ n * p.perRecipient) :
    (p.seller - fromSeller) + (p.fee - fromFee) + (n * p.perRecipient - fromRoyalties)
      + p.retained + (fromSeller + fromFee + fromRoyalties) = g := by
  have eq := (conserved h).1
  unfold total at eq
  omega

-- The production writer accumulates with checked U256 addition.
def accumulate (limit : Nat) : Nat → List Nat → Option Nat
  | acc, [] => some acc
  | acc, x :: xs => if acc + x < limit then accumulate limit (acc+x) xs else none

theorem noWrap (limit acc : Nat) (xs : List Nat) (fits : acc < limit) :
    accumulate limit acc xs =
      if acc + xs.sum < limit then some (acc + xs.sum) else none := by
  induction xs generalizing acc with
  | nil => simp [accumulate, fits]
  | cons x xs ih =>
    simp only [accumulate, List.sum_cons, ← Nat.add_assoc]
    split
    · exact ih _ (by assumption)
    · rw [ite_eq_right (by omega)]

theorem saveExact (gross : Nat) (xs : List Nat) (fits : gross < 2^256) :
    accumulate (2^256) 0 xs = some gross ↔ xs.sum = gross := by
  rw [noWrap _ _ _ (by decide), Nat.zero_add]
  split <;> simp_all <;> omega

-- Each payment stays in its own currency. No overpayment can hide an
-- underpayment on a different leg by netting a whole batch first.
structure Payment where
  currency : Nat
  gross : Nat
  legs : List Nat

theorem byCurrency (payments : List Payment) (currency : Nat)
    (balanced : ∀ p ∈ payments, p.gross < 2^256 ∧ accumulate (2^256) 0 p.legs = some p.gross) :
    (payments.map (fun p => if p.currency = currency then p.legs.sum else 0)).sum =
    (payments.map (fun p => if p.currency = currency then p.gross else 0)).sum := by
  apply congrArg List.sum
  apply List.map_congr_left
  intro p hp
  obtain ⟨fits, h⟩ := balanced p hp
  rw [(saveExact _ _ fits).mp h]

end Accounting
#print axioms Accounting.cutExact
#print axioms Accounting.bounded
#print axioms Accounting.conserved
#print axioms Accounting.refund
#print axioms Accounting.noWrap
#print axioms Accounting.saveExact
#print axioms Accounting.byCurrency
