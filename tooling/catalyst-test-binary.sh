#!/usr/bin/env sh
# Run one test binary of tooling/catalyst-test.sh and report what it leaves behind.
# CATALYST_TEST_BINARY_TIMEOUT caps a binary's wall clock (default 900 s, 0 removes the cap): past it
# the binary is killed and the run fails naming the tests libtest reported still running, instead of
# holding the job open until the job's own timeout with nothing in the log.
set -eu
binary="$1"
logs="$2"
name=$(basename "$binary")
log="$logs/$name.log"
case "$name" in
  node_*) RUST_TEST_THREADS="$3"; export RUST_TEST_THREADS ;;
  sockets_*) RUST_TEST_THREADS="$4"; export RUST_TEST_THREADS ;;
esac
deadline="${CATALYST_TEST_BINARY_TIMEOUT:-900}"
case $deadline in
  *[!0-9]*) echo "catalyst-test: CATALYST_TEST_BINARY_TIMEOUT must be whole seconds, not '$deadline'" >&2; exit 1 ;;
esac
overdue="$logs/$name.overdue"
rm -f "$overdue"
"$binary" > "$log" 2>&1 &
running=$!
watchdog=
if [ "$deadline" -gt 0 ]; then
  (nap=; trap 'kill "$nap" 2>/dev/null; exit 0' TERM; sleep "$deadline" & nap=$!; wait "$nap"; : > "$overdue"; kill -9 "$running" 2>/dev/null) >/dev/null 2>&1 &
  watchdog=$!
fi
trap '[ -z "$watchdog" ] || kill "$watchdog" 2>/dev/null; kill -9 "$running" 2>/dev/null; exit 130' INT TERM
status=0
wait "$running" || status=$?
trap - INT TERM
[ -z "$watchdog" ] || kill "$watchdog" 2>/dev/null || true
if [ "$status" -eq 0 ]; then
  sed -n "s|^test result|$name|p" "$log"
  exit 0
fi
cat "$log"
[ -z "$(tail -c1 "$log")" ] || echo
if [ -e "$overdue" ]; then
  unfinished=$(awk '
    / has been running for over / { t = $0; sub(/^test /, "", t); sub(/ has been running for over .*/, "", t); warned[t] = 1; slow++; next }
    /^test .* \.\.\. (ok|FAILED|ignored)/ { t = $0; sub(/^test /, "", t); sub(/ \.\.\. .*/, "", t); sub(/ - should panic$/, "", t); done[t] = 1; next }
    /^test .* \.\.\. *$/ { last = $0; sub(/^test /, "", last); sub(/ \.\.\. *$/, "", last); sub(/ - should panic$/, "", last) }
    END {
      for (t in warned) if (!(t in done)) print t
      if (!slow && last != "" && !(last in done)) print last
    }' "$log" | sort -u | tr '\n' ' ' | sed 's/ $//')
  line="catalyst-test: $name ran past the ${deadline}s deadline; unfinished tests: ${unfinished:-none reported, see the end of its log above}"
else
  if [ "$status" -gt 128 ]; then why="was killed by signal $((status - 128))"; else why="exited with status $status"; fi
  failed=$(sed -n 's/^test \(.*\) \.\.\. FAILED$/\1/p' "$log" | tr '\n' ' ' | sed 's/ $//')
  line="catalyst-test: $name $why; failed tests: ${failed:-none reported, see the end of its log above}"
fi
echo "$line"
echo "$line" >> "$logs/failures"
exit 1
