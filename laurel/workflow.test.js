// Holds laurel.yml to the rules of the evidence capture: off means off, and who may see which secret.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const source = fs.readFileSync(path.join(__dirname, '../.github/workflows/laurel.yml'), 'utf8');
// The laurel job's text, from its key to the next job's.
const job = source.slice(source.indexOf('\n  laurel:\n'), source.indexOf('\n  split:\n'));
const steps = job.split(/^ {6}- name: /m).slice(1).map((text) => ({
  name: text.split('\n', 1)[0],
  text: text.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n'),
  id: (text.match(/^ {8}id: (\S+)/m) || [])[1],
  condition: ((text.match(/^ {8}if: (.*)/m) || [])[1] || '').replace(/^"(.*)"$/, '$1'),
}));

// The steps this feature added: they have an evidence id, or a condition on one.
const added = steps.filter((s) => /^evidence/.test(s.id || '') || /steps\.evidence/.test(s.condition));
const gate = added[0];
const PUTS_BLOCK = "Put Laurel's evidence block in the PR";

/** Evaluates a step's `if` the way Actions does, with every name not in `known` empty. */
function runs(condition, known, { cancelled = false } = {}) {
  const lookup = (name) => (name in known ? known[name] : '');
  const js = condition
    .replace(/(always|cancelled)\(\)/g, (_, f) => (f === 'always' ? 'true' : String(cancelled)))
    .replace(/'[^']*'|\b(?:steps|env|vars|github|inputs)(?:\.\w+)+/g, (t) => (t.startsWith("'") ? t : `lookup(${JSON.stringify(t)})`));
  const value = Boolean(new Function('lookup', `return (${js});`)(lookup));
  return value && (/(always|cancelled)\(\)/.test(condition) || !cancelled);
}

// Everything else about the run is as favourable as it can be.
const healthy = {
  'steps.auth.outputs.ok': 'true', 'steps.gate.outputs.ok': 'true', 'steps.laurel.outcome': 'success',
  'steps.stage_build.outcome': 'success', 'steps.pr.outputs.pr_url': 'https://github.com/o/r/pull/1',
  'env.LAUREL_ISSUE': 'true', 'env.LAUREL_STAGED': 'true', 'github.event.issue.pull_request': 'yes',
};

test('the evidence steps are found', () => {
  assert.equal(gate.name, 'Decide whether to capture evidence');
  assert.ok(added.length >= 20, `${added.length} steps`);
});

test('with LAUREL_EVIDENCE unset, off or misspelled, no evidence step runs', () => {
  for (const value of ['', 'off', 'on', 'trials']) {
    for (const cancelled of [false, true]) {
      for (const step of added.filter((s) => s.name !== PUTS_BLOCK)) {
        assert.equal(runs(step.condition, { ...healthy, 'vars.LAUREL_EVIDENCE': value }, { cancelled }), false, `${step.name} (${value})`);
      }
    }
  }
});

test('with LAUREL_EVIDENCE unset, the block still goes to the PR for CI, and the job limit stays 150', () => {
  const step = steps.find((s) => s.name === PUTS_BLOCK);
  assert.equal(runs(step.condition, healthy), true);
  assert.equal(runs(step.condition, { ...healthy, 'steps.evidence.outputs.run': 'true' }), false);
  assert.match(job, /timeout-minutes: \$\{\{ vars\.LAUREL_EVIDENCE == 'trial' && 170 \|\| 150 \}\}/);
});

test('a trial runs the gate, and nothing after it unless the gate says so', () => {
  const trial = { ...healthy, 'vars.LAUREL_EVIDENCE': 'trial' };
  assert.equal(runs(gate.condition, trial), true);
  assert.equal(runs(gate.condition, { ...trial, 'env.LAUREL_REVIEW': 'true' }), false);
  for (const step of added.slice(1).filter((s) => s.name !== PUTS_BLOCK)) {
    assert.equal(runs(step.condition, trial), false, step.name);
  }
});

test('the app is stopped and the databases are dropped after a cancelled run and a cancelled create', () => {
  const known = { ...healthy, 'steps.evidence.outputs.run': 'true', 'steps.evidence_install.outcome': 'success' };
  const drop = steps.find((s) => s.name === 'Drop the evidence databases');
  const stop = steps.find((s) => s.name === 'Stop the captured app');
  for (const outcome of ['success', 'failure', 'cancelled']) {
    assert.equal(runs(drop.condition, { ...known, 'steps.evidence_db.outcome': outcome }, { cancelled: true }), true, outcome);
  }
  assert.equal(runs(stop.condition, known, { cancelled: true }), true);
  assert.ok(steps.indexOf(stop) < steps.indexOf(drop));
});

test('only the create and drop steps can read the SQL admin password', () => {
  const holders = steps.filter((s) => s.text.includes('LAUREL_SQL_ADMIN_PASSWORD'));
  assert.deepEqual(holders.map((s) => s.name), ['Create the evidence databases', 'Drop the evidence databases']);
  for (const step of holders) {
    assert.equal(step.text.match(/LAUREL_SQL_ADMIN_PASSWORD/g).length, 2, 'the env line and nothing else');
    assert.match(step.text, /^ {10}LAUREL_SQL_ADMIN_PASSWORD: \$\{\{ secrets\.LAUREL_SQL_ADMIN_PASSWORD \}\}$/m);
    assert.ok(!/\bsudo\b|capture\.sh/.test(step.text), step.name);
  }
  const beforeSteps = job.slice(0, job.indexOf('\n    steps:'));
  assert.ok(!beforeSteps.includes('SQL_ADMIN'), 'never on the job');
});

test('the steps that start branch code name no secret or token', () => {
  for (const id of ['evidence_capture', 'evidence_capture2']) {
    const { text } = steps.find((s) => s.id === id);
    assert.ok(!/secrets\.|token/i.test(text), id);
  }
});

test('no added step puts an expression inside a script', () => {
  for (const step of added) {
    for (const key of ['run', 'script']) {
      const at = step.text.search(new RegExp(`^ +${key}: `, 'm'));
      if (at === -1) continue;
      assert.ok(!step.text.slice(at).includes('${{'), `${step.name} ${key}`);
    }
  }
});

test('the new token reads one repo and nothing more', () => {
  const { text } = steps.find((s) => s.id === 'evidence_token');
  assert.deepEqual(text.match(/permission-\S+: \S+/g), ['permission-contents: read']);
  assert.match(text, /^ {10}repositories: \$\{\{ steps\.evidence\.outputs\.other \}\}$/m);
  assert.equal(job.match(/create-github-app-token@/g).length, 2);
});

test("publishing runs staging's copy of pr-evidence", () => {
  const { text } = steps.find((s) => s.id === 'evidence_publish');
  assert.match(text, /ruby \/opt\/laurel-capture\/api\/bin\/pr-evidence publish/);
});
