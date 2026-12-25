import Std

namespace Committee

-- One chain, restricted to its configured contracts. Input order is ascending
-- (block_number, log_index), unique on those keys, as in committee_event.
structure Event where
  height : Nat
  wallet : Nat
  enabled : Bool

def through (h : Nat) (events : List Event) :=
  events.filter (fun e => decide (e.height ≤ h))

def applyEvent (members : Nat → Bool) (e : Event) : Nat → Bool :=
  fun w => if w = e.wallet then e.enabled else members w

def replay (events : List Event) :=
  events.foldl applyEvent (fun _ => false)

-- DISTINCT ON (member) in descending block and log order.
def readLatest (events : List Event) (w : Nat) : Bool :=
  ((events.reverse.find? (fun e => w == e.wallet)).map Event.enabled).getD false

theorem reader_eq_replay (events : List Event) (w : Nat) :
    readLatest events w = replay events w := by
  rw [← List.reverse_reverse events]
  generalize events.reverse = rev
  induction rev with
  | nil => rfl
  | cons e xs ih =>
    unfold readLatest replay at ih ⊢
    simp at ih
    by_cases h : w = e.wallet <;>
      simp [List.foldl_append, applyEvent, h, ih]

theorem rewind (h : Nat) (base orphan : List Event)
    (kept : ∀ e ∈ base, e.height ≤ h)
    (removed : ∀ e ∈ orphan, h < e.height) :
    through h (base ++ orphan) = base := by
  unfold through
  rw [List.filter_append, List.filter_eq_self.mpr, List.filter_eq_nil_iff.mpr]
  · simp
  · intro e he
    simp [Nat.not_le.mpr (removed e he)]
  · intro e he
    simp [kept e he]

-- At any publication height, a replacement branch after a rewind gives
-- exactly the wallet answers of a clean replay, including same-block updates.
theorem reorg (fork published : Nat) (base orphan replacement : List Event)
    (kept : ∀ e ∈ base, e.height ≤ fork)
    (removed : ∀ e ∈ orphan, fork < e.height) (w : Nat) :
    readLatest (through published (through fork (base ++ orphan) ++ replacement)) w =
      replay (through published (base ++ replacement)) w := by
  rw [rewind fork base orphan kept removed, reader_eq_replay]

theorem resume (before after : List Event) :
    after.foldl applyEvent (replay before) = replay (before ++ after) := by
  simp [replay]

end Committee

namespace Walker

-- Whole-second inputs with the two configured min/max intervals in ms.
-- Nat subtraction clips the retrospective bound at genesis.
def back (gap ms : Nat) := (gap * 1000 + ms - 1) / ms

theorem minimalRetreat (gap ms n : Nat) (positive : 0 < ms) :
    back gap ms ≤ n ↔ gap * 1000 ≤ n * ms := by
  unfold back
  rw [Nat.div_le_iff_le_mul positive]
  omega

theorem target (safe stop : Nat) :
    min safe stop ≤ safe ∧ min safe stop ≤ stop ∧
    ∀ n, n ≤ safe → n ≤ stop → n ≤ min safe stop := by
  exact ⟨Nat.min_le_left _ _, Nat.min_le_right _ _, fun _ a b => Nat.le_min.mpr ⟨a, b⟩⟩

-- block_at_or_before computes an unsigned absolute difference before scaling.
theorem gapFits (t anchor : Int) (lo : -(2^63) ≤ t) (hi : anchor < 2^63)
    (earlier : t < anchor) :
    (anchor - t).toNat < 2^64 ∧ (anchor - t).toNat * 1000 < 2^128 := by
  omega

-- time_at_most widens the block count before multiplying. Only the final
-- conversion to a signed 64-bit timestamp can require upper saturation.
theorem forwardFits (blocks ms anchor : Int)
    (height : 0 ≤ blocks ∧ blocks < 2^64)
    (rate : ms = 6000 ∨ ms = 30000)
    (stamp : -(2^63) ≤ anchor ∧ anchor < 2^63) :
    0 ≤ blocks * ms ∧ blocks * ms < 2^127 ∧
    -(2^63) ≤ anchor + blocks * ms / 1000 ∧ anchor + blocks * ms / 1000 < 2^127 := by
  rcases rate with rfl | rfl <;> omega

end Walker

#print axioms Committee.reorg
#print axioms Committee.resume
#print axioms Walker.minimalRetreat
#print axioms Walker.target
#print axioms Walker.gapFits
#print axioms Walker.forwardFits

namespace Cursor

-- One continuously existing cursor row. Each step is a committed transaction
-- or a rollback. Row recreation, generation overflow and lease scheduling
-- are outside the model. Missing progress is distinct from block zero.
structure State where
  generation : Nat
  walked : Nat
  folded : Option Nat
  published : Option Nat

def Ordered (s : State) : Prop :=
  (∀ f, s.folded = some f → f ≤ s.walked) ∧
  (∀ p, s.published = some p → ∃ f, s.folded = some f ∧ p ≤ f)

inductive Step (s : State) : State → Prop
  | claim : Step s {s with generation := s.generation + 1}
  | rollback : Step s s
  | advance (h : Nat) (later : s.walked < h) : Step s {s with walked := h}
  | rewind (h : Nat) (earlier : h ≤ s.walked) :
      Step s {s with walked := h, folded := none, published := none}
  | fold : Step s {s with folded := some s.walked}
  | publish (done : s.folded = some s.walked) :
      Step s {s with published := some s.walked}
  | withdraw : Step s {s with published := none}

theorem preserves {s t : State} (ordered : Ordered s) (step : Step s t) : Ordered t := by
  obtain ⟨hf, hp⟩ := ordered
  cases step with
  | claim | rollback => exact ⟨hf, hp⟩
  | advance _ later => exact ⟨fun f h => Nat.le_trans (hf f h) (Nat.le_of_lt later), hp⟩
  | rewind => simp [Ordered]
  | fold =>
    constructor
    · simp
    · intro p h
      obtain ⟨f, eq, le⟩ := hp p h
      exact ⟨_, rfl, Nat.le_trans le (hf f eq)⟩
  | publish done =>
    refine ⟨hf, ?_⟩
    intro p h
    have eq : s.walked = p := Option.some.inj h
    exact ⟨_, done, by omega⟩
  | withdraw => exact ⟨hf, by simp⟩

-- Arbitrary finite continuations after a takeover, including rewinds to
-- a height that the former worker had already seen.
inductive Trace (s : State) : State → Prop
  | start : Trace s s
  | next {t u} : Trace s t → Step t u → Trace s u

theorem progress {s t : State} (path : Trace s t) :
    s.generation ≤ t.generation ∧ (Ordered s → Ordered t) := by
  induction path with
  | start => exact ⟨Nat.le_refl _, id⟩
  | next _ step ih =>
    refine ⟨Nat.le_trans ih.1 ?_, fun h => preserves (ih.2 h) step⟩
    cases step <;> simp

theorem fenced {s t : State}
    (path : Trace {s with generation := s.generation + 1} t) :
    s.generation ≠ t.generation :=
  Nat.ne_of_lt (progress path).1

end Cursor

#print axioms Cursor.progress
#print axioms Cursor.fenced
