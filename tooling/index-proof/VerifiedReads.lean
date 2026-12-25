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

-- An endpoint and the ordered, normalized height/hash pins form a key.
-- Only complete pins produce one. Replies are checked before they are sent.
abbrev Pin := Nat × Nat
abbrev Headers := Nat → Option Admission.Header

structure Key where
  endpoint : String
  pins : List Pin

def holds (hs : Headers) (p : Pin) :=
  ∃ h, hs p.1 = some h ∧ h.height = p.1 ∧ h.hash = p.2

-- Each peer in turn takes the pins it also holds on the same endpoint.
-- The caller requests what is left.
def claim (endpoint : String) (pins : List Pin) : List Key → List (Key × List Pin) × List Pin
  | [] => ([], pins)
  | peer :: peers =>
    let hit := fun p => peer.endpoint == endpoint && peer.pins.contains p
    let rest := claim endpoint (pins.filter (!hit ·)) peers
    ((peer, pins.filter hit) :: rest.1, rest.2)

-- Every pin has exactly one source.
theorem partition (e : String) (peers : List Key) (pins : List Pin) :
    ((claim e pins peers).1.flatMap (·.2) ++ (claim e pins peers).2).Perm pins := by
  induction peers generalizing pins with
  | nil => simp [claim]
  | cons peer peers ih =>
    simp only [claim, List.flatMap_cons, List.append_assoc]
    exact ((ih _).append_left _).trans (List.filter_append_perm _ _)

-- A peer supplies a height only under the hash the caller asked for.
theorem isolated (e : String) (peers : List Key) (pins : List Pin) :
    ∀ c ∈ (claim e pins peers).1, ∀ p ∈ c.2, c.1.endpoint = e ∧ p ∈ c.1.pins ∧ p ∈ pins := by
  induction peers generalizing pins with
  | nil => simp [claim]
  | cons peer peers ih =>
    intro c mem p hp
    simp only [claim, List.mem_cons] at mem
    rcases mem with rfl | mem
    · simp only [List.mem_filter, Bool.and_eq_true, beq_iff_eq, List.contains_iff_mem] at hp
      exact ⟨hp.2.1, hp.2.2, hp.1⟩
    · have ⟨same, held, wanted⟩ := ih _ c mem p hp
      exact ⟨same, held, (List.mem_filter.mp wanted).1⟩

-- A stalled, failed or cancelled peer has no reply.
def reused (taken : List (Key × List Pin)) (reply : Key → Option Headers) : Headers :=
  fun n => taken.findSome? fun c =>
    if n ∈ c.2.map Prod.fst then (reply c.1).bind (· n) else none

def merge (taken : List (Key × List Pin)) (reply : Key → Option Headers) (fresh : Headers) : Headers :=
  fun n => (reused taken reply n).or (fresh n)

-- Fresh headers join the caller's read of what is left with its retry of pins
-- whose peer failed. Any mix of them and the peer replies satisfies all pins.
theorem merged (e : String) (peers : List Key) (pins : List Pin)
    (reply : Key → Option Headers) (fresh : Headers)
    (distinct : ∀ p ∈ pins, ∀ q ∈ pins, p.1 = q.1 → p = q)
    (checked : ∀ k hs, reply k = some hs → ∀ p ∈ k.pins, holds hs p)
    (own : ∀ p ∈ pins, reused (claim e pins peers).1 reply p.1 = none → holds fresh p) :
    ∀ p ∈ pins, holds (merge (claim e pins peers).1 reply fresh) p := by
  intro p mem
  cases found : reused (claim e pins peers).1 reply p.1 with
  | none =>
    obtain ⟨h, got, fits⟩ := own p mem found
    exact ⟨h, by simp [merge, found, got], fits⟩
  | some h =>
    obtain ⟨c, taken, hit⟩ := List.exists_of_findSome?_eq_some found
    split at hit
    case isFalse => contradiction
    case isTrue named =>
      obtain ⟨q, inside, same⟩ := List.mem_map.mp named
      have ⟨_, held, wanted⟩ := isolated e peers pins c taken q inside
      obtain rfl := distinct q wanted p mem same
      obtain ⟨hs, sent, at_height⟩ := Option.bind_eq_some_iff.mp hit
      obtain ⟨h', got, fits⟩ := checked c.1 hs sent q held
      rw [at_height] at got
      cases got
      exact ⟨h, by simp [merge, found], fits⟩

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
#print axioms VerifiedReads.partition
#print axioms VerifiedReads.isolated
#print axioms VerifiedReads.merged
#print axioms VerifiedReads.bracket
