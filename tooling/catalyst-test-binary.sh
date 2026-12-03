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
overdue="$logs/$name.overdue"
rm -f "$overdue"
"$binary" > "$log" 2>&1 &
running=$!
watchdog=
if [ "$deadline" -gt 0 ]; then
  (sleep "$deadline"; : > "$overdue"; kill -9 "$running" 2>/dev/null) >/dev/null 2>&1 &
  watchdog=$!
fi
status=0
wait "$running" || status=$?
[ -z "$watchdog" ] || kill "$watchdog" 2>/dev/null || true
if [ "$status" -eq 0 ]; then
  sed -n "s|^test result|$name|p" "$log"
  exit 0
fi
cat "$log"
if [ -e "$overdue" ]; then
  unfinished=$(sed -n 's/^test \(.*\) has been running for over .*/\1/p' "$log" | sort -u | tr '\n' ' ' | sed 's/ $//')
  line="catalyst-test: $name ran past the ${deadline}s deadline; unfinished tests: ${unfinished:-none reported, see the end of its log above}"
else
  if [ "$status" -gt 128 ]; then why="was killed by signal $((status - 128))"; else why="exited with status $status"; fi
  failed=$(sed -n 's/^test \(.*\) \.\.\. FAILED$/\1/p' "$log" | tr '\n' ' ' | sed 's/ $//')
  line="catalyst-test: $name $why; failed tests: ${failed:-none reported, see the end of its log above}"
fi
echo "$line"
echo "$line" >> "$logs/failures"
exit 1
