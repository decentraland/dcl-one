import Transition
import Accounting

namespace Admission

-- Hashes are normalized before comparison. The closing witness covers
-- the requested tip, even when the provider returned a shorter window.
structure Header where
  height : Nat
  hash : Nat
  time : Nat
  deriving DecidableEq

structure Evidence where
  height : Nat
  hash : Option Nat
  time : Option Nat

def agrees (h : Header) (e : Evidence) : Prop :=
  e.height = h.height → (∀ x, e.hash = some x → x = h.hash) ∧
                         (∀ t, e.time = some t → t = h.time)

def accept (opening closing reached : Header) (tip last : Nat) (xs : List Evidence)
    (resolved : Option Nat) : Prop :=
  opening.height = tip ∧ opening = closing ∧ reached.height = last ∧ last ≤ tip ∧
  (∀ e ∈ xs, e.height ≤ last) ∧
  (∀ e ∈ xs.reverse.takeWhile (fun e => e.height == last), agrees reached e) ∧
  (∀ t, resolved = some t → t = reached.time)

-- check_coverage establishes ordered heights. Thus the trailing scan
-- checks every log at the reached height, even across omitted fields.
theorem trailing (xs : List Evidence) (last : Nat)
    (sorted : xs.Pairwise (fun a b => b.height ≤ a.height))
    (bound : ∀ e ∈ xs, e.height ≤ last) (e : Evidence) (mem : e ∈ xs) (eq : e.height = last) :
    e ∈ xs.takeWhile (fun x => x.height == last) := by
  induction xs with
  | nil => contradiction
  | cons y ys ih =>
    obtain ⟨prior, tail⟩ := List.pairwise_cons.mp sorted
    have top := bound y (by simp)
    rcases List.mem_cons.mp mem with rfl | h
    · simp [eq]
    · have lower := prior e h
      have same : y.height = last := by omega
      have rest := ih tail (fun a ha => bound a (by simp [ha])) h
      simp [same, rest]

theorem endEvidence (a b h : Header) (tip last : Nat) (xs : List Evidence) (t : Option Nat)
    (ordered : xs.Pairwise (fun x y => x.height ≤ y.height))
    (ok : accept a b h tip last xs t) :
    a = b ∧ h.height = last ∧ (∀ v, t = some v → v = h.time) ∧ ∀ e ∈ xs, agrees h e := by
  obtain ⟨_, stable, ht, _, bounds, checked, time⟩ := ok
  refine ⟨stable, ht, time, ?_⟩
  intro e he atEnd
  have rev : xs.reverse.Pairwise (fun x y => y.height ≤ x.height) := by
    simpa using List.pairwise_reverse.mpr ordered
  exact checked e (trailing xs.reverse last rev (by simpa using bounds) e
    (by simpa using he) (atEnd.trans ht)) atEnd

-- Each field denotes the full corresponding SQL value (including lists
-- and optional values), with injective identifiers for structured values.
structure Inputs where
  epochs : Nat
  revisions : Nat
  late : Nat
  collections : Nat
  pending : Nat
  factory : Option Nat
  marker : Option Nat
  deriving DecidableEq

def unchanged (s t : Inputs) (to common : Nat) :=
  stagedHistory (s.epochs == t.epochs) (s.revisions == t.revisions)
    (s.late == t.late) (s.collections == t.collections) (decide (to ≤ common)) &&
    s.pending == t.pending && s.factory == t.factory && s.marker == t.marker

theorem locked (s t : Inputs) (to common : Nat) :
    unchanged s t to common = true ↔ s = t ∧ to ≤ common := by
  cases s
  cases t
  simp [unchanged, stagedHistory]
  grind

def publish (s t : Inputs) (to common held : Nat) (current : Option Nat)
    (cancel expired renew fresh : Bool) :=
  unchanged s t to common && current == some held && !cancel && !expired && (!renew || fresh)

-- The result includes all ledger changes and the publication marker.
-- The evidence is fixed and the fold deterministic for a given input.
theorem serial {α : Type} (fold : Inputs → α) (old : α) (s t : Inputs)
    (to common held : Nat) (current : Option Nat) (cancel expired renew fresh : Bool) :
    (if publish s t to common held current cancel expired renew fresh then fold s else old) =
    if s = t ∧ to ≤ common ∧ current = some held ∧ cancel = false ∧ expired = false ∧
       (renew = true → fresh = true) then fold t else old := by
  simp only [publish, Bool.and_eq_true, locked, beq_iff_eq, Bool.not_eq_true', Bool.or_eq_true]
  split <;> split <;> grind

-- Execution identity includes the transaction hash and venue. The SQL
-- creator update must match one asset and its verified issue witness.
structure Batch where
  executions : List Nat
  creators : List Nat
  payments : List Accounting.Payment
  splits : List (List Nat)

def ready (expected : List Nat) (b : Batch) : Prop :=
  b.executions = expected ∧ (∀ hits ∈ b.creators, hits = 1) ∧
  b.payments.length = b.splits.length ∧
  ∀ pair ∈ b.payments.zip b.splits, pair.1.gross < 2^256 ∧
    Accounting.accumulate (2^256) 0 pair.2 = some pair.1.gross

theorem settlement (expected : List Nat) (b : Batch) (ok : ready expected b) :
    b.executions = expected ∧ (∀ hits ∈ b.creators, hits = 1) ∧
    (b.payments.zip b.splits).map Prod.fst = b.payments ∧
    (b.payments.zip b.splits).map Prod.snd = b.splits ∧
    ∀ pair ∈ b.payments.zip b.splits, pair.2.sum = pair.1.gross := by
  obtain ⟨ex, cr, len, checked⟩ := ok
  refine ⟨ex, cr, ?_, ?_, ?_⟩
  · simp [List.map_fst_zip, len]
  · simp [List.map_snd_zip, ← len]
  · intro pair mem
    obtain ⟨fits, saved⟩ := checked pair mem
    exact (Accounting.saveExact _ _ fits).mp saved

-- Cancelling before the session mutex leaves siblings alone. Dropping
-- an unfinished LockChange invalidates all guards on that session.
structure Session where
  connected : Bool
  owners : List Nat
  generation : Nat

def interrupt (s : Session) (started : Bool) :=
  if started then {s with connected := false, owners := []} else s

def canWrite (s : Session) (id generation : Nat) :=
  s.connected && s.owners.contains id && s.generation == generation

theorem interrupted (s : Session) (id held : Nat) (started : Bool) :
    canWrite (interrupt s started) id held = (!started && canWrite s id held) := by
  cases started <;> simp [interrupt, canWrite]

theorem takeover (old next : Session) (id held : Nat)
    (prior : canWrite old id held) (newer : old.generation < next.generation) :
    canWrite next id held = false := by
  simp [canWrite] at prior ⊢
  grind

end Admission
#print axioms Admission.endEvidence
#print axioms Admission.locked
#print axioms Admission.serial
#print axioms Admission.settlement
#print axioms Admission.interrupted
#print axioms Admission.takeover
