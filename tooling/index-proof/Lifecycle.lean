import Market

namespace Lifecycle
open Market

-- One token, any number of bidders. Creation supersedes the previous bid.
inductive Action where
  | transfer (to : Nat)
  | create (bidder : Nat)
  | accept (bidder : Nat)
  | cancel (bidder : Nat)
  | empty
  deriving DecidableEq

def event (who : Nat) : Action → Option Bid.Event
  | .accept w => some (if w = who then .accepted else .otherAccepted)
  | .cancel w => if w = who then some .cancelled else none
  | _ => none

def bidStep (who : Nat) (old : Option Bid.Status) (a : Action) :=
  if a = .create who then some Bid.Status.active
  else match event who a with
    | some e => old.map (fun s => Bid.step s e)
    | none => old

-- Select the suffix after the latest creation for this bidder, then keep
-- only events that can affect this bidder's status.
def suffix (who : Nat) (xs : List (Row Action)) :=
  if xs.any (fun r => decide (r.value = .create who)) then
    some ((xs.reverse.takeWhile (fun r => decide (r.value ≠ .create who))).reverse.filterMap
      (fun r => (event who r.value).map (Row.mk r.height)))
  else none

theorem suffix_append (who : Nat) (xs : List (Row Action)) (r : Row Action) :
    suffix who (xs ++ [r]) =
      if r.value = .create who then some []
      else (suffix who xs).map (fun ys => ys ++
        ((event who r.value).map (Row.mk r.height)).toList) := by
  unfold suffix
  by_cases h : r.value = .create who
  · simp [h]
  · cases e : event who r.value <;> simp [h, e] <;> split <;> simp

def bid (who : Nat) (xs : List (Row Action)) := (suffix who xs).map Bid.query

theorem lifecycle (who : Nat) (xs : List (Row Action)) :
    bid who xs = xs.foldl (fun old r => bidStep who old r.value) none := by
  rw [← List.reverse_reverse xs]
  generalize xs.reverse = rev
  induction rev with
  | nil => rfl
  | cons r rs ih =>
    rw [List.reverse_cons, List.foldl_append, ← ih]
    unfold bid
    rw [suffix_append]
    by_cases h : r.value = .create who
    · simp [h, bidStep, Bid.query]
    · cases hs : suffix who rs.reverse <;> cases he : event who r.value <;>
        simp [h, bidStep, he, Bid.status, Bid.replay, List.foldl_append]

def recipient : Action → Option (Option Nat)
  | .transfer w => owner 0 ⟨0, w⟩
  | _ => none

structure Result where
  ownership : Option (Row (Option Nat))
  bids : Nat → Option Bid.Status

def observe (xs : List (Row Action)) : Result :=
  ⟨descending recipient xs, fun w => bid w xs⟩

def replay (xs : List (Row Action)) : Result :=
  ⟨latest recipient xs, fun w => xs.foldl (fun old r => bidStep w old r.value) none⟩

theorem agreement (xs : List (Row Action)) : observe xs = replay xs := by
  unfold observe replay
  rw [lookup]
  exact congrArg (Result.mk _) (funext (fun w => lifecycle w xs))

end Lifecycle
#print axioms Lifecycle.agreement
