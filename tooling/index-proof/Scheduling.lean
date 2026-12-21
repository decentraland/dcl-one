import Transition
import Std

namespace Scheduling

-- A task ID represents all slots recorded together by the supervisor.
-- Follow-up closes and hints are separate dispatches after settlement.
structure Slot where
  task : Option Nat
  lease : Option Nat
  checkpoint : Option Nat

inductive Result where
  | success (checkpoint : Option Nat)
  | lost
  | panic

def finish (s : Slot) (r : Result) (stop : Bool) : Slot :=
  if stop then ⟨none, none, none⟩ else
  match r with
  | .success c => ⟨none, s.lease, c⟩
  | .lost => ⟨none, none, none⟩
  | .panic => ⟨none, s.lease, none⟩

def settle (slots : Nat → Slot) (task : Nat) (out : Nat → Result) (stop : Bool) (i : Nat) :=
  if (slots i).task = some task then finish (slots i) (out i) stop else slots i

theorem recovered (s : Nat → Slot) (t i : Nat) (r : Nat → Result) (stop : Bool)
    (assigned : (s i).task = some t) :
    (settle s t r stop i).task = none ∧
    ((stop = true ∨ r i = .lost) → (settle s t r stop i).lease = none) ∧
    (r i = .panic → (settle s t r stop i).checkpoint = none) := by
  simp only [settle, ite_eq_left assigned]
  cases r i <;> cases stop <;> simp [finish]

theorem independent (s : Nat → Slot) (a b : Nat) (ra rb : Nat → Result) (stop : Bool)
    (distinct : a ≠ b) :
    settle (settle s a ra stop) b rb stop = settle (settle s b rb stop) a ra stop := by
  funext i
  have idle (x : Slot) (r : Result) : (finish x r stop).task = none := by
    cases stop <;> cases r <;> rfl
  by_cases ha : (s i).task = some a
  · simp [settle, ha, distinct, idle]
  by_cases hb : (s i).task = some b
  · simp [settle, hb, Ne.symm distinct, idle]
  simp [settle, ha, hb]

structure Budget where
  left : Nat
  paid : Bool

def admits (b : Budget) (n : Nat) := !b.paid || decide (max n 1 ≤ b.left)
def charge (b : Budget) (n : Nat) : Budget := ⟨b.left - n, b.paid || decide (n > 0)⟩

theorem strict (b : Budget) (n : Nat) (used : b.paid) (ok : admits b n) :
    n + (charge b n).left = b.left ∧ 0 < b.left := by
  simp [admits, used] at ok
  simp only [charge]
  omega

inductive Next where
  | shared
  | fallback (b : Budget)
  | spending
  | solo

def joinable (s : Slot) (next : Next) (atBlock now due : Nat)
    (invited : Bool) (healthy : Nat → Bool) : Prop :=
  s.task = none ∧ (due ≤ now ∨ invited) ∧
  (match next with | .shared => s.checkpoint | _ => none) = some atBlock ∧
  ∃ a, s.lease = some a ∧ healthy a

theorem isolation (s : Slot) (next : Next) (block now due : Nat)
    (invite : Bool) (healthy : Nat → Bool)
    (ok : joinable s next block now due invite healthy) :
    next = .shared ∧ s.checkpoint = some block ∧ s.task = none ∧
    (∃ a, s.lease = some a ∧ healthy a) ∧
    ¬joinable (finish s .lost false) next block now due invite healthy := by
  cases next <;> simp [joinable, finish] at * <;> grind

def beginPass (next : Next) (fresh : Budget) :=
  match next with
  | .fallback b => (Next.spending, b)
  | other => (other, fresh)

def afterSolo (n : Next) (alone : Bool) : Next :=
  match n with
  | .spending => .solo
  | _ => if alone then .solo else .shared

theorem fallback (b fresh : Budget) (n : Nat) (alone : Bool) :
    let first := beginPass (.fallback (charge b n)) fresh
    first.2.left ≤ b.left ∧
    (n > 0 → first.2.paid = true) ∧
    (n ≥ b.left → n > 0 → ∀ cost, admits first.2 cost = false) ∧
    beginPass (afterSolo first.1 alone) fresh = (.solo, fresh) ∧
    afterSolo .solo false = .shared := by
  simp [beginPass, afterSolo, charge, admits]
  grind

def extend (idle stop expires now : Nat) :=
  if now < expires then min (now + idle) stop else expires

theorem cappedRenewals (idle stop expires : Nat) (progress : List Nat)
    (bounded : expires ≤ stop) :
    progress.foldl (extend idle stop) expires ≤ stop := by
  induction progress generalizing expires with
  | nil => exact bounded
  | cons t ts ih =>
    apply ih
    unfold extend
    split <;> omega

theorem deadline (start idle now : Nat) (progress : List Nat) :
    let stop := start + idle * 5
    let final := progress.foldl (extend idle stop) (start + idle)
    final ≤ stop ∧
    (now ≥ final → extend idle stop final now = final) ∧
    (now < final → extend idle stop final now = min (now + idle) stop) := by
  refine ⟨cappedRenewals _ _ _ _ (by omega), ?_⟩
  simp only [extend]
  grind

-- Conflict update. Both generation columns use this same CASE expression.
theorem invalidate (old fresh : Nat) (unique : fresh ≠ old)
    (same appendOnly prices sellers creators payments buyers absent visible : Bool) :
    (if rotate same appendOnly prices sellers creators payments buyers absent visible
      then fresh else old) = old ↔
      (same ∨ appendOnly) ∧ ¬prices ∧ ¬sellers ∧ ¬creators ∧ ¬payments ∧ ¬buyers ∧
      (absent → ¬visible) := by
  simp [rotate, unique]
  grind

inductive Poll where
  | ready | timeout | wait

def poll (ready : Bool) (now idleEnd stop : Nat) :=
  if ready then Poll.ready else if now ≥ stop ∨ now ≥ idleEnd then .timeout else .wait

theorem wake (ready : Bool) (now idleEnd stop : Nat) :
    poll ready now idleEnd stop = .wait ↔
    ready = false ∧ now < min idleEnd stop := by
  cases ready <;> simp [poll] <;> grind

end Scheduling
#print axioms Scheduling.isolation
#print axioms Scheduling.wake
#print axioms Scheduling.recovered
#print axioms Scheduling.independent
#print axioms Scheduling.strict
#print axioms Scheduling.fallback
#print axioms Scheduling.deadline
#print axioms Scheduling.invalidate
