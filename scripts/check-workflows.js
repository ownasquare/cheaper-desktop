#!/usr/bin/env node
'use strict';
// Refuse the ONE workflow mistake that produces no diagnostic.
//
// The `secrets` context is not available in a job- or step-level `if:`. Writing
// `if: secrets.FOO != ''` does not evaluate to false — it makes the ENTIRE workflow file
// invalid. GitHub then creates zero jobs and the run fails in 0s with the generic
// "This run likely failed because of a workflow file issue": no annotation, no job, no
// log, and nothing naming the offending line. `gh run view` shows one sentence and
// `.../jobs` returns total_count 0.
//
// That is not a hypothetical. release.yml carried
// `if: matrix.os == 'macos-latest' && secrets.APPLE_API_KEY_P8 != ''` from 2026-08-07 to
// 2026-08-09. Every release run in that window died instantly, the 3-OS matrix never
// built once, and the visible symptom was three directories away: cheaper-deploy.sh's
// `*.exe` key had no artifact to upload, so dl.cheaper.app kept serving the previous
// Windows installer while macOS shipped 0.4.0. A build that never ran looked like a
// build that produced nothing.
//
// The correct pattern is already in the same file: hoist the presence test to job-level
// `env:` (where `secrets` IS allowed) and read it back as `env.HAS_*` in the `if:`.
//
// WHAT THIS CHECKER DOES NOT DO — stated so the next reader does not over-trust it:
// it is a line scanner, not a workflow validator. It does not parse YAML (a parser would
// be the wrong tool: the failure mode under test is a file GitHub itself rejects), it
// does not resolve anchors or `<<` merges, and it knows nothing about any other
// expression-context rule. It catches this one mistake, deliberately.

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DIR = path.join(ROOT, '.github', 'workflows');

// Contexts that are illegal inside an `if:`. `secrets` is the one that has actually bitten
// here; `inputs` is included because it is illegal in the same position for the same
// reason (it is only available on workflow_call/workflow_dispatch job inputs) and fails
// identically silently.
const FORBIDDEN = ['secrets.', 'inputs.'];

function workflowFiles() {
  if (!fs.existsSync(DIR)) return [];
  return fs
    .readdirSync(DIR)
    .filter((f) => f.endsWith('.yml') || f.endsWith('.yaml'))
    .map((f) => path.join(DIR, f));
}

// Returns [{file, line, expr}] for every `if:` found. Handles the single-line form and
// the block-scalar form (`if: >` / `if: |` followed by more-indented lines).
function collectConditions(file) {
  const out = [];
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s*)(?:-\s+)?if:\s*(.*)$/.exec(lines[i]);
    if (!m) continue;
    const indent = m[1].length;
    let expr = m[2].trim();
    if (expr === '|' || expr === '>' || expr === '|-' || expr === '>-') {
      expr = '';
      for (let j = i + 1; j < lines.length; j++) {
        const cont = /^(\s*)(\S.*)$/.exec(lines[j]);
        if (!cont) continue;
        if (cont[1].length <= indent) break;
        expr += ' ' + cont[2].trim();
      }
    }
    out.push({ file, line: i + 1, expr: expr.trim() });
  }
  return out;
}

const files = workflowFiles();
const conditions = files.flatMap(collectConditions);

// VACUITY FLOOR — deliberately independent of what is asserted below.
//
// This guard exists because a sibling gate in cheaper-app was once written with a floor
// equal to the number of items it asserted on, so deleting one item tripped the floor
// FIRST and blamed the scanner for a source it had read perfectly. A floor whose value
// tracks the assertion cannot diagnose the assertion. This one only ever asks "did the
// scanner see anything at all", which is the only question it is entitled to answer.
if (files.length === 0) {
  console.error('check-workflows: found no workflow files under .github/workflows — the scanner read nothing, so a pass here would be vacuous.');
  process.exit(1);
}
if (conditions.length === 0) {
  console.error(
    'check-workflows: read ' + files.length + ' workflow file(s) but extracted NO `if:` condition at all.\n' +
    'Either every conditional was removed, or the extraction regex no longer matches this file\'s formatting.\n' +
    'Both make every assertion below pass by vacuity, so this is a failure, not a pass.'
  );
  process.exit(1);
}

const violations = [];
for (const c of conditions) {
  for (const ctx of FORBIDDEN) {
    if (c.expr.includes(ctx)) violations.push({ ...c, ctx });
  }
}

if (violations.length > 0) {
  console.error('check-workflows: FAILED — an `if:` uses a context GitHub does not provide there.\n');
  for (const v of violations) {
    console.error('  ' + path.relative(ROOT, v.file) + ':' + v.line);
    console.error('    if: ' + v.expr);
    console.error("    `" + v.ctx.slice(0, -1) + '` is not available in an `if:`. This does not evaluate to false —');
    console.error('    it invalidates the whole file, so GitHub creates NO jobs and the run fails in 0s');
    console.error('    with no annotation naming this line.\n');
    console.error('    Fix: hoist it to job-level `env:` and test that instead, e.g.');
    console.error('      env:');
    console.error('        HAS_THING: ${{ ' + v.ctx + 'THING != \'\' }}');
    console.error("      ...\n        if: env.HAS_THING == 'true'\n");
  }
  process.exit(1);
}

console.log(
  'check-workflows: OK — ' + conditions.length + ' `if:` condition(s) across ' +
  files.length + ' workflow file(s); none reference a context unavailable there.'
);
