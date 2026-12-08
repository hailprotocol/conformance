#!/usr/bin/env bash
# Runs the suite against both reference targets and writes results/.
# CI runs this and fails when results/ changes, so the files always match
# the pinned SDK commits.
set -euo pipefail
cd "$(dirname "$0")/.."
(cd targets/rust && cargo build --quiet --release --locked)
mkdir -p results
status=0
run() {
  local name=$1 command=$2
  node --conditions=source src/cli.ts --stable --target "$command" --out out/results --name "$name" || status=1
  cp "out/results/$name/report.md" "results/$name.md"
  cp "out/results/$name/report.json" "results/$name.json"
  cp "out/results/$name/badge.json" "results/$name.badge.json"
}
run typescript-sdk "node --conditions=source targets/typescript/server.ts"
run rust-sdk "targets/rust/target/release/hail-conformance-rust-target"
exit $status
