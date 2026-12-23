import Transition
import Reader
import Recovery
import Accounting

namespace Persistence
open Protocol

theorem stale (held : Int) : leaseAllows (some (held + 1)) held = false := by
  simp [leaseAllows]
  omega

theorem cap (limit spent estimate : Nat) :
    admitsWindow true estimate (limit - spent) = true ↔ spent + max estimate 1 ≤ limit := by
  simp [admitsWindow]
  omega


-- A transaction locks one cursor key. The scheduler can advance the
-- generation before the lock, or after release, never while held.
def permits (worker current chain : Nat) (bound : Option Nat) (quarantine : Bool) :=
  worker == current && bound == some chain && !quarantine

theorem fenceAgreement (worker current chain : Nat) (bound : Option Nat) (q : Bool) :
    permits worker current chain bound q =
      (leaseAllows (some current) worker && bound == some chain && !q) := by
  apply Bool.eq_iff_iff.mpr
  simp [permits, leaseAllows]
  grind

def finish (s candidate : State) (worker chain : Nat) (bound : Option Nat)
    (quarantined aborted : Bool) :=
  if !aborted && permits worker s.generation chain bound quarantined then candidate else s

theorem refused (s t : State) (w c : Nat) (b : Option Nat) (q a : Bool)
    (bad : a = true ∨ w ≠ s.generation ∨ b ≠ some c ∨ q = true) :
    finish s t w c b q a = s := by
  rcases bad with h | h | h | h <;> simp [finish, permits, h]

theorem atomic (s t : State) (path : Reachable s) (step : Commit s t)
    (w c : Nat) (b : Option Nat) (q a : Bool) :
    Reachable (finish s t w c b q a) := by
  unfold finish
  split
  · simpa [commit] using Reachable.transaction s.generation path step
  · exact path

-- Transactions can stage different columns. A reader pins a committed
-- snapshot before or after the commit. It cannot mix their columns.
theorem snapshot (s t : State) (path : Reachable s) (step : Commit s t)
    (w c : Nat) (b : Option Nat) (q a after : Bool) (markers : List Reader.Marker) :
    let seen := if after then finish s t w c b q a else s
    Reader.visible seen.published.isSome markers (some (some seen.pending)) = true →
      ∃ h, seen.published = some h ∧ h ≤ seen.log.length ∧
            seen.rows = referenceReplay (seen.chain.take h) := by
  intro seen
  have ok : Reachable seen := by
    unfold seen
    split
    · exact atomic s t path step w c b q a
    · exact path
  exact Reader.safeRead seen ok markers

-- A takeover before the old worker locks wins. In the opposite order
-- the held lock makes takeover follow the accepted transaction.
def claim (s : State) := {s with generation := s.generation + 1}

theorem takeover (s t : State) (path : Reachable s) (step : Commit s t)
    (c : Nat) (first : Bool) :
    let result := if first then finish (claim s) t s.generation c (some c) false false
                  else claim (finish s t s.generation c (some c) false false)
    Reachable result ∧ result.generation = s.generation + 1 ∧
      result.rows = (if first then s.rows else t.rows) := by
  have gen : t.generation = s.generation := by cases step <;> rfl
  have committed : Reachable t := by
    simpa [commit] using Reachable.transaction s.generation path step
  cases first
  · simpa [finish, permits, claim, gen] using Reachable.claim committed
  · simpa [finish, permits, claim] using Reachable.claim path

-- Model ADD COLUMN IF NOT EXISTS diverged_at ... NULL. Distinguish a
-- missing column from a column containing NULL or an existing timestamp.
structure Cursor where
  state : State
  diverged : Option (Option Int)

def upgrade (r : Cursor) : Cursor := {r with diverged := some (r.diverged.getD none)}

theorem migration (r : Cursor) (ok : Reachable r.state) :
    upgrade (upgrade r) = upgrade r ∧ Reachable (upgrade r).state ∧
    Recovery.image (upgrade r).state = Recovery.image r.state ∧
    (upgrade r).diverged = some (r.diverged.getD none) := by
  exact ⟨rfl, ok, rfl, rfl⟩

-- The primary key identifies one payment. Currency and gross must
-- still match the staged read when PostgreSQL acquires the row lock.
-- Payouts are inserted, never replaced. The fold only settles executions
-- whose receipt is unread, so the payment has none yet.
structure Payment where
  currency : Nat
  gross : Nat
  settled : Bool
  payouts : List Nat

def save (stored : Option Payment) (currency gross : Nat) (legs : List Nat)
    (aborted : Bool) : Option Payment :=
  match stored with
  | none => none
  | some p =>
    if p.currency = currency ∧ p.gross = gross ∧
       Accounting.accumulate (2^256) 0 legs = some gross ∧ aborted = false then
      some {p with settled := true, payouts := p.payouts ++ legs}
    else some p

theorem write (p : Payment) (currency gross : Nat) (legs : List Nat) (aborted : Bool)
    (fits : gross < 2^256) (unread : p.payouts = []) :
    save (some p) currency gross legs aborted =
      if p.currency = currency ∧ p.gross = gross ∧ legs.sum = gross ∧ aborted = false
      then some {p with settled := true, payouts := legs} else some p := by
  simp only [save, Accounting.saveExact gross legs fits, unread, List.nil_append]

-- DELETE ... WHERE network = $1 AND block_number > $2. Project the
-- retained network from a relation containing interleaved networks.
def onNet (n : Nat) (rows : List (Nat × Market.Row α)) :=
  (rows.filter (fun r => r.1 == n)).map Prod.snd

def deleteAfter (n k : Nat) (rows : List (Nat × Market.Row α)) :=
  rows.filter fun r => !(r.1 == n && decide (k < r.2.height))

theorem rewind (n k readNet : Nat) (rows : List (Nat × Market.Row α)) :
    onNet readNet (deleteAfter n k rows) =
      if readNet = n then Market.rewind k (onNet n rows) else onNet readNet rows := by
  induction rows with
  | nil => simp [onNet, deleteAfter, Market.rewind]
  | cons r rows ih =>
    have step (net : Nat) (ys : List (Nat × Market.Row α)) :
        onNet net (r :: ys) = if r.1 = net then r.2 :: onNet net ys else onNet net ys := by
      by_cases h : r.1 = net <;> simp [onNet, h]
    rw [show deleteAfter n k (r :: rows) = if r.1 = n ∧ k < r.2.height then
          deleteAfter n k rows else r :: deleteAfter n k rows by
          simp [deleteAfter, List.filter_cons]; split <;> split <;> first | rfl | omega]
    by_cases same : readNet = n
    · subst readNet
      by_cases belongs : r.1 = n <;> by_cases high : k < r.2.height <;>
        simp [step, belongs, high, ih, Market.rewind, Nat.not_le, Nat.le_of_not_gt]
    · by_cases belongs : r.1 = n
      · have other : n ≠ readNet := Ne.symm same
        by_cases high : k < r.2.height <;> simp [step, belongs, high, ih, same, other]
      · simp [step, belongs, ih, same]

theorem branch (n k : Nat) (rows : List (Nat × Market.Row Lifecycle.Action))
    (kept gone next : List (Market.Row Lifecycle.Action))
    (history : onNet n rows = kept ++ gone)
    (lo : ∀ e ∈ kept, e.height ≤ k) (hi : ∀ e ∈ gone, k < e.height) :
    Lifecycle.observe (onNet n (deleteAfter n k rows) ++ next) =
      Lifecycle.replay (kept ++ next) := by
  rw [rewind, ite_eq_left rfl, history, Market.retained k kept gone lo hi, Lifecycle.agreement]

end Persistence
#print axioms Persistence.refused
#print axioms Persistence.atomic
#print axioms Persistence.snapshot
#print axioms Persistence.takeover
#print axioms Persistence.migration
#print axioms Persistence.write
#print axioms Persistence.rewind
#print axioms Persistence.branch
#print axioms Persistence.stale
#print axioms Persistence.cap
#print axioms Persistence.fenceAgreement
