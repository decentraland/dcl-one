import Rentals
open Rentals

-- One line per case. The inputs: the three signed nonces, the stored row, the
-- listing's moment, `since`, the published block, the cursor's last block with
-- its time and the events. The answers:
-- the verdicts of a full fold, of the fold past `since` and of the listing
-- alone up to the published block, the row after the full fold, the same with
-- an open listing closed as transferred between the fold's read and its write,
-- the row after a refresh, and whether a new listing is refused.
-- Asset 1, lessor 7 and signature 171 are the listing's own.

def orDash (xs : List String) : String := if xs.isEmpty then "-" else ",".intercalate xs
def showTerms : Option Terms → String
  | none => "-/-/-"
  | some (start, tenant, days) => s!"{start}/{tenant}/{days}"

def showStatus : Status → String
  | .opened => "open"
  | .cancelled => "cancelled"
  | .executed => "executed"
  | .claimed => "claimed"
def showReason : Option Reason → String
  | none => "-"
  | some .nonce => "nonce"
  | some .transferred => "transferred"
  | some .dissolved => "dissolved"
  | some .expired => "expired"

def showEvent (e : Event) : String :=
  let at_ := s!"{e.block}.{e.index}"
  match e.kind with
  | .rented s a t d => s!"rented:{at_}:{s}:{a}:{t}:{d}"
  | .claimed a => s!"claimed:{at_}:{a}"
  | .assetIndex s a n => s!"asset:{at_}:{s}:{a}:{n}"
  | .signerIndex s n => s!"signer:{at_}:{s}:{n}"
  | .contractIndex n => s!"contract:{at_}:{n}"

def showVerdict : Option Verdict → String
  | none => "-"
  | some v => s!"{showStatus v.status}/{showTerms v.terms}"
def showRow (r : Row) : String :=
  s!"{showStatus r.status}/{showReason r.reason}/{showTerms r.terms}"

def transferred (row : Row) : Row :=
  if row.status = .opened then {row with status := .cancelled, reason := some .transferred} else row
def raced (m : Moment) (walked : Nat) (o : Offer) (log : Log) (row : Row) : Row :=
  match changed walked none o log row with
  | none => transferred row
  | some v => write m v (transferred row)

-- The cursor's last block and its time.
abbrev Tip := Nat × Nat

def line (o : Offer) (row : Row) (moment : String × Moment) (since published : Nat) (tip : Tip)
    (log : Log) : String :=
  let m := moment.2
  let (last, walked) := tip
  " ".intercalate
    [toString o.contractNonce, toString o.signerNonce, toString o.assetNonce,
     showRow row, moment.1, toString since, toString published, s!"{last}:{walked}",
     orDash (log.map showEvent),
     showVerdict (changed walked none o log row),
     showVerdict (changed walked (some since) o log row),
     showVerdict (changed (if last ≤ published then walked else 0) (some 0) o (upTo published log) row),
     showRow (fold m walked none o log row),
     showRow (raced m walked o log row),
     showRow (refresh m published last walked o log row),
     toString (alreadyClosed walked o log)]

def event (block index : Nat) (kind : Kind) : Event := ⟨block, index, 100 * block + index, kind⟩
-- The tenant and the days tell which rent was read.
def rents (block : Nat) (index : Nat := 0) (signature : Nat := 171) (asset : Nat := 1) : Event :=
  event block index (.rented signature asset (block + index) (block + index + 1))
def claims (block : Nat) (index : Nat := 0) (asset : Nat := 1) : Event :=
  event block index (.claimed asset)
def raises (block n : Nat) (index : Nat := 0) (signer : Nat := 7) (asset : Nat := 1) : Event :=
  event block index (.assetIndex signer asset n)
def signs (block n : Nat) (index : Nat := 0) (signer : Nat := 7) : Event :=
  event block index (.signerIndex signer n)
def contract (block n : Nat) (index : Nat := 0) : Event := event block index (.contractIndex n)

-- The nonces are 1, 2 and 3. Windows start past block 50.
def logs : List Log := [
  [],
  [rents 40], [rents 50], [rents 51], [rents 60],
  [rents 40, claims 45], [rents 40, claims 60], [rents 50, claims 51],
  [claims 60, rents 60 1], [rents 60, claims 60 1], [rents 60, claims 61 0 2],
  [claims 45], [claims 60],
  [claims 40, rents 45, raises 60 9 0 8],
  [rents 40 0 205], [rents 60 0 205], [rents 40 0 205, rents 60], [rents 40, rents 60 0 205],
  [rents 60 0 171 2], [rents 60 0 171 2, claims 61], [raises 40 4, rents 60 0 171 2],
  [rents 45 0 171 2, rents 60],
  [rents 40, rents 60], [rents 40, claims 45, rents 60], [rents 60, claims 60 1, rents 60 2],
  [raises 40 4], [raises 50 4], [raises 51 4], [raises 60 4, raises 61 5], [raises 60 3],
  [raises 60 9 0 8], [raises 60 9 0 7 2], [raises 40 4, raises 60 2], [raises 40 4, claims 60],
  [signs 40 3], [signs 60 3], [signs 60 2], [signs 60 9 0 8], [raises 40 4, signs 60 9 0 8],
  [contract 40 2], [contract 60 2], [contract 60 1], [raises 40 4, contract 60 1],
  [raises 40 4, rents 60], [rents 60, raises 60 4 1], [raises 40 4, rents 45, claims 60],
  [raises 40 4, rents 41, claims 42, raises 60 5]]

def signed : Offer := ⟨1, 7, 171, 1, 2, 3⟩
def valid : String × Moment := ("valid", ⟨false, false⟩)
def expired : String × Moment := ("expired", ⟨true, false⟩)
def taken : String × Moment := ("taken", ⟨false, true⟩)

def rewound : Option Terms := some (5, 6, 7)
-- Past every event.
def tip : Tip := (100, 10000)
-- A rented row holds the log's first rent. If a rewind took the rent back, it
-- holds that one, or none where the listing may reopen.
def rentedRows (log : Log) : List Row :=
  let terms := if status signed log = .opened then none else (rentOf signed log).or rewound
  [⟨.executed, none, terms⟩, ⟨.claimed, none, terms⟩]
def cancelledRow (r : Option Reason) : Row := ⟨.cancelled, r, none⟩

def sweep : List String :=
  logs.flatMap fun log =>
    ((fresh :: rentedRows log) ++ [cancelledRow (some .nonce)]).flatMap (fun row =>
      [valid, expired].map fun moment => line signed row moment 50 50 tip log) ++
    [some .transferred, none].map fun reason =>
      line signed (cancelledRow reason) valid 50 50 tip log

-- Another open listing holds the asset, so this one is not open.
def takenCases : List String :=
  ([[], [rents 60], [raises 60 4], [claims 60], [signs 60 9 0 8]] : List Log).flatMap fun log =>
    (rentedRows log ++ [some .nonce, some .expired, none].map cancelledRow).map fun row =>
      line signed row taken 50 60 tip log

-- Cancelled with the terms of a rent that a rewind took back.
def rewoundCases : List String :=
  ([[rents 60], [rents 40, claims 60], [raises 40 4], [raises 60 4, rents 61]] : List Log).flatMap
    fun log => [some Reason.nonce, some .expired].map fun reason =>
      line signed ⟨.cancelled, reason, rewound⟩ valid 50 60 tip log

-- Published blocks on both sides of each event.
def publishedCases : List String :=
  ([[rents 40 0 205, rents 60], [raises 40 4, rents 60], [rents 40, claims 60]] : List Log).flatMap
    fun log => ([39, 40, 59, 60] : List Nat).flatMap fun published =>
      (fresh :: rentedRows log).map fun row => line signed row valid 45 published (60, 6001) log

-- A rent that the log lacks, or has with another tenant, on a listing of each
-- status. An open one is the only one of its asset.
def leftoverCases : List String :=
  ([[], [rents 40], [rents 60], [rents 40, claims 60], [raises 40 4], [raises 60 4], [signs 60 9 0 8]] :
      List Log).flatMap fun log =>
    [Row.mk .executed none rewound, ⟨.claimed, none, rewound⟩, ⟨.opened, none, rewound⟩,
      ⟨.cancelled, some .nonce, rewound⟩, ⟨.cancelled, some .dissolved, rewound⟩].flatMap fun row =>
      (if row.status = .opened then [valid, expired] else [valid, expired, taken]).map fun moment =>
        line signed row moment 50 60 tip log

-- A rent of block 55, before and at the time of the last block. Up to block 50 that
-- time is not known.
def aheadCases : List String :=
  ([[], [rents 60], [rents 60 0 205], [raises 40 4], [raises 60 4], [signs 60 9 0 8]] : List Log).flatMap
    fun log => [5499, 5500].flatMap fun walked => ([50, 60] : List Nat).flatMap fun published =>
      ([.executed, .claimed, .cancelled] : List Status).map fun status =>
        line signed ⟨status, if status = .cancelled then some .nonce else none, some (5500, 6, 7)⟩
          valid 50 published (60, walked) log

-- Each index below, at and above its nonce, up to the greatest uint256.
def nonceCases : List String :=
  ([0, 1, 2^256 - 2, 2^256 - 1] : List Nat).flatMap fun nonce =>
    ([nonce - 1, nonce, nonce + 1] : List Nat).eraseDups.flatMap fun index =>
      if index < 2^256 then
        [line ⟨1, 7, 171, nonce, 0, 0⟩ fresh valid 50 60 tip [contract 60 index],
         line ⟨1, 7, 171, 0, nonce, 0⟩ fresh valid 50 60 tip [signs 60 index],
         line ⟨1, 7, 171, 0, 0, nonce⟩ fresh valid 50 60 tip [raises 60 index]]
      else []

def main : IO Unit := do
  let cases := sweep ++ takenCases ++ rewoundCases ++ publishedCases ++ leftoverCases ++ aheadCases ++
    nonceCases
  for l in cases.eraseDups do IO.println l
