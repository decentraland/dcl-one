import Land

/-! The text of the LAND case tables. -/
namespace Land.Text

def commas (xs : List String) : String := if xs.isEmpty then "none" else " ".intercalate xs

def registry : Registry → String
  | .land => "land"
  | .estate => "estate"

def body : Body → String
  | .transfer r t to => s!"transfer/{registry r}/{t}/{to}"
  | .approval r t owner op => s!"approval/{registry r}/{t}/{owner}/{op}"
  | .updateOperator r t op => s!"update_operator/{registry r}/{t}/{op}"
  | .grant r .manager a op ok => s!"update_manager/{registry r}/{a}/{op}/{ok}"
  | .grant r .all a op ok => s!"approved_for_all/{registry r}/{a}/{op}/{ok}"
  | .addLand r e l => s!"add_land/{registry r}/{e}/{l}"
  | .removeLand r e l to => s!"remove_land/{registry r}/{e}/{l}/{to}"
  | .document e d => s!"document/estate/{e}/{d}"

def events (log : Log) : String :=
  commas (log.map fun e => s!"{e.height}.{e.value.index}:{body e.value.body}")

def field : Option Nat → String
  | none => "-"
  | some a => toString a

-- With the time, the sender and the transaction of each row.
def whole (log : Log) : String :=
  commas (log.map fun e => s!"{e.height}.{e.value.index}:{body e.value.body}@" ++
    s!"{e.value.time}/{field e.value.sender}/{field e.value.hash}")

def at_ (p : At) : String := s!"{p.1}.{p.2}"

def row : Key → Right → String
  | .token r t, .token owner operator updater updated =>
    s!"token/{registry r}/{t}={field owner}/{field operator}/{field updater}/{at_ updated}"
  | .account r .manager a op, .account ok updated =>
    s!"update_manager/{registry r}/{a}/{op}={ok}/{at_ updated}"
  | .account r .all a op, .account ok updated =>
    s!"approved_for_all/{registry r}/{a}/{op}={ok}/{at_ updated}"
  | .member l, .member estate updated => s!"member/{l}={estate}/{at_ updated}"
  | _, _ => "invalid"

def rowsOf (rows : Rows) (log : Log) : String :=
  commas ((log.filterMap (key ·.value.body)).eraseDups.filterMap fun k => (rows k).map (row k))

end Land.Text
