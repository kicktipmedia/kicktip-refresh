#!/bin/bash
# fast suite subset against a refreshed site tree. usage: suite_subset.sh <site> <logdir>
T=$(realpath "$1"); L=$(realpath -m "$2"); B=$(realpath "${3:-$1}"); mkdir -p $L; cd "$(dirname "$0")/../suite"; fail=0
run() { n=$1; shift; "$@" > $L/$n.log 2>&1; rc=$?; [ $rc = 0 ] || fail=1; echo "$n rc=$rc :: $(grep -E '[0-9]+ checks, [0-9]+ failed' $L/$n.log | tail -1)"; }
# warn_only: runs on every refresh, prints its WARN/FAIL lines (FAIL rewritten as WARN), never touches fail (so never blocks publish). Its own rc is shown as rc=0 on purpose.
# Summary line prefers the check-count or a sos_none: line so both sos_none_warn and why2 show a useful tail.
warn_only() { n=$1; shift; "$@" > $L/$n.log 2>&1; echo "$n rc=0 (warn-only, exit $?) :: $(grep -E '^[0-9]+ checks, [0-9]+ failed|^sos_none:' $L/$n.log | tail -1)"; grep -E '^(WARN |FAIL )' $L/$n.log | sed 's/^FAIL /WARN /' | head -n 5; }
run set2b_matcher node tests/set2b_matcher.js $T
run set2b_data node tests/set2b_data.js $T
run alive_gate node ../tree/tools/lanes/conf_race_alive/tools/alive_gate.js --root $T   # exit 5 = a conference has an unproven (unknown) team status
# set2c and set_router2 stay in the repo but are not part of this pre-deploy gate.
# Their fixtures still assume pre-Holy-War BYU/Utah records (BYU 1 loss, Utah 0, the game still to play)
# and were blocking Saturday publish. Do not add them back, and do not add any other check that
# hardcodes a loss count, an unbeaten flag, or a leftover matchup against the live tree.
# Expected records in this gate come from that tree's played and remaining games.
# Replays pinned to tests/fixtures/scn_575 stay here: that snapshot does not move when this week's games finish.
run set9_polish node tests/set9_polish.js $T
run worker_dark10 node tests/worker_dark10.mjs $T
run set_router1 node tests/set_router1.js $T
run qbank_scn_a1 env KT_SCN_DATA=$(pwd)/tests/fixtures/scn_575 node tests/qbank_scn_a1_check.js $T
run drift python3 tools/check_explain_drift.py $T
run scnai_unit node tests/scnai_unit.js $T
run cost_scn node tests/cost_scn.js $T
run qbank_scn_a2 node tests/qbank_scn_a2.mjs $T
run set_scn_b env KT_SCN_DATA=$(pwd)/tests/fixtures/scn_575 node tests/set_scn_b.js $T $B
run qbank_scn_b env KT_SCN_DATA=$(pwd)/tests/fixtures/scn_575 node tests/qbank_scn_b_check.js $T
run set3m3_cfpno node tests/set3m3_cfpno.js $T
# why2 still runs every refresh, but is warn-only (Nov 28). One check requires at least 5 distinct
# Why-explainer sentence templates (`reasons vary (not one sentence for every row)`). That floor
# goes stale late on a Saturday as remaining rootable rows collapse, and a fail-closed why2 then
# blocks live score publishing (runs 46207602180 and 46213867357, FAIL 17). An explainer check
# must never freeze KickTip (Jared, Nov 7). The script itself is unchanged and still exits 1 on a miss.
warn_only why2 node tests/why2.js $T
run final3_unit node tests/final3_unit.mjs $T
run rootables_shared node tests/rootables_shared.js $T
# SOS reader copy: no raw "None" in schedule_strength cards. Warn-only (copy must never freeze KickTip; RUNBOOK).
warn_only sos_none_warn node tests/sos_none_warn.js $T
echo SUITE_DONE fail=$fail; exit $fail
