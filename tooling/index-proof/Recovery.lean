import Reader

namespace Recovery
open Protocol

-- The log, publication height and projected values are visible state.
-- Generation numbers and execution attempts can legitimately differ.
structure Image where
  log : Chain
  rows : View
  published : Option Nat
  pending : Bool

def image (s : State) : Image :=
  ⟨s.log, s.rows, s.published, s.pending⟩

def clean (chain : Chain) : Image :=
  ⟨chain, referenceReplay chain, some chain.length, false⟩

theorem atTip (s : State) (path : Reachable s) (tip : s.log.length = s.chain.length)
    (pub : s.published = some s.chain.length) (ack : s.pending = false) :
    image s = clean s.chain := by
  have rows := (published_index_correct s path _ pub ack).2
  have log := (invariant path).1
  rw [tip, List.take_length] at log
  rw [List.take_length] at rows
  unfold image clean
  rw [log, rows, pub, ack]

def finish (s : State) : State :=
  {s with rows := fold s.log, height := s.log.length, published := some s.log.length, pending := false}

theorem finishPath (s : State) (path : Reachable s) : Reachable (finish s) := by
  let w := {s with rows := fold s.log, height := s.log.length, pending := true}
  have written : Reachable w := by
    simpa [commit, w] using Reachable.transaction s.generation path Commit.write
  simpa [finish, commit, w] using
    Reachable.transaction w.generation written (Commit.publish (show w.height = w.log.length from rfl))

def refill (s : State) : State :=
  {s with log := extend s.chain s.log s.chain.length}

theorem complete (s : State) (path : Reachable s) :
    Reachable (finish (refill s)) ∧ image (finish (refill s)) = clean s.chain := by
  have log := (invariant path).1
  have len := congrArg List.length log
  rw [List.length_take] at len
  have p : Reachable (refill s) ∧ (refill s).log = s.chain := by
    by_cases tip : s.log.length = s.chain.length
    · have eq : refill s = s := by simp [refill, extend, tip]
      rw [eq]
      exact ⟨path, by simpa [tip] using log⟩
    · have more : s.log.length < s.chain.length := by omega
      have step := Reachable.transaction s.generation path (Commit.walk _ more (Nat.le_refl _))
      exact ⟨by simpa [refill, commit] using step,
        by simp [refill, contiguous s.chain s.log _ log more]⟩
  have done := finishPath _ p.1
  have tip : (refill s).log.length = s.chain.length := congrArg List.length p.2
  exact ⟨done, atTip _ done tip (congrArg some tip) rfl⟩

-- A matching header certifies a canonical prefix. With sparse checkpoints
-- or no matches, replay still reaches the same image as an empty database.
theorem replay (s : State) (path : Reachable s) (branch : Chain)
    (matchesAt : Nat → Bool) (candidates : List Nat)
    (sorted : candidates.Pairwise (· ≥ ·))
    (sound : ∀ k, matchesAt k = true → k ≤ s.log.length ∧ s.chain.take k = branch.take k) :
    let reset := {s with chain := branch, log := s.log.take (choose matchesAt candidates),
                         rows := fold [], height := 0, pending := true, published := none}
    Reachable (finish (refill reset)) ∧
      image (finish (refill reset)) = image (finish (refill (init branch))) := by
  have reset := Reachable.transaction s.generation path (recover s branch matchesAt candidates sorted sound)
  simp only [commit, ite_true] at reset
  have recovered := complete _ reset
  have fresh := complete _ (Reachable.initial branch)
  exact ⟨recovered.1, recovered.2.trans fresh.2.symm⟩

end Recovery
#print axioms Recovery.atTip
#print axioms Recovery.replay
