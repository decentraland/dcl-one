import Std

/-!
One Credits wallet, its credits and their uses on the chain.

* `ledger`: the balance is never negative, it is what was topped up less the
  debits and the charge-backs, and it covers every open pledge but for what a
  charge-back took.
* `granted`: a pledge is granted only if it fits in the balance less what the
  wallet holds and owes.
* `bounded`: the uses the chain accepts cost at most what was topped up (money
  charged back later included), plus `short`, plus the charges of credits used
  although their hold had ended. `short` is exactly what the uses cost above the
  charges and is not debited (`Good.exact`): the headroom left unpaid and every
  use not settled.
* `withinToppedUp`: given that no use is found below the last `reread` blocks of a
  published fold, that last part is zero, and `short` is at most each credit's signed value and one
  credit for each of its uses. So with every use settled and no headroom unpaid,
  the uses cost at most what was topped up. `Debt.pays` is about getting there: a
  wallet that can pay is debited for each use and each headroom left unpaid.
* `pastExpiry`: given the same, the sweep ends the hold of a credit that was handed
  out only past its expiry: no use of it exists, read or not, and no later block
  accepts one. `foldTime` is why the time of the fold itself is too late a bound.

Waiting for #6384: what a wallet owes, and the hold that a use keeps.
Waiting for #6414: the sweep's bound, `closed_block_time`; `main` takes the fold's time.

Also assumed: block times never go back; the chain adds no use at or below a
published block, nor of a signature still withheld; the contract keeps a credit's
uses within its signed value, and the price of each rounds up by less than one
credit. Every credit here is of the cursor's manager. A reservation is one step,
so a use stored during it counts as read after it. Prices are given. Amounts are
cents: a charge is whole credits (`charge_for_quote`), so a credit's hold is its
charge, and `floor(available * 10)` compares as the exact balance does.
-/
namespace Wallet

def total (f : α → Nat) (xs : List α) : Nat := (xs.map f).sum

theorem totalSet (f : α → Nat) {xs : List α} {i : Nat} {x : α} (y : α)
    (h : xs[i]? = some x) : total f (xs.set i y) + f x = total f xs + f y := by
  induction xs generalizing i with
  | nil => simp at h
  | cons a as ih =>
    cases i with
    | zero => simp at h; subst h; simp [total]; omega
    | succ i => simp at h; have := ih h; simp [total] at *; omega

theorem totalLe {f g : α → Nat} {xs : List α} (h : ∀ x ∈ xs, f x ≤ g x) :
    total f xs ≤ total g xs := by
  induction xs with
  | nil => simp [total]
  | cons a as ih =>
    have := h a (by simp)
    have := ih fun x hx => h x (by simp [hx])
    simp [total] at *; omega

theorem totalAdd (f g : α → Nat) (xs : List α) :
    total (fun x => f x + g x) xs = total f xs + total g xs := by
  induction xs with
  | nil => rfl
  | cons a as ih => simp [total] at *; omega

inductive Phase where
  | mined | read | settled
  deriving DecidableEq

/-- One CreditUsed log. `above` is its price beside its credit's charge: the
headroom of the use that pays the charge, all of any other. -/
structure Use where
  block : Nat
  above : Nat
  phase : Phase := .mined
  deriving DecidableEq

inductive Status where
  | authorized | retired | consumed | expired | released
  deriving DecidableEq

-- authorize.rs LIVE_STATUSES
def Status.live (s : Status) : Bool := s == .authorized || s == .retired
def Status.ended (s : Status) : Bool := s == .expired || s == .released

/-- One row of `credits.authorizations`, its uses in the order of the chain. `cap`
is the signed value, in cents. `withheld` is `signature_withheld`: the credit
exists nowhere else yet. It is `consumed` once a use paid its charge; `unpaid` is
that use's `unpaid_credits`. -/
structure Credit where
  charge : Nat
  expires : Nat
  cap : Nat := 0
  withheld : Bool := false
  status : Status := .authorized
  uses : List Use := []
  paid : Nat := 0
  unpaid : Nat := 0
  deriving DecidableEq

def hold (c : Credit) : Nat := if c.status.live then c.charge else 0

/-- What a credit's uses cost above its charge. No hold covers it. -/
def extra (c : Credit) : Nat := total Use.above c.uses

/-- The part of `extra` not debited. -/
def Use.left (u : Use) : Nat := if u.phase = .settled then 0 else u.above
def short (c : Credit) : Nat := c.unpaid + total Use.left c.uses

-- owed_cents: the headroom left unpaid and the uses not settled, with the charge
-- when neither a settled use nor a hold covers it
def owed (c : Credit) : Nat :=
  let left := c.uses.filter (·.phase == .read)
  c.unpaid + total Use.above left +
    if left ≠ [] ∧ c.status.ended then c.charge else 0

/-- `folded` is `folded_block`, `final` the highest block a fold was published
at, `blocked` is `is_blocked_for_claiming`. -/
structure State where
  balance : Int := 0
  topped : Nat := 0
  reversed : Nat := 0
  blocked : Bool := false
  credits : List Credit := []
  final : Nat := 0
  folded : Option Nat := none
  deriving DecidableEq

def held (s : State) : Nat := total hold s.credits
def owes (s : State) : Nat := total owed s.credits
def live (s : State) : Nat := s.credits.countP (·.status.live)
def spendable (s : State) : Int := s.balance - held s - owes s

-- REREAD_BLOCKS: a pass reads the last blocks again for uses that it missed
def reread : Nat := 128

/-- The chain's block times, and the guards. Each `false`, and a `margin` of 0, takes
one away, for the counterexamples. -/
structure Rules where
  time : Nat → Nat
  -- fold_bound_sql: the sweep waits for the index, not for the clock alone
  waits : Bool := true
  -- closed_block: the sweep's bound is that far below the fold
  margin : Nat := reread
  -- expiry_ctes: a credit with a use in `credits.usages` keeps its hold
  keeps : Bool := true
  -- owed_cents: what the wallet owes is not spendable
  debts : Bool := true
  -- a published fold has read every use but some of the last `reread` blocks
  complete : Bool := true

structure Rules.Sound (r : Rules) : Prop where
  ordered : ∀ a b, a ≤ b → r.time a ≤ r.time b
  waits : r.waits = true
  margin : r.margin = reread
  keeps : r.keeps = true
  complete : r.complete = true

def maxLive : Nat := 10

-- reserve_credit_group under the wallet's lock, after its replay checks
def grants (r : Rules) (s : State) (charge : Nat) : Bool :=
  !s.blocked && decide (live s < maxLive) &&
    decide ((charge : Int) ≤ s.balance - held s - if r.debts then owes s else 0)

-- expiry_ctes: `expires_at <= LEAST(now, closed_block_time)`, and by the clock for
-- a signature that never left. No fold, or another manager's, is `-infinity`.
def lapses (r : Rules) (folded : Option Nat) (now : Nat) (c : Credit) : Bool :=
  c.status.live && decide (c.expires ≤ now) &&
    (c.withheld || !r.waits || folded.any fun b => decide (c.expires ≤ r.time (b - r.margin))) &&
    (!r.keeps || c.uses.all (·.phase == .mined))

def lapsed (c : Credit) : Status :=
  if c.status == .retired || c.withheld then .released else .expired

-- settle_in_tx: a debit of zero moves nothing; one without a hold leaves what the
-- other open credits hold
def covers (balance : Int) (others amount : Nat) (wasHeld : Bool) : Bool :=
  amount == 0 || decide ((amount : Int) + (if wasHeld then 0 else others : Nat) ≤ balance)

def mark (phase : Phase) (k : Nat) (uses : List Use) : List Use :=
  match uses[k]? with
  | none => uses
  | some u => uses.set k { u with phase }

-- What a debit takes, then what it takes behind a savepoint. settle_usage: the
-- charge and the headroom of the first use settled, the price of any other.
-- settle_headroom: of a use settled already, the headroom left unpaid.
def due (c : Credit) (u : Use) : Nat × Nat :=
  if c.status ≠ .consumed then (c.charge, u.above)
  else if u.phase = .settled then (0, c.unpaid) else (u.above, 0)

def settle (s : State) (i k : Nat) : State :=
  match s.credits[i]? with
  | none => s
  | some c => match c.uses[k]? with
    | none => s
    | some u =>
      let others := held s - hold c
      let (price, head) := due c u
      -- not read, nothing left to retry, deferred behind another use, or refused
      if u.phase = .mined ∨ (u.phase = .settled ∧ c.unpaid = 0) ∨
          (u.phase = .read ∧ (c.uses.take k).any (·.phase == .read)) ∨
          !covers s.balance others price c.status.live then s
      else
        let full := covers (s.balance - price) others head false
        let p := price + if full then head else 0
        { s with
          balance := s.balance - p
          credits := s.credits.set i { c with
            status := .consumed, uses := mark .settled k c.uses, paid := c.paid + p
            unpaid := (if u.phase = .settled then 0 else c.unpaid) + if full then 0 else head } }

inductive Event where
  | topUp (amount : Nat)
  /-- A charge-back or an operator's debit: down to zero, whatever is held. -/
  | reverse (amount : Nat) (blocks : Bool)
  | unblock
  | reserve (charge cap expires : Nat) (withheld : Bool)
  /-- A withheld signature is handed out. -/
  | issue (i : Nat)
  | cancel (i : Nat)
  /-- The chain accepts a use, whatever this database says of the credit. -/
  | mine (i block above : Nat)
  /-- The index stores the use. -/
  | read (i k : Nat)
  | publish (block : Nat)
  /-- A replay takes the fold back and keeps the uses read. -/
  | replay
  | sweep (i now : Nat)
  | settle (i k : Nat)

def onCredit (s : State) (i : Nat) (guard : Credit → Bool) (f : Credit → Credit) : State :=
  match s.credits[i]? with
  | none => s
  | some c => if guard c then { s with credits := s.credits.set i (f c) } else s

/-- An event whose guard fails changes nothing: the transaction rolls back. -/
def step (r : Rules) (s : State) : Event → State
  | .topUp n => { s with balance := s.balance + n, topped := s.topped + n }
  | .reverse n blocks =>
    let removed := min n s.balance.toNat
    { s with balance := s.balance - removed, reversed := s.reversed + removed
             blocked := s.blocked || (blocks && decide (s.balance - held s < n)) }
  | .unblock => { s with blocked := false }
  | .reserve charge cap expires withheld =>
    if grants r s charge then
      { s with credits := s.credits ++ [{ charge, cap, expires, withheld }] } else s
  | .issue i => onCredit s i (·.status == .authorized) fun c => { c with withheld := false }
  | .cancel i => onCredit s i (·.status == .authorized) fun c =>
      { c with status := if c.withheld then .released else .retired }
  | .mine i block above =>
    -- CreditsManagerPolygon refuses `block.timestamp >= expiresAt`, and caps the
    -- sum of the uses (`spentValue`); each price rounds up by less than 10 cents
    onCredit s i
      (fun c => !c.withheld && decide (extra c + above ≤ c.cap + 10 * (c.uses.length + 1)) &&
        decide (s.final < block) && decide (r.time block < c.expires))
      fun c => { c with uses := c.uses ++ [{ block, above }] }
  | .read i k => onCredit s i (·.uses[k]?.any (·.phase == .mined)) fun c =>
      { c with uses := mark .read k c.uses }
  | .publish block =>
    if !r.complete || s.credits.all fun c => c.uses.all fun u =>
        u.phase != .mined || decide (block - reread < u.block)
    then { s with folded := some block, final := max s.final block } else s
  | .replay => { s with folded := none }
  | .sweep i now => onCredit s i (lapses r s.folded now) fun c => { c with status := lapsed c }
  | .settle i k => settle s i k

def run (r : Rules) (events : List Event) : State := events.foldl (step r) {}

/-! ## What every step keeps -/

structure Good (r : Rules) (final : Nat) (folded : Option Nat) (c : Credit) : Prop where
  exact : c.paid + short c = extra c + if c.status = .consumed then c.charge else 0
  bought : if c.status = .consumed then c.charge ≤ c.paid else c.unpaid = 0
  capped : extra c ≤ c.cap + 10 * c.uses.length
  secret : c.withheld = true → c.uses = []
  early : ∀ u ∈ c.uses, r.time u.block < c.expires
  known : r.Sound → ∀ b, folded = some b → ∀ u ∈ c.uses, u.phase = .mined →
    b - reread < u.block
  ended : r.Sound → c.status.ended = true →
    c.uses = [] ∧ (c.withheld = true ∨ c.expires ≤ r.time final)

structure Kept (r : Rules) (s : State) : Prop where
  conserved : s.balance + total Credit.paid s.credits + s.reversed = s.topped
  funded : 0 ≤ s.balance
  covered : (held s : Int) ≤ s.balance + s.reversed
  fold : ∀ b, s.folded = some b → b ≤ s.final
  good : ∀ c ∈ s.credits, Good r s.final s.folded c

variable {r : Rules} {s : State} {final : Nat} {folded : Option Nat} {c : Credit}

theorem Kept.pay (h : Kept r s) {i p : Nat} {d : Credit} (found : s.credits[i]? = some c)
    (good : Good r s.final s.folded d) (paid : d.paid = c.paid + p) (funds : (p : Int) ≤ s.balance)
    (room : (held s + hold d + p : Int) ≤ s.balance + s.reversed + hold c) :
    Kept r { s with balance := s.balance - p, credits := s.credits.set i d } := by
  obtain ⟨h1, h2, h3, h5, h6⟩ := h
  have a := totalSet hold d found
  have b := totalSet Credit.paid d found
  refine ⟨by simp only; omega, by simp only; omega, ?_, h5, fun e he => ?_⟩
  · simp only [held] at *; omega
  · exact (List.mem_or_eq_of_mem_set he).elim (h6 e) fun e => e ▸ good

theorem Kept.on (h : Kept r s) (i : Nat) (guard : Credit → Bool) (f : Credit → Credit)
    (ok : ∀ c, Good r s.final s.folded c → guard c = true →
      Good r s.final s.folded (f c) ∧ (f c).paid = c.paid ∧ hold (f c) ≤ hold c) :
    Kept r (onCredit s i guard f) := by
  unfold onCredit
  split
  · exact h
  · rename_i c found
    split
    · rename_i on
      obtain ⟨good, paid, less⟩ := ok c (h.good c (List.mem_of_getElem? found)) on
      have := h.covered
      simpa using h.pay (p := 0) found good paid (by simpa using h.funded) (by omega)
    · exact h

theorem marked (f : Use → Nat) {phase : Phase} {k : Nat} {uses : List Use} {u : Use}
    (found : uses[k]? = some u) :
    total f (mark phase k uses) + f u = total f uses + f { u with phase } := by
  simp only [mark, found]
  exact totalSet f _ found

theorem Good.mark (h : Good r final folded c) {phase : Phase} {k paid unpaid : Nat} {u : Use}
    (use : c.uses[k]? = some u) (ne : phase ≠ .mined) {status : Status}
    (ends : status.ended = true → c.status.ended = true) :
    let d := { c with uses := mark phase k c.uses, status, paid, unpaid }
    (d.paid + short d = extra c + if d.status = .consumed then d.charge else 0) →
    (if d.status = .consumed then d.charge ≤ d.paid else d.unpaid = 0) → Good r final folded d := by
  intro d exact bought
  have some : c.uses ≠ [] := fun e => by simp [e] at use
  have uses : d.uses = c.uses.set k { u with phase } := by simp [d, Wallet.mark, use]
  have each : ∀ v ∈ d.uses, ∃ w ∈ c.uses, v.block = w.block ∧ (v.phase = .mined → w = v) := by
    intro v hv
    rcases List.mem_or_eq_of_mem_set (uses ▸ hv) with hv | rfl
    · exact ⟨v, hv, rfl, fun _ => rfl⟩
    · exact ⟨u, List.mem_of_getElem? use, rfl, fun e => absurd e ne⟩
  have same : extra d = extra c := by
    have := marked Use.above (phase := phase) use
    simp [extra, d] at *; omega
  refine ⟨same ▸ exact, bought, ?_, fun e => absurd (h.secret e) some, fun v hv => ?_,
    fun ok b hb v hv m => ?_, fun ok e => absurd (h.ended ok (ends e)).1 some⟩
  · rw [same, uses, List.length_set]; exact h.capped
  · obtain ⟨w, hw, eq, _⟩ := each v hv; exact eq ▸ h.early w hw
  · obtain ⟨w, hw, eq, un⟩ := each v hv; exact eq ▸ h.known ok b hb w hw (un m ▸ m)

theorem Good.turn (h : Good r final folded c) {status : Status} (on : c.status.live = true)
    (off : status ≠ .consumed) (ends : r.Sound → status.ended = true →
      c.uses = [] ∧ (c.withheld = true ∨ c.expires ≤ r.time final)) :
    Good r final folded { c with status } ∧ c.paid = c.paid ∧ hold { c with status } ≤ hold c := by
  have old : c.status ≠ .consumed := fun e => by simp [e, Status.live] at on
  have exact := h.exact
  have bought := h.bought
  rw [ite_eq_right old] at exact bought
  refine ⟨⟨exact.trans (by simp [off, extra]), by simpa [off] using bought, h.capped, h.secret,
    h.early, h.known, ends⟩, rfl, ?_⟩
  simp only [hold, on, ite_true]; split <;> omega

/-- Before the sweep ends a hold, the newest block that no pass reads again has
reached the expiry: no use is left, and no later block accepts one. -/
theorem Good.past (h : Good r final folded c) (sound : r.Sound) (shown : c.withheld = false)
    {now : Nat} (ends : lapses r folded now c = true) :
    c.uses = [] ∧ ∃ b, folded = some b ∧
      ∀ block, b - reread ≤ block → c.expires ≤ r.time block := by
  simp only [lapses, shown, sound.waits, sound.margin, sound.keeps, Bool.and_eq_true, Bool.or_eq_true,
    Bool.not_true, Bool.false_eq_true, false_or, Option.any_eq_true, decide_eq_true_eq,
    List.all_eq_true, beq_iff_eq] at ends
  obtain ⟨⟨_, b, at', past⟩, unread⟩ := ends
  refine ⟨List.eq_nil_iff_forall_not_mem.mpr fun u hu => ?_, b, at', fun block le => ?_⟩
  · have := sound.ordered (b - reread) u.block (Nat.le_of_lt (h.known sound b at' u hu (unread u hu)))
    have := h.early u hu
    omega
  · exact Nat.le_trans past (sound.ordered (b - reread) block le)

theorem settled (h : Kept r s) (i k : Nat) : Kept r (settle s i k) := by
  unfold settle
  split <;> try exact h
  rename_i c found
  split <;> try exact h
  rename_i u use
  simp only
  split <;> try exact h
  rename_i ok
  have good := h.good c (List.mem_of_getElem? found)
  have covered := h.covered
  have funded := h.funded
  have within := totalSet hold { c with status := .consumed } found
  rw [show hold { c with status := .consumed } = 0 from rfl] at within
  simp only [Bool.not_eq_true', not_or, Bool.not_eq_false] at ok
  have paid (full : Bool) (yes : full = true → covers (s.balance - (due c u).1)
      (held s - hold c) (due c u).2 false = true) :
      (((due c u).1 + if full then (due c u).2 else 0 : Nat) : Int) ≤ s.balance ∧
      (held s + ((due c u).1 + if full then (due c u).2 else 0 : Nat) : Int) ≤
        s.balance + s.reversed + hold c := by
    unfold due covers hold held at *
    cases on : c.status <;> cases full <;> simp [on, Status.live] at * <;> omega
  refine h.pay found (good.mark use (by simp) (by simp [Status.ended]) ?_ ?_) rfl
    (paid _ id).1 (by have := (paid _ id).2; rw [show hold _ = 0 from rfl]; omega)
  · have := marked Use.left (phase := .settled) use
    have := good.exact
    have := good.bought
    unfold due
    simp only [short, Use.left, ite_true] at *
    generalize total _ (mark _ k c.uses) = left' at *
    cases on : c.status <;> cases was : u.phase <;> simp_all <;> (try split) <;> omega
  · have := good.bought
    unfold due
    simp only [ite_true]
    split at this <;> simp_all <;> omega

theorem keptStep (h : Kept r s) (e : Event) : Kept r (step r s e) := by
  cases e with
  | topUp n | reverse n blocks =>
    obtain ⟨h1, h2, h3, h4, h5⟩ := h
    exact ⟨by simp only [step]; omega, by simp only [step]; omega,
      by simp only [step, held] at *; omega, h4, h5⟩
  | unblock => exact ⟨h.1, h.2, h.3, h.4, h.5⟩
  | replay =>
    exact ⟨h.1, h.2, h.3, by simp [step], fun c hc =>
      have g := h.good c hc
      ⟨g.exact, g.bought, g.capped, g.secret, g.early, by simp [step], g.ended⟩⟩
  | reserve charge cap expires withheld =>
    simp only [step]
    split
    · rename_i ok
      obtain ⟨h1, h2, h3, h5, h6⟩ := h
      simp only [grants, Bool.and_eq_true, decide_eq_true_eq] at ok
      refine ⟨by simpa [total] using h1, h2, ?_, h5, fun c hc => ?_⟩
      · simp [held, total, hold, Status.live] at *; split at ok <;> omega
      · simp only [List.mem_append, List.mem_singleton] at hc
        refine hc.elim (h6 c) fun e => ?_
        subst e; constructor <;> simp [Status.ended, short, extra, total]
    · exact h
  | issue i =>
    refine h.on i _ _ fun c g ok =>
      ⟨⟨g.exact, g.bought, g.capped, by simp, g.early, g.known, ?_⟩, rfl, Nat.le_refl _⟩
    simp at ok; simp [ok, Status.ended]
  | cancel i =>
    refine h.on i _ _ fun c g ok => ?_
    simp at ok
    refine g.turn (by simp [ok, Status.live]) (by split <;> simp) fun _ e => ?_
    cases w : c.withheld
    · simp [w, Status.ended] at e
    · exact ⟨g.secret w, .inl rfl⟩
  | mine i block above =>
    refine h.on i _ _ fun c g ok => ?_
    simp only [Bool.and_eq_true, Bool.not_eq_true', decide_eq_true_eq] at ok
    obtain ⟨⟨⟨shown, fits⟩, late⟩, early⟩ := ok
    have exact := g.exact
    refine ⟨⟨?_, g.bought, ?_, by simp [shown], fun u hu => ?_, fun sound b hb u hu m => ?_,
      fun sound e => ?_⟩, rfl, Nat.le_refl _⟩
    · simp [short, extra, total, Use.left] at *; omega
    · simp [extra, total] at *; omega
    · simp at hu
      exact hu.elim (g.early u) fun e => by subst e; exact early
    · simp at hu
      exact hu.elim (g.known sound b hb u · m) fun e => by
        subst e; have := h.fold b hb; simp only; omega
    · have := sound.ordered s.final block (by omega)
      have := (g.ended sound e).2.resolve_left (by simp [shown])
      omega
  | read i k =>
    refine h.on i _ _ fun c g ok => ?_
    obtain ⟨u, use, mined⟩ := (Option.any_eq_true _ _).mp ok
    refine ⟨g.mark use (by simp) id ?_ g.bought, rfl, Nat.le_refl _⟩
    have := marked Use.left (phase := .read) use
    have := g.exact
    simp at mined; simp [short, Use.left, mined] at *; omega
  | publish block =>
    simp only [step]
    split
    · rename_i ok
      refine ⟨h.1, h.2, h.3, fun b hb => by simp at hb ⊢; omega, fun c hc => ?_⟩
      have g := h.good c hc
      refine ⟨g.exact, g.bought, g.capped, g.secret, g.early, fun sound b hb u hu m => ?_,
        fun sound e => ⟨(g.ended sound e).1, ?_⟩⟩
      · simp [sound.complete] at ok hb
        have := ok c hc u hu
        simp [m] at this; omega
      · have := sound.ordered s.final (max s.final block) (by omega)
        exact (g.ended sound e).2.imp id (by simp only; omega)
    · exact h
  | sweep i now =>
    refine h.on i _ _ fun c g ok => ?_
    refine g.turn (by simp [lapses] at ok; exact ok.1.1.1) (by unfold lapsed; split <;> simp)
      fun sound _ => ?_
    cases w : c.withheld
    · obtain ⟨none, b, at', past⟩ := g.past sound w ok
      exact ⟨none, .inr (past _ (by have := h.fold b at'; omega))⟩
    · exact ⟨g.secret w, .inl rfl⟩
  | settle i k => exact settled h i k

theorem kept (r : Rules) (events : List Event) : Kept r (run r events) := by
  unfold run
  have base : Kept r {} := by constructor <;> simp [held, total]
  generalize ({} : State) = s at base ⊢
  induction events generalizing s with
  | nil => exact base
  | cons e es ih => exact ih _ (keptStep base e)

/-! ## The theorems on one wallet -/

theorem ledger (r : Rules) (events : List Event) :
    let s := run r events
    0 ≤ s.balance ∧ s.balance + total Credit.paid s.credits + s.reversed = s.topped ∧
      (held s : Int) ≤ s.balance + s.reversed :=
  have h := kept r events
  ⟨h.funded, h.conserved, h.covered⟩

theorem granted (r : Rules) (debts : r.debts = true) (s : State) (charge : Nat) :
    grants r s charge = true ↔
      s.blocked = false ∧ live s < maxLive ∧ (charge : Int) ≤ spendable s := by
  simp [grants, spendable, debts, and_assoc]

/-- Every use the chain accepted, read by the index or not. -/
def cost (c : Credit) : Nat := if c.uses = [] then 0 else c.charge + extra c

/-- The charge of a credit used although its hold had ended. -/
def lost (c : Credit) : Nat := if c.status.ended = true ∧ c.uses ≠ [] then c.charge else 0

def accepted (s : State) : Nat := total cost s.credits

/-- Under any rules. The charge of a use not read yet is still held. -/
theorem bounded (r : Rules) (events : List Event) :
    let s := run r events
    accepted s ≤ s.topped + total short s.credits + total lost s.credits := by
  intro s
  have h : Kept r s := kept r events
  have := totalLe (xs := s.credits) (f := cost)
    (g := fun c => c.paid + hold c + short c + lost c) (by
    intro c hc
    have := (h.good c hc).exact
    unfold cost lost hold
    cases on : c.status <;> by_cases e : c.uses = [] <;>
      simp [on, e, Status.live, Status.ended] at this ⊢ <;> omega)
  rw [totalAdd, totalAdd, totalAdd] at this
  have := h.conserved
  have := h.covered
  simp only [accepted, held] at *
  omega

theorem withinToppedUp (r : Rules) (sound : r.Sound) (events : List Event) :
    let s := run r events
    accepted s ≤ s.topped + total short s.credits ∧
      ∀ c ∈ s.credits, short c ≤ c.cap + 10 * c.uses.length := by
  intro s
  have h : Kept r s := kept r events
  have none : total lost s.credits = 0 := by
    simp only [total, List.sum_eq_zero_iff_forall_eq_nat, List.mem_map]
    rintro _ ⟨c, hc, rfl⟩
    exact ite_eq_right fun e => e.2 ((h.good c hc).ended sound e.1).1
  have : accepted s ≤ s.topped + total short s.credits + total lost s.credits := bounded r events
  refine ⟨by omega, fun c hc => ?_⟩
  obtain ⟨exact, bought, capped⟩ := h.good c hc
  split at exact <;> simp_all <;> omega

/-- `<=` needs no margin: the contract refuses a use in a block whose time is the
expiry. -/
theorem pastExpiry (r : Rules) (sound : r.Sound) (events : List Event) (now : Nat) :
    let s := run r events
    ∀ c ∈ s.credits, c.withheld = false → lapses r s.folded now c = true →
      c.uses = [] ∧ ∃ b, s.folded = some b ∧
        ∀ block, b - reread ≤ block → c.expires ≤ r.time block :=
  fun c hc shown ends => ((kept r events).good c hc).past sound shown ends

/-! ## Each guard is needed

Pledges of 10 on a wallet of 10. The first is used in block 3 and expires at 5. -/

def rules : Rules := { time := id }

def outcome (r : Rules) (events : List Event) : Nat × Nat × List Status :=
  let s := run r events
  (accepted s, total short s.credits, s.credits.map (·.status))

-- Above its charge a use has no hold: the bound is reached.
theorem headroomExceeds :
    outcome rules [.topUp 10, .reserve 10 20 5 false, .mine 0 3 5] =
      (15, 5, [.authorized]) := by decide

-- The index has not read block 3 when the sweep goes by the clock alone, or when
-- a fold is published at 136, which closes block 8, without it.
def unread : List Event :=
  [.topUp 10, .reserve 10 20 5 false, .mine 0 3 0, .publish 136, .sweep 0 999,
    .reserve 10 20 999 false, .mine 1 137 0]

theorem holdEndedEarly :
    outcome { rules with waits := false } unread = (20, 0, [.expired, .authorized]) ∧
    outcome { rules with complete := false } unread = (20, 0, [.expired, .authorized]) ∧
    outcome rules unread = (10, 0, [.authorized]) := by decide

-- A fold published at 8 can lack block 3, which the next pass reads again. Its own
-- time would end the hold.
def recent : List Event :=
  [.topUp 10, .reserve 10 20 5 false, .mine 0 3 0, .publish 8, .sweep 0 999,
    .reserve 10 20 999 false, .mine 1 9 0]

theorem foldTime :
    outcome { rules with margin := 0 } recent = (20, 0, [.expired, .authorized]) ∧
    outcome rules recent = (10, 0, [.authorized]) := by decide

-- Block 133 is earlier than block 4.
theorem unorderedTimes :
    outcome { time := fun b => if b = 4 then 9 else if b = 133 then 5 else b }
      [.topUp 10, .reserve 10 20 6 false, .publish 132, .sweep 0 999, .reserve 10 20 999 false,
        .mine 0 133 0, .mine 1 134 0] = (20, 0, [.expired, .authorized]) := by decide

-- The use is read and not debited when the sweep runs. Its hold and its debt each
-- keep the 10 from being pledged again; without both they are.
def undebited : List Event :=
  [.topUp 10, .reserve 10 20 5 false, .mine 0 3 0, .read 0 0, .publish 136, .sweep 0 999,
    .reserve 10 20 999 false, .mine 1 137 0]

theorem usedHoldDropped :
    outcome { rules with keeps := false, debts := false } undebited =
      (20, 0, [.expired, .authorized]) ∧
    outcome { rules with keeps := false } undebited = (10, 0, [.expired]) ∧
    outcome rules undebited = (10, 0, [.authorized]) := by decide

-- A second pledge from the 5 that the first use's headroom owes.
def indebted : List Event :=
  [.topUp 15, .reserve 10 20 5 false, .mine 0 3 5, .read 0 0, .reserve 5 20 9 false]

theorem debtIgnored :
    spendable (run { rules with debts := false } indebted) = -5 ∧
    spendable (run rules indebted) = 0 := by decide

end Wallet

#print axioms Wallet.ledger
#print axioms Wallet.granted
#print axioms Wallet.bounded
#print axioms Wallet.withinToppedUp
#print axioms Wallet.pastExpiry
#print axioms Wallet.headroomExceeds
#print axioms Wallet.holdEndedEarly
#print axioms Wallet.foldTime
#print axioms Wallet.unorderedTimes
#print axioms Wallet.usedHoldDropped
#print axioms Wallet.debtIgnored
