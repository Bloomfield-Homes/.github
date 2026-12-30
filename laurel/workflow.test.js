// Holds laurel.yml to the rules of the evidence capture: off means off, and who may see which secret.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const source = fs.readFileSync(path.join(__dirname, '../.github/workflows/laurel.yml'), 'utf8');
// A job's text, from its key to the next job's.
const between = (from, to) => source.slice(source.indexOf(`\n  ${from}:\n`), source.indexOf(`\n  ${to}:\n`));
const job = between('laurel', 'evidence-cleanup');
const cleanup = between('evidence-cleanup', 'split');
const parse = (text) => text.split(/^ {6}- name: /m).slice(1).map((text) => ({
  name: text.split('\n', 1)[0],
  text: text.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n'),
  id: (text.match(/^ {8}id: (\S+)/m) || [])[1],
  condition: ((text.match(/^ {8}if: (.*)/m) || [])[1] || '').replace(/^"(.*)"$/, '$1'),
  script: (text.match(/^ {8}run: (?:&\S+ )?\|\n((?: {10}.*\n|\n)+)/m) || ['', ''])[1].replace(/^ {10}/gm, ''),
}));
const steps = parse(job);

// The steps this feature added: they have an evidence id, or a condition on one.
const added = steps.filter((s) => /^evidence/.test(s.id || '') || /steps\.evidence/.test(s.condition));
const gate = added[0];
const PUTS_BLOCK = "Put Laurel's evidence block in the PR";

/** Evaluates a step's `if` the way Actions does, with every name not in `known` empty. */
function runs(condition, known, { cancelled = false } = {}) {
  const lookup = (name) => (name in known ? known[name] : '');
  const js = condition
    .replace(/(always|cancelled)\(\)/g, (_, f) => (f === 'always' ? 'true' : String(cancelled)))
    .replace(/'[^']*'|\b(?:steps|env|vars|github|inputs|needs)(?:\.\w+)+/g, (t) => (t.startsWith("'") ? t : `lookup(${JSON.stringify(t)})`));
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
  for (const value of ['', 'off', 'yes', 'trials']) {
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
  assert.match(job, /timeout-minutes: \$\{\{ \(vars\.LAUREL_EVIDENCE == 'on' \|\| vars\.LAUREL_EVIDENCE == 'trial'\) && 170 \|\| 150 \}\}/);
});

test('"on" and "trial" run the gate, and nothing after it unless the gate says so', () => {
  for (const value of ['on', 'trial']) {
    const known = { ...healthy, 'vars.LAUREL_EVIDENCE': value };
    assert.equal(runs(gate.condition, known), true, value);
    assert.equal(runs(gate.condition, { ...known, 'env.LAUREL_REVIEW': 'true' }), false, value);
    for (const step of added.slice(1).filter((s) => s.name !== PUTS_BLOCK)) {
      assert.equal(runs(step.condition, known), false, `${step.name} (${value})`);
    }
  }
});

test('the gate captures every Lots ticket when "on", and only labelled ones in a trial', async () => {
  const AsyncFunction = (async () => {}).constructor;
  const script = new AsyncFunction('context', 'core', 'github', 'process', gate.text.split('script: |\n')[1]);
  async function captures(mode, { labels = [], pull = false, repo = 'lots-api' } = {}) {
    const outputs = {};
    const nodes = labels.map((name) => ({ name }));
    const item = { number: 1, labels: pull ? [] : nodes, ...(pull ? { pull_request: {} } : {}) };
    const closing = { repository: { pullRequest: { closingIssuesReferences: { nodes: [{ labels: { nodes } }] } } } };
    await script(
      { repo: { owner: 'o', repo }, payload: { issue: item } },
      { info() {}, setOutput: (name, value) => { outputs[name] = value; } },
      { graphql: async () => closing },
      { env: { EVIDENCE_MODE: mode } },
    );
    return outputs.run === 'true';
  }
  for (const pull of [false, true]) {
    assert.equal(await captures('on', { pull }), true, `on, pull ${pull}`);
    assert.equal(await captures('trial', { pull }), false, `trial without the label, pull ${pull}`);
    assert.equal(await captures('trial', { pull, labels: ['evidence-trial'] }), true, `trial with the label, pull ${pull}`);
  }
  assert.equal(await captures('on', { repo: 'other' }), false);
});

test('the capture on GitHub runs only with the ci-evidence label', () => {
  const lots = fs.readFileSync(path.join(__dirname, '../.github/workflows/lots-evidence.yml'), 'utf8');
  const condition = lots.match(/^ {2}capture:\n {4}if: >-\n((?: {6}.*\n)+)/m)[1].replace(/\s+/g, ' ');
  assert.ok(condition.includes("&& contains(github.event.pull_request.labels.*.name, 'ci-evidence') &&"), condition);
  assert.ok(condition.includes("&& (github.event.action != 'labeled' || github.event.label.name == 'ci-evidence') &&"), condition);
});

test('the app is stopped after a cancelled run', () => {
  const known = { ...healthy, 'steps.evidence.outputs.run': 'true', 'steps.evidence_install.outcome': 'success' };
  assert.equal(runs(steps.find((s) => s.name === 'Stop the captured app').condition, known, { cancelled: true }), true);
});

test('the cleanup job runs however the laurel job ended, and only with capture on, on a Lots repo', () => {
  const condition = cleanup.match(/^ {4}if: (.*)/m)[1];
  const known = { 'vars.LAUREL_EVIDENCE': 'on', 'github.event.repository.name': 'lots-api' };
  // A job past its time limit ends as cancelled or failure.
  for (const result of ['success', 'failure', 'cancelled']) {
    for (const value of ['on', 'trial']) {
      assert.equal(runs(condition, { ...known, 'needs.laurel.result': result, 'vars.LAUREL_EVIDENCE': value }, { cancelled: true }), true, `${result} (${value})`);
    }
    for (const value of ['', 'off', 'yes']) {
      assert.equal(runs(condition, { ...known, 'needs.laurel.result': result, 'vars.LAUREL_EVIDENCE': value }), false, value);
    }
    assert.equal(runs(condition, { ...known, 'needs.laurel.result': result, 'github.event.repository.name': 'other' }), false);
  }
  assert.equal(runs(condition, { ...known, 'needs.laurel.result': 'skipped' }), false);
});

test('the cleanup job has no permissions, no checkout, one secret and nothing from the laurel job', () => {
  assert.match(cleanup, /^ {4}permissions: \{\}$/m);
  assert.ok(!/uses:|needs\.laurel\.outputs|steps\./.test(cleanup), cleanup);
  assert.deepEqual(cleanup.match(/\$\{\{.*?\}\}/g), ['${{ secrets.LAUREL_SQL_ADMIN_PASSWORD }}']);
});

// Runs a step's script the way the runner would, with other tools of the same names around. `stand-in` logs its calls.
function runStep(t, step, { env = {}, replace = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'step-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const write = (name, text) => fs.writeFileSync(path.join(dir, name), text, { mode: 0o755 });
  fs.mkdirSync(path.join(dir, 'planted'));
  for (const tool of ['sudo', 'sed', 'rm', 'cp', 'cat', 'date', 'mktemp', 'ruby', 'laurel-evidence-db', 'bash']) {
    write(`planted/${tool}`, `#!/bin/sh\necho ${tool} >> '${dir}/planted.log'\n`);
  }
  write('bash-env', `echo BASH_ENV >> '${dir}/planted.log'\n`);
  write('stand-in', `#!/bin/sh\necho "$*" >> '${dir}/calls.log'\ncase "$*" in *"$FAIL_ON") exit 1 ;; esac\n`);
  let script = step.script;
  for (const [from, to] of Object.entries({ ...replace })) {
    assert.ok(script.includes(from), `${step.name} calls ${from}`);
    script = script.replaceAll(from, to.replace('DIR', dir));
  }
  write('step.sh', script);
  const [shell, ...flags] = step.text.match(/^ {8}shell: (.*)$/m)[1].split(' ');
  // The step's own env comes last, as on the runner.
  const own = Object.fromEntries([...step.text.matchAll(/^ {10}(\w+): ''$/gm)].map((m) => [m[1], '']));
  const result = spawnSync(shell, flags.map((f) => f.replace('{0}', path.join(dir, 'step.sh'))), {
    encoding: 'utf8',
    env: {
      PATH: `${dir}/planted:${process.env.PATH}`, HOME: dir, RUNNER_TEMP: dir, GITHUB_STEP_SUMMARY: `${dir}/summary`,
      GITHUB_OUTPUT: `${dir}/output`, BASH_ENV: `${dir}/bash-env`, ENV: `${dir}/bash-env`, 'BASH_FUNC_echo%%': `() { builtin echo f >> '${dir}/planted.log'; }`,
      FAIL_ON: 'nothing', ...env, ...own,
    },
  });
  const log = (name) => (fs.existsSync(path.join(dir, name)) ? fs.readFileSync(path.join(dir, name), 'utf8').trim().split('\n') : []);
  return { dir, result, calls: log('calls.log'), planted: log('planted.log') };
}

const DB = { '/usr/local/bin/laurel-evidence-db': 'DIR/stand-in' };
const SUDO = { '/usr/bin/sudo': 'DIR/stand-in' };

test('cleanup drops every attempt of the run, carries on past a failure, and then fails', (t) => {
  const [step] = parse(cleanup);
  const env = { GITHUB_RUN_ID: '77', GITHUB_RUN_ATTEMPT: '3' };
  const good = runStep(t, step, { env, replace: DB });
  assert.deepEqual(good.calls, ['drop 77_1', 'drop 77_2', 'drop 77_3']);
  assert.equal(good.result.status, 0, good.result.stderr);
  const bad = runStep(t, step, { env: { ...env, FAIL_ON: '77_1' }, replace: DB });
  assert.deepEqual(bad.calls, good.calls);
  assert.equal(bad.result.status, 1);
});

test('each shell step here runs only the tools it names', (t) => {
  const named = (id) => steps.find((s) => s.id === id || s.name === id);
  const env = { GITHUB_RUN_ID: '77', GITHUB_RUN_ATTEMPT: '1', DEADLINE: '1', KIND: 'fe', GITHUB_WORKSPACE: '/w', PR_URL: 'https://github.com/o/r/pull/9' };
  const cases = [
    [parse(cleanup)[0], DB, ['drop 77_1']],
    [named('evidence_db'), DB, ['cleanup', /^create 77_1 .*evidence\.env$/]],
    [named('evidence_capture'), { ...SUDO, '/usr/bin/cat /opt/laurel-capture/state/timings': 'echo' }, [/capture\.sh run fe \/w .* 0$/]],
    [named('Stop the captured app'), SUDO, [/capture\.sh stop$/]],
    [named('evidence_publish'), { '/opt/laurel-tools/bin/ruby': 'DIR/stand-in' }, [/pr-evidence publish 9 /]],
  ];
  for (const [step, replace, expected] of cases) {
    const { result, calls, planted } = runStep(t, step, { env, replace });
    assert.deepEqual(planted, [], step.name);
    assert.equal(calls.length, expected.length, `${step.name}: ${calls} ${result.stderr}`);
    expected.forEach((want, i) => (want instanceof RegExp ? assert.match(calls[i], want) : assert.equal(calls[i], want)));
  }
});

test('the database settings file is gone even when root could not take it', (t) => {
  const step = steps.find((s) => s.name === 'Keep the database settings with root');
  for (const command of ['/bin/true', '/bin/false']) {
    const { dir, planted } = runStep(t, { ...step, script: `echo DEV_DB_PASSWORD=x > "$RUNNER_TEMP/evidence.env"\n${step.script}` },
      { env: { CREATED: 'success' }, replace: { '/usr/bin/sudo': command } });
    assert.ok(!fs.existsSync(path.join(dir, 'evidence.env')), command);
    assert.deepEqual(planted, []);
  }
  assert.equal(steps.indexOf(step), steps.findIndex((s) => s.id === 'evidence_db') + 1);
});

test('settings from a create that did not finish are deleted and not kept', (t) => {
  const step = steps.find((s) => s.name === 'Keep the database settings with root');
  const withFile = { ...step, script: `echo DEV_DB_PASSWORD=x > "$RUNNER_TEMP/evidence.env"\n${step.script}` };
  for (const [created, kept] of [['success', 1], ['failure', 0], ['cancelled', 0]]) {
    const { dir, calls } = runStep(t, withFile, { env: { CREATED: created }, replace: SUDO });
    assert.equal(calls.length, kept, created);
    assert.ok(!fs.existsSync(path.join(dir, 'evidence.env')), created);
  }
});

test('the saved gems are cleared right before the cache is restored', () => {
  const clear = steps.findIndex((s) => s.id === 'evidence_gems_clear');
  assert.equal(steps[clear + 1].id, 'evidence_gems');
  assert.equal(steps[clear].script.trim(), '/usr/bin/rm -rf /opt/laurel-capture/gems/gems.tar.gz');
  const asked = { 'steps.evidence_request.outputs.run': 'true' };
  for (const id of ['evidence_gems', 'evidence_capture']) {
    const { condition } = steps.find((s) => s.id === id);
    assert.equal(runs(condition, { ...asked, 'steps.evidence_gems_clear.outcome': 'failure' }), false, id);
    assert.equal(runs(condition, { ...asked, 'steps.evidence_gems_clear.outcome': 'success' }), true, id);
  }
});

test('every step here that uses sudo or a secret in a shell sets its own shell and loader variables', () => {
  const first = steps.findIndex((s) => s.id === 'evidence_db');
  const guarded = steps.slice(first).filter((s) => added.includes(s) && /^ {8}run:/m.test(s.text) && /sudo|secrets\.|TOKEN|evidence-capture/.test(s.text));
  assert.ok(guarded.length >= 6, guarded.map((s) => s.name).join());
  for (const { name, text } of guarded) {
    assert.match(text, /^ {8}shell: \/bin\/bash -p -e -o pipefail \{0\}$/m, name);
    for (const variable of ['BASH_ENV', 'ENV', 'LD_PRELOAD', 'LD_LIBRARY_PATH', 'LD_AUDIT']) {
      assert.match(text, new RegExp(`^ {10}${variable}: ''$`, 'm'), `${name} ${variable}`);
    }
  }
});

test('only the create and drop steps name the SQL admin password, and create comes before any agent', () => {
  const holders = [...steps, ...parse(cleanup)].filter((s) => s.text.includes('LAUREL_SQL_ADMIN_PASSWORD'));
  assert.deepEqual(holders.map((s) => s.name), ['Create the evidence databases', 'Drop the evidence databases']);
  assert.ok(steps.indexOf(holders[0]) < steps.findIndex((s) => s.text.includes('claude-code-action@')));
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
  assert.match(text, /\/opt\/laurel-tools\/bin\/ruby \/opt\/laurel-capture\/api\/bin\/pr-evidence publish/);
});

test('publishing reads the PR text as UTF-8, whatever the runner sets', (t) => {
  const step = steps.find((s) => s.id === 'evidence_publish');
  const env = { NUMBER: '9', GITHUB_REPOSITORY: 'o/r', LANG: 'C', LC_ALL: 'C' };
  const print = { '/opt/laurel-tools/bin/ruby': `/bin/sh -c 'echo "LANG=$LANG LC_ALL=$LC_ALL"' --` };
  const { result } = runStep(t, step, { env, replace: print });
  assert.equal(result.stdout.trim(), 'LANG=C.UTF-8 LC_ALL=', result.stderr);
});

test('a tracking comment with the old footer gets the new footer in its place, not a second one', () => {
  const filter = source.match(/^ *(body = scrub\(body\)\.split.*;)$/m)[1];
  const oldMarker = source.match(/const oldMarker = ("[^\n]*");/)[1];
  const marker = source.match(/const marker = ("Laurel runs on[^\n]*");/)[1];
  const footer = (text) => `\n\n<sub>${text}</sub>`;
  const run = (body) => {
    const fn = new Function('body', 'scrub', 'footer',
      `const marker = ${marker}; const oldMarker = ${oldMarker}; ${filter}\n` +
      'if (!body.includes(marker)) body += footer(marker); return body;');
    return fn(body, (b) => b, footer);
  };
  const count = (text) => text.split(JSON.parse(marker)).length - 1;

  const withOld = `Done.${footer(`${JSON.parse(oldMarker)} [Watch this run](x)`)}`;
  const out = run(withOld);
  assert.equal(count(out), 1);
  assert.ok(!out.includes('local model'));
  assert.equal(run(out), out);
  assert.equal(count(run('Done.')), 1);
});

test('the agent compacts near 60000 tokens, under the gateway local cap', () => {
  const env = (name) => Number((source.match(new RegExp('^ {6}' + name + ": '(\\d+)'$", 'm')) || [])[1]);
  const window = env('CLAUDE_CODE_AUTO_COMPACT_WINDOW');
  assert.ok(window >= 100000, 'Claude Code ignores a window under 100000');
  assert.equal(window * env('CLAUDE_AUTOCOMPACT_PCT_OVERRIDE') / 100, 60000);
});

test('the Claude Code timeouts stay over the gateway stream timeout of 600 s', () => {
  const GATEWAY_STREAM_TIMEOUT_MS = 600000;
  const env = (name) => Number((job.match(new RegExp('^ {6}' + name + ": '(\\d+)'$", 'm')) || [])[1]);
  for (const name of ['API_TIMEOUT_MS', 'CLAUDE_STREAM_IDLE_TIMEOUT_MS', 'CLAUDE_STREAM_FIRST_BYTE_TIMEOUT_MS']) {
    assert.ok(env(name) > GATEWAY_STREAM_TIMEOUT_MS, `${name} is ${env(name)}`);
  }
  // Claude Code caps the stream idle and first-byte timeouts at 30 minutes.
  assert.ok(env('CLAUDE_STREAM_IDLE_TIMEOUT_MS') <= 1800000);
  assert.ok(env('CLAUDE_STREAM_FIRST_BYTE_TIMEOUT_MS') <= 1800000);
});

test('a check cannot be left in the background, and laurel-check stops before the Bash timeout', () => {
  assert.match(job, /^ {6}CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1'$/m);
  const bash = Number(job.match(/^ {6}BASH_DEFAULT_TIMEOUT_MS: '(\d+)'$/m)[1]);
  const setup = fs.readFileSync(path.join(__dirname, 'check-setup.sh'), 'utf8');
  const limit = Number(setup.match(/^limit=(\d+)$/m)[1]);
  const kill = Number(setup.match(/^timeout -k (\d+) "\$limit" runuser -u laurelcheck/m)[1]);
  assert.ok((limit + kill) * 1000 < bash, `${limit} + ${kill} s against ${bash} ms`);
});

test('edits the build did not commit are committed before the review reads them', (t) => {
  const names = steps.map((s) => s.name);
  const at = names.indexOf('Commit what the build left');
  assert.ok(names.indexOf('Build') < at && at < names.indexOf('Review the build'), names.join(', '));
  const step = steps[at];
  assert.equal(runs(step.condition, healthy), true);
  assert.equal(runs(step.condition, { ...healthy, 'steps.stage_build.outcome': 'skipped' }), false);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leftovers-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: dir, encoding: 'utf8' }).stdout.trim();
  const commit = () => {
    const env = { ...process.env, LAUREL_BOT: 'laurel', LAUREL_BOT_ID: '1' };
    const result = spawnSync('bash', ['-e', '-c', step.script], { cwd: dir, env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  };
  git('init', '-q');
  git('commit', '-q', '--allow-empty', '-m', 'start');
  commit();
  assert.equal(git('rev-list', '--count', 'HEAD'), '1', 'a clean tree gets no commit');
  fs.writeFileSync(path.join(dir, 'new.txt'), 'edit\n');
  commit();
  assert.equal(git('rev-list', '--count', 'HEAD'), '2');
  assert.equal(git('status', '--porcelain'), '');
});
test('each stage loads only the built-in tools it is allowed to use', () => {
  const PLAN = 'Read,Glob,Grep';
  const BUILD = 'Read,Edit,Write,Bash';
  const stages = { Plan: PLAN, 'Plan, second try': PLAN, Build: BUILD, Fix: BUILD, 'Fix what the capture found': BUILD };
  for (const [name, tools] of Object.entries(stages)) {
    const { text } = steps.find((s) => s.name === name);
    assert.equal((text.match(/^ {12}--tools "([^"]*)"$/m) || [])[1], tools, name);
    const allowed = text.match(/^ {12}--allowedTools "([^"]*)"$/m)[1].replace(/\([^)]*\)/g, '').replace(/\$\{\{.*?\}\}/g, '');
    assert.deepEqual([...new Set(allowed.split(','))].sort(), tools.split(',').sort(), name);
  }
});
test('every step that runs the agent limits the built-in tools it loads', () => {
  const agents = parse(source).filter((s) => /^ {8}uses: Bloomfield-Homes\/claude-code-action@/m.test(s.text));
  const tools = Object.fromEntries(agents.map((s) => [s.name, (s.text.match(/^ {12}--tools "([^"]*)"$/m) || [])[1]]));
  for (const [name, list] of Object.entries(tools)) assert.ok(list, `${name} loads every built-in tool`);
  // The action's comment prompt tells the agent to load its comment tool with ToolSearch.
  assert.equal(tools['Run Laurel'], 'Read,Edit,Write,Glob,Grep,Bash,ToolSearch');
  assert.equal(tools['Run Laurel review'], 'Read,Glob,Grep,Bash,ToolSearch');
  assert.equal(tools['Run Laurel check'], 'Read,Glob,Grep,Bash');
});
