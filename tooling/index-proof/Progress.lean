import Recovery

namespace Progress
open Protocol

-- After stabilization each selected projection eventually completes a
-- nonempty prefix while behind. Arbitrarily many intervening retries may occur.
theorem converge (run : Nat → State) (chain : Chain)
    (stable : ∀ i, (run i).chain = chain)
    (valid : ∀ i, Reachable (run i))
    (walk : ∀ i, (run i).log.length < chain.length →
      ∃ j > i, (run i).log.length < (run j).log.length)
    (publish : ∀ i, (run i).log.length = chain.length →
      ∃ j ≥ i, (run j).log.length = chain.length ∧
        (run j).published = some chain.length ∧ (run j).pending = false)
    (i : Nat) : ∃ j ≥ i, Recovery.image (run j) = Recovery.clean chain := by
  have bound := congrArg List.length (invariant (valid i)).1
  rw [stable, List.length_take] at bound
  by_cases behind : (run i).log.length < chain.length
  · obtain ⟨k, later, more⟩ := walk i behind
    obtain ⟨j, afterK, clean⟩ := converge run chain stable valid walk publish k
    exact ⟨j, by omega, clean⟩
  · obtain ⟨j, later, tip, pub, ack⟩ := publish i (by omega)
    refine ⟨j, later, ?_⟩
    rw [← stable j] at tip pub ⊢
    exact Recovery.atTip _ (valid j) tip pub ack
termination_by chain.length - (run i).log.length
decreasing_by omega

structure Cadence where
  head : Option Nat
  repeats : Nat
  deriving DecidableEq

def delay (base : Nat) (c : Cadence) (idle : Option (Nat × Nat)) : Cadence × Nat :=
  match idle with
  | none => (⟨none, 0⟩, base)
  | some (head, cap) =>
    let n := if c.head = some head then min (c.repeats + 1) 255 else 0
    let factor := if n ≤ 1 then 1 else if n = 2 then 2 else 4
    (⟨some head, n⟩, min (base * factor) (max cap base))

def hint (shared alone eligible : Bool) (head cap : Nat) :=
  if eligible && !shared && !alone then some (head, cap) else none

theorem reset (base head cap : Nat) (c : Cadence) (shared alone eligible : Bool)
    (reset : shared ∨ alone ∨ ¬eligible) :
    delay base c (hint shared alone eligible head cap) = (⟨none, 0⟩, base) := by
  cases shared <;> cases alone <;> cases eligible <;> simp_all [hint, delay]

theorem capped (base head cap : Nat) (c : Cadence) :
    let result := delay base c (some (head, cap))
    base ≤ result.2 ∧ result.2 ≤ max cap base ∧ result.2 ≤ base * 4 ∧
    result.1.repeats ≤ 255 ∧ (c.head ≠ some head → result.2 = base) := by
  simp only [delay]
  by_cases same : c.head = some head
  · simp [same]
    repeat' first | omega | split
  · simp [same] <;> omega

-- Hold the input stream (including retry decisions and timeouts) fixed.
-- Missing sink, queue full, and successful enqueue are distinct outcomes.
inductive Event (α : Type) where
  | input (x : α)
  | record (enabled room : Bool)

structure Trace (σ : Type) where
  value : σ
  seq : Nat
  drops : Nat

def observe {σ α : Type} (step : σ → α → σ) (t : Trace σ) : Event α → Trace σ
  | .input x => {t with value := step t.value x}
  | .record false _ => t
  | .record true room => {t with seq := t.seq + 1, drops := t.drops + if room then 0 else 1}

def erase {α : Type} : Event α → Option α
  | .input x => some x
  | .record .. => none

theorem noninterference {σ α : Type} (step : σ → α → σ) (t : Trace σ) (es : List (Event α)) :
    (es.foldl (observe step) t).value = (es.filterMap erase).foldl step t.value := by
  induction es generalizing t with
  | nil => rfl
  | cons e es ih =>
    cases e with
    | input x => simp [ih, erase, observe]
    | record enabled room => cases enabled <;> simp [List.filterMap_cons, ih, erase, observe]

-- Both writer versions pass through the same database triggers. Restrict
-- the legacy projection to the interval applying && phase != cleanup.
inductive Change where
  | write (cursor : Nat)
  | publication (inserted timeChanged heightChanged complete : Bool) (height : Nat)

abbrev Mark := Option (Bool × Nat)

def update (legacyBusy nftOrder : Bool) (m : Mark) : Change → Mark
  | .write h => some (true, h)
  | .publication ins time block complete h =>
    if complete && (ins || time || block) then
      match m with
      | none => if nftOrder then some (false, h) else none
      | some (pending, through) => some (pending && legacyBusy, through)
    else m

theorem withheld (h : Nat) (es : List Change) :
    ∃ k, es.foldl (update true false) (some (true, h)) = some (true, k) := by
  induction es generalizing h with
  | nil => exact ⟨h, rfl⟩
  | cons e es ih =>
    cases e with
    | write k => exact ih k
    | publication ins time block complete k =>
      simp only [List.foldl_cons, update]
      split <;> exact ih h

theorem upgrade (p : Bool) (others : List Reader.Marker) (h k : Nat) :
    Reader.visible p others (some none) = false ∧
    update false true none (.publication false true false true h) = some (false, h) ∧
    update false true (some (true, k)) (.publication false false false true h) = some (true, k) ∧
    update false true (some (true, k)) (.publication false true false true h) = some (false, k) := by
  simp [Reader.visible, update]

theorem blocked (p : Bool) (others : List Reader.Marker) (h : Nat) (es : List Change) :
    Reader.visible p others (some ((es.foldl (update true false) (some (true, h))).map Prod.fst)) =
      false := by
  obtain ⟨k, eq⟩ := withheld h es
  simp [eq, Reader.visible]

end Progress
#print axioms Progress.converge
#print axioms Progress.reset
#print axioms Progress.capped
#print axioms Progress.noninterference
#print axioms Progress.withheld
#print axioms Progress.upgrade
#print axioms Progress.blocked
