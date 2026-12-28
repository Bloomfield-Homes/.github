// Runs the root half of laurel-check, taken from check-setup.sh, with a stand-in for runuser and short limits.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const setup = fs.readFileSync(path.join(__dirname, 'check-setup.sh'), 'utf8');
const script = setup.match(/laurel-check-root <<'EOF'\n([\s\S]*?)\nEOF\n/)[1];

function laurelCheck(t, commands, args) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'laurel-check-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const name of ['conf', 'ws', 'work', 'bin']) fs.mkdirSync(path.join(dir, name));
  fs.writeFileSync(path.join(dir, 'conf/commands'), commands.join('\n') + '\n');
  fs.writeFileSync(path.join(dir, 'conf/workspace'), path.join(dir, 'ws') + '\n');
  // runuser -u laurelcheck -- <command>
  fs.writeFileSync(path.join(dir, 'bin/runuser'), '#!/bin/bash\nshift 3\nexec "$@"\n', { mode: 0o755 });
  const swap = (text, from, to) => {
    assert.ok(text.includes(from), from);
    return text.replace(from, to);
  };
  let body = swap(script, 'conf=/etc/laurel-check', `conf=${dir}/conf`);
  body = swap(body, 'dest=/var/lib/laurel-check/work', `dest=${dir}/work`);
  body = swap(body, 'limit=540', 'limit=2');
  body = swap(body, 'timeout -k 10', 'timeout -k 1');
  const started = Date.now();
  const result = spawnSync('bash', ['-c', body, 'laurel-check-root', ...args], {
    encoding: 'utf8', env: { ...process.env, PATH: `${dir}/bin:${process.env.PATH}` },
  });
  return { ...result, seconds: (Date.now() - started) / 1000 };
}

test('a check that ignores the stop signal is still stopped, and a process it leaves does not hold the output', (t) => {
  const r = laurelCheck(t, ["slow: echo begin; trap '' TERM; setsid sleep 15 & sleep 15; sleep 15"], ['slow']);
  assert.ok(r.seconds < 10, `${r.seconds} s`);
  assert.match(r.stdout, /^begin$/m);
  assert.match(r.stdout, /'slow' ran past 9 minutes and was stopped/);
  assert.notEqual(r.status, 0);
});

test('a check that ends in time gives its output and its exit status', (t) => {
  const r = laurelCheck(t, ['lint: echo found; exit 3'], ['lint']);
  assert.equal(r.status, 3);
  assert.match(r.stdout, /^found$/m);
  assert.doesNotMatch(r.stdout, /was stopped/);
});

test('test takes the paths of test files, each as one argument', (t) => {
  const r = laurelCheck(t, ["test: printf '<%s>\\n'"], ['test', 'src/a.test.tsx', 'src/b-c/d.spec.ts']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^<src\/a\.test\.tsx>\n<src\/b-c\/d\.spec\.ts>$/m);
});

test('test refuses options, commands and paths outside the repo', (t) => {
  for (const arg of ['--config=x.test.ts', '/etc/a.test.ts', '../a.test.ts', 'src/../../a.test.ts', '$(id).test.ts', 'a b.test.ts', 'src/a.ts']) {
    const r = laurelCheck(t, ['test: echo ran'], ['test', arg]);
    assert.equal(r.status, 2, arg);
    assert.doesNotMatch(r.stdout, /^ran$/m, arg);
  }
});

test('other checks still ignore extra arguments', (t) => {
  const r = laurelCheck(t, ['lint: echo "args: $#"'], ['lint', 'src/a.test.ts']);
  assert.match(r.stdout, /^args: 0$/m);
});