namespace Routing

-- A member has a disjunction of address / first-topic clauses. Absent
-- constraints take even a LOG0. Positional filters requiring solo reads
-- are excluded by the Rust filter constructor.
structure Log where
  address : String
  topic : Option String
  height : Nat
  index : Nat
  ordinal : Nat

structure Clause where
  address : String
  topics : Option (List String)

abbrev Member := List Clause

-- Membership is independent of the set representation. The empty set
-- denotes a missing address. None is a wildcard including a topicless log.
abbrev Topics := Option (List String)

def accepts (ts : Topics) (t : Option String) :=
  ts.all (fun xs => t.any (fun x => xs.contains x))

def merge : Topics → Topics → Topics
  | some a, some b => some (a ++ b)
  | _, _ => none

theorem mergeTopics (a b : Topics) (t : Option String) :
    accepts (merge a b) t = (accepts a t || accepts b t) := by
  cases a <;> cases b <;> cases t <;> simp [merge, accepts]

def atAddress (a : String) (c : Clause) : Topics :=
  if c.address == a then c.topics else some []

def compile (a : String) (cs : Member) :=
  cs.foldl (fun acc c => merge acc (atAddress a c)) (some [])

def takes (m : Member) (l : Log) : Bool :=
  m.any fun c => c.address == l.address &&
    accepts c.topics l.topic

def union (members : List Member) (l : Log) := members.any (fun m => takes m l)

theorem compiled (ms : List Member) (l : Log) :
    accepts (compile l.address ms.flatten) l.topic = union ms l := by
  have aux (cs : Member) (initial : Topics) :
      accepts (cs.foldl (fun acc c => merge acc (atAddress l.address c)) initial) l.topic =
      (accepts initial l.topic || takes cs l) := by
    induction cs generalizing initial with
    | nil => simp [takes]
    | cons c cs ih =>
      rw [List.foldl_cons, ih, mergeTopics]
      by_cases h : c.address = l.address
      · simp [atAddress, h, takes, Bool.or_assoc]
      · have empty : accepts (some []) l.topic = false := by cases l.topic <;> simp [accepts]
        have miss : (c.address == l.address) = false := by simp [h]
        simp [atAddress, miss, takes, empty]
  unfold compile
  rw [aux]
  have empty : accepts (some []) l.topic = false := by cases l.topic <;> simp [accepts]
  simp [empty, takes, union, List.any_flatten]

-- Equality of lists includes order, repetitions and payload identity
-- (the ordinal points back to the original log). No disjointness required.
theorem solo (members : List Member) (m : Member) (hit : m ∈ members) (xs : List Log) :
    (xs.filter (union members)).filter (takes m) = xs.filter (takes m) := by
  induction xs with
  | nil => rfl
  | cons x xs ih =>
    by_cases h : takes m x = true
    · have u : union members x = true := List.any_eq_true.mpr ⟨m, hit, h⟩
      simp [u, h, ih]
    · cases hu : union members x <;> simp [hu, h, ih]

theorem grouped (members : List Member) (xs : List Log) :
    members.map (fun m => (xs.filter (union members)).filter (takes m)) =
      members.map (fun m => xs.filter (takes m)) := by
  exact List.map_congr_left (fun m h => solo members m h xs)

-- Restrict to the shorter covered height before splitting the batch.
theorem clipped (members : List Member) (m : Member) (hit : m ∈ members)
    (xs : List Log) (endHeight : Nat) :
    ((xs.filter (union members)).filter (fun e => decide (e.height ≤ endHeight))).filter (takes m) =
    (xs.filter (fun e => decide (e.height ≤ endHeight))).filter (takes m) := by
  have swap (p q : Log → Bool) : (xs.filter p).filter q = (xs.filter q).filter p := by
    simp only [List.filter_filter]
    exact congrArg (fun f => xs.filter f) (funext fun _ => Bool.and_comm _ _)
  rw [swap (union members), solo members m hit]

-- Parse the unsigned RPC subset. Preserve leading zeroes in byte strings,
-- but erase them in quantities. The signed database bound is inclusive.
def digit (c : Char) : Option Nat :=
  if '0' ≤ c ∧ c ≤ '9' then some (c.toNat - 48)
  else if 'a' ≤ c ∧ c ≤ 'f' then some (c.toNat - 87)
  else if 'A' ≤ c ∧ c ≤ 'F' then some (c.toNat - 55)
  else none

def parse (acc : Nat) : List Char → Option Nat
  | [] => some acc
  | c :: cs => (digit c).bind (fun d => parse (16 * acc + d) cs)

def quantity (s : String) : Option Nat := do
  let '0' :: 'x' :: c :: cs := s.toList | none
  let n ← parse 0 (c :: cs)
  if n < 2^63 then some n else none

def value : List Nat → Nat
  | [] => 0
  | d :: ds => d * 16^ds.length + value ds

theorem decode (cs : List Char) (ds : List Nat) (h : cs.mapM digit = some ds) (a : Nat) :
    parse a cs = some (a * 16^ds.length + value ds) := by
  induction cs generalizing ds a with
  | nil =>
    simp at h
    subst ds
    simp [parse, value]
  | cons c cs ih =>
    cases hd : digit c with
    | none => simp [List.mapM_cons, hd] at h
    | some d =>
      cases ht : cs.mapM digit with
      | none => simp [List.mapM_cons, hd, ht] at h
      | some tail =>
        simp [List.mapM_cons, hd, ht] at h
        subst ds
        simp only [parse, hd, Option.bind_some, ih tail ht, value, List.length_cons,
                   Nat.pow_succ, Nat.add_mul, Nat.add_assoc]
        ac_rfl

theorem padded (cs : List Char) : parse 0 ('0' :: cs) = parse 0 cs := by rfl

-- Every accepted input has exactly one prefix and a nonempty digit
-- sequence. A sign or second prefix would introduce a non-hex digit.
theorem quantityForm (s : String) (n : Nat) (h : quantity s = some n) :
    ∃ c cs, s.toList = '0' :: 'x' :: c :: cs ∧ ∀ d ∈ c :: cs, (digit d).isSome := by
  have digits (xs : List Char) (a v : Nat) (ok : parse a xs = some v) :
      ∀ d ∈ xs, (digit d).isSome := by
    induction xs generalizing a with
    | nil => simp
    | cons x xs ih =>
      cases dx : digit x with
      | none => simp [parse, dx] at ok
      | some b =>
        simp [parse, dx] at ok
        exact List.forall_mem_cons.mpr ⟨by simp [dx], ih _ ok⟩
  unfold quantity at h
  split at h
  · rename_i c cs form
    refine ⟨c, cs, form, ?_⟩
    cases parsed : parse 0 (c :: cs) with
    | none => simp [parsed] at h
    | some v => exact digits _ _ _ parsed
  · contradiction

theorem bounded (s : String) (n : Nat) (h : quantity s = some n) : n < 2^63 := by
  unfold quantity at h
  split at h
  · rename_i c cs _
    cases h' : parse 0 (c :: cs) with
    | none => simp [h'] at h
    | some v =>
      by_cases hv : v < 2^63 <;> simp [h', hv] at h
      omega
  · contradiction
end Routing
#print axioms Routing.solo
#print axioms Routing.grouped
#print axioms Routing.clipped
#print axioms Routing.decode
#print axioms Routing.padded
#print axioms Routing.bounded
#print axioms Routing.mergeTopics
#print axioms Routing.compiled
#print axioms Routing.quantityForm
