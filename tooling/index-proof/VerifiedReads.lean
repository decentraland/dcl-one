import Admission
import Std

namespace VerifiedReads

-- Distinct eligible heights in ascending order, split at checked_through.
-- The SQL limits the second seek by the rows actually returned by the first.
def seek (suffix wrap : List Nat) (limit : Nat) :=
  suffix.take limit ++ wrap.take (limit - (suffix.take limit).length)

theorem page (suffix wrap : List Nat) (limit : Nat) :
    seek suffix wrap limit = (suffix ++ wrap).take limit := by
  simp only [seek, List.length_take, List.take_append]
  congr 2
  omega

theorem lookahead (suffix wrap : List Nat) (size received : Nat) (fits : received ≤ size) :
    let pending := seek suffix wrap (size + 1)
    (pending.take size).take received = (suffix ++ wrap).take received ∧
    (pending.length > received ↔ received < (suffix ++ wrap).length) := by
  simp only [page, List.take_take, List.length_take]
  rw [Nat.min_eq_left (by omega : received ≤ min size (size + 1))]
  exact ⟨rfl, by omega⟩

-- Every successful fenced turn consumes a positive contiguous prefix.
-- During one circuit the unseen tail precedes any already checked heights.
def visits (xs : List Nat) : List Nat → List Nat
  | [] => []
  | k :: ks => xs.take k ++ visits (xs.drop k ++ xs.take k) ks

theorem fair (xs ks : List Nat) (positive : ∀ k ∈ ks, 0 < k)
    (enough : xs.length ≤ ks.length) : ∀ h ∈ xs, h ∈ visits xs ks := by
  suffices aux : ∀ (front back : List Nat), front.length ≤ ks.length →
      ∀ h ∈ front, h ∈ visits (front ++ back) ks by
    simpa using aux xs [] enough
  clear enough
  induction ks with
  | nil => simp_all [visits]
  | cons k ks ih =>
    intro front back len h mem
    have pos := positive k (by simp)
    simp only [List.length_cons] at len
    rw [visits, List.mem_append]
    by_cases early : h ∈ (front ++ back).take k
    · exact Or.inl early
    right
    have split : h ∈ front.take k ++ front.drop k := by simpa using mem
    have late := (List.mem_append.mp split).resolve_left (by
      intro first
      apply early
      rw [List.take_append]
      exact List.mem_append_left _ first)
    rw [List.drop_append, List.append_assoc]
    exact ih (fun n hn => positive n (by simp [hn])) _ _ (by simp; omega) h late

-- An endpoint and the ordered, normalized height/hash pairs form the key.
-- Only complete pins produce a key. Leader replies are checked before send.
structure Key where
  endpoint : String
  pins : List (Nat × Nat)
  deriving DecidableEq

def matchesPins (k : Key) (headers : Nat → Option Admission.Header) :=
  ∀ p ∈ k.pins, ∃ h, headers p.1 = some h ∧ h.height = p.1 ∧ h.hash = p.2

def share (leader follower : Key) (reply : Option (Nat → Option Admission.Header)) :=
  if follower = leader then reply else none

theorem isolated (a b : Key) (reply : Option (Nat → Option Admission.Header))
    (valid : ∀ hs, reply = some hs → matchesPins a hs) (hs : Nat → Option Admission.Header)
    (got : share a b reply = some hs) :
    b.endpoint = a.endpoint ∧ b.pins = a.pins ∧ matchesPins b hs := by
  unfold share at got
  split at got
  · subst b
    exact ⟨rfl, rfl, valid hs got⟩
  · contradiction

-- Both interior completions must precede the closing observation.
-- Failure of either lane has no successful result.
def close (times checkpoint : Option Nat) (closing : Nat) :=
  match times, checkpoint with
  | some t, some c => decide (max t c < closing)
  | _, _ => false

theorem bracket (t c : Option Nat) (stop : Nat) :
    close t c stop = close c t stop ∧
    (close t c stop = true ↔ ∃ x y, t = some x ∧ c = some y ∧ x < stop ∧ y < stop) := by
  cases t <;> cases c <;> simp [close, Nat.max_comm] <;> omega

end VerifiedReads
#print axioms VerifiedReads.page
#print axioms VerifiedReads.lookahead
#print axioms VerifiedReads.fair
#print axioms VerifiedReads.isolated
#print axioms VerifiedReads.bracket
