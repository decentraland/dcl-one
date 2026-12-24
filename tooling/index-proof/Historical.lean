import Routing
open Routing

def readLog (s : String) (i : Nat) : IO Log := do
  let [a, t, b, j] := s.splitOn " " | throw (IO.userError s)
  let some h := quantity b | throw (IO.userError b)
  let some n := quantity j | throw (IO.userError j)
  if n ≥ 2^31 then throw (IO.userError j)
  return ⟨a.toLower, if t == "-" then none else some t.toLower, h, n, i⟩

def ids (xs : List Log) : String :=
  String.intercalate "," (xs.map (fun x => toString x.ordinal))

def main (args : List String) : IO Unit := do
  for path in args do
    let lines ← IO.FS.lines path
    let xs ← lines.toList.zipIdx.mapM (fun (s, i) => readLog s i)
    if xs.isEmpty then throw (IO.userError "empty capture")
    for l in xs do
      let some topic := l.topic | throw (IO.userError "missing seed topic")
      let other := (xs.drop (l.ordinal + 1)).headD l
      let single : Member := [⟨l.address, some [topic]⟩]
      let anyAt : Member := [⟨l.address, none⟩]
      let pair : Member := [⟨other.address, some [topic, other.topic.getD topic]⟩, ⟨l.address, some [topic]⟩]
      let members := [single, anyAt, pair]
      let batch := xs.filter (fun x => accepts (compile x.address members.flatten) x.topic)
      let answers := members.map (fun m => ids (xs.filter (takes m)))
      IO.println s!"{l.height} {l.index} {ids batch} {String.intercalate " " answers}"
