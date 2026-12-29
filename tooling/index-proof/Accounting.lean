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


namespace Accounting

-- Polygon pays the collector if requested or if there are no royalty recipients.
-- Rust checks signed ppm before rounding, and only consults rates for
-- recipients that participate in this trade.
def validRate (rate : Int) : Prop := 0 ≤ rate ∧ rate ≤ (unit : Int)

instance (rate : Int) : Decidable (validRate rate) := by unfold validRate; infer_instance

def allocate (gross : Nat) (feeRate royaltyRate : Int) (count : Nat) (collector : Bool) :=
  if ((collector || count == 0) = true → validRate feeRate) ∧
      (count ≠ 0 → validRate royaltyRate) then
    split gross (if collector || count == 0 then cut gross feeRate.toNat else 0)
      (if count == 0 then 0 else cut gross royaltyRate.toNat) count
  else none

theorem activeRates {g n : Nat} {f r : Int} {collect : Bool} {p : Payout}
    (h : allocate g f r n collect = some p) :
    ((collect = true ∨ n = 0) → validRate f) ∧ (n ≠ 0 → validRate r) := by
  unfold allocate at h
  split at h
  · rename_i ok
    simpa using ok
  · contradiction

def legs (p : Payout) (count : Nat) :=
  [p.fee] ++ List.replicate count p.perRecipient ++ [p.seller, p.retained]

theorem allocation {g n : Nat} {f r : Int} {collect : Bool} {p : Payout}
    (h : allocate g f r n collect = some p) (fits : g < 2^256) :
    accumulate (2^256) 0 (legs p n) = some g := by
  rw [saveExact _ _ fits]
  unfold allocate at h
  split at h
  case isFalse => contradiction
  have eq := (conserved h).1
  unfold total at eq
  simp [legs, List.sum_replicate_nat]
  omega

-- Refund each actual recipient at most what that recipient received.
def refundLegs : List Nat → List Nat → Option (List Nat)
  | [], [] => some []
  | x :: xs, y :: ys =>
    if y ≤ x then (refundLegs xs ys).map ((x - y) :: ·) else none
  | _, _ => none

theorem refunds {xs ys zs : List Nat} (h : refundLegs xs ys = some zs) :
    zs.sum + ys.sum = xs.sum ∧ xs.length = ys.length := by
  induction xs generalizing ys zs with
  | nil => cases ys <;> simp [refundLegs] at h <;> simp [h]
  | cons x xs ih =>
    cases ys with
    | nil => simp [refundLegs] at h
    | cons y ys =>
      by_cases le : y ≤ x
      · cases e : refundLegs xs ys with
        | none => simp [refundLegs, le, e] at h
        | some rest =>
          simp [refundLegs, le, e] at h
          subst zs
          have := ih e
          simp only [List.sum_cons, List.length_cons]
          constructor <;> omega
      · simp [refundLegs, le] at h

end Accounting
#print axioms Accounting.allocation
#print axioms Accounting.refunds
#print axioms Accounting.activeRates
