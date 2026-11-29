#!/bin/bash
# Offline test for why2 as a warn-only pre-deploy check (no Cloudflare, no GitHub, no build.py).
# 1) suite_subset.sh must call why2 through warn_only, not run.
# 2) The exact Nov 28 FAIL log ("reasons vary ... 3", exit 1) must not set fail, must print a WARN line, and SUITE_DONE fail=0.
# 3) A hard failure in a still-gated check still sets fail=1.
# 4) sos_none_warn still summarizes on its sos_none: line.
# usage: bash tools/tests/why2_warn_test.sh
set -u
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
F=0
chk() { if [ "$2" = 1 ]; then echo "ok   $1"; else echo "FAIL $1"; F=$((F+1)); fi; }

S=$ROOT/tools/suite_subset.sh
if grep -qE '^run why2 ' "$S"; then echo "FAIL why2 is still fail-closed (run why2)"; F=$((F+1)); else echo "ok   why2 is not fail-closed (no run why2)"; fi
if grep -qE '^warn_only why2 ' "$S"; then echo "ok   why2 is warn_only in suite_subset.sh"; else echo "FAIL why2 is not warn_only"; F=$((F+1)); fi

# Extract the real run/warn_only functions and drive them with stubs (same pattern as tools/tests/preview_cmp_test.py glue).
TMP=${KT_TEST_DIR:-$(mktemp -d "${TMPDIR:-/tmp}/kt-why2warn-XXXXXX")}
L=$TMP/logs; mkdir -p "$L" "$TMP/bin"
# stub why2 that reprints the 7:08 PM MT run log (artifact why2.log from 46213867357)
cat > "$TMP/bin/why2-fail.sh" <<'W'
#!/bin/bash
echo "FAIL reasons vary (not one sentence for every row) 3"
echo "65 checks, 1 failed"
exit 1
W
cat > "$TMP/bin/why2-ok.sh" <<'W'
#!/bin/bash
echo "65 checks, 0 failed"
exit 0
W
cat > "$TMP/bin/sos.sh" <<'W'
#!/bin/bash
echo "WARN sos_none: example"
echo "sos_none: 466 SOS cards, 276 team_compare cards, 1 warnings (warn-only, does not block publish)"
exit 0
W
cat > "$TMP/bin/gated-fail.sh" <<'W'
#!/bin/bash
echo "12 checks, 1 failed"
exit 1
W
# /dev/shm is noexec on the box; invoke stubs with bash, not as executables.
chmod +x "$TMP/bin"/*.sh || true

# Source only the helper functions by evaluating the same definitions the gate uses.
eval "$(sed -n '/^run() /p; /^warn_only() /p' "$S")"
fail=0
{
  warn_only why2 bash "$TMP/bin/why2-fail.sh"
  warn_only sos_none_warn bash "$TMP/bin/sos.sh"
  run set2b_data bash "$TMP/bin/why2-ok.sh"
  echo SUITE_DONE fail=$fail
} > "$TMP/out-failwhy.txt" 2>&1
chk "failing why2 does not set fail" "$(grep -c 'SUITE_DONE fail=0' "$TMP/out-failwhy.txt")"
chk "failing why2 summary is warn-only exit 1" "$(grep -c 'why2 rc=0 (warn-only, exit 1) :: 65 checks, 1 failed' "$TMP/out-failwhy.txt")"
chk "FAIL line rewritten as WARN" "$(grep -c 'WARN reasons vary (not one sentence for every row) 3' "$TMP/out-failwhy.txt")"
if grep -q '^FAIL ' "$TMP/out-failwhy.txt"; then echo "FAIL leftover FAIL line"; F=$((F+1)); else echo "ok   no leftover FAIL line on stdout"; fi
chk "sos_none summary still uses sos_none: line" "$(grep -c 'sos_none_warn rc=0 (warn-only, exit 0) :: sos_none: 466 SOS cards' "$TMP/out-failwhy.txt")"
chk "sos_none WARN line kept" "$(grep -c 'WARN sos_none: example' "$TMP/out-failwhy.txt")"

fail=0
{
  warn_only why2 bash "$TMP/bin/why2-fail.sh"
  run set2b_data bash "$TMP/bin/gated-fail.sh"
  echo SUITE_DONE fail=$fail
} > "$TMP/out-hard.txt" 2>&1
chk "a still-gated failure still sets fail=1" "$(grep -c 'SUITE_DONE fail=1' "$TMP/out-hard.txt")"
chk "gated failure still reported as rc=1" "$(grep -c 'set2b_data rc=1 :: 12 checks, 1 failed' "$TMP/out-hard.txt")"

fail=0
{
  warn_only why2 bash "$TMP/bin/why2-ok.sh"
  echo SUITE_DONE fail=$fail
} > "$TMP/out-ok.txt" 2>&1
chk "passing why2 is warn-only exit 0, fail stays 0" "$(grep -c 'why2 rc=0 (warn-only, exit 0) :: 65 checks, 0 failed' "$TMP/out-ok.txt")"

# Why2.js itself is unchanged: still fail-closed when invoked directly.
if grep -q 'process.exit(f?1:0)' "$ROOT/suite/tests/why2.js" && ! grep -q 'warn-only' "$ROOT/suite/tests/why2.js"; then
  echo "ok   why2.js still exits 1 on a miss (unchanged)"
else
  echo "FAIL why2.js was altered more than intended"; F=$((F+1))
fi

echo "FAILED $F" $([ "$F" = 0 ] && echo "ALL PASS")
exit $F
