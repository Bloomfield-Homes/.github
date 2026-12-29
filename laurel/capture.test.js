// Runs capture.sh with its folders moved to a temporary one, and stand-ins for the second user, the gems, the packages
// and the Lots app. What needs a real second user, database or browser is not covered here.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const PNG = Buffer.concat([
  Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'), Buffer.from('pixels'),
  Buffer.from('0000000049454e44ae426082', 'hex'),
]);
const SETTINGS = ['LOTS_FAKE_DB_SERVER=sqlserver:1433', 'DEV_DB_HOST=sqlserver', 'DEV_DB_PORT=1433', 'DEV_DB_USERNAME=evidence_1',
  'DEV_DB_PASSWORD=Aa1fakepassword', 'GOTENBERG_ENDPOINT=http://gotenberg:3000', 'LAUREL_EVIDENCE_DB=Lots_evidence_1',
  'LAUREL_EVIDENCE_DB_STAGING=Lots_evidence_1_staging'].join('\n') + '\n';

// Marks a page after every label, so both manifests and the comparison have something to hold.
const SHOOT = `label=$2; out=$4
cp "$PROBE/pixel.png" "$out/$label-page-a.png"
echo '[{"kind":"page","caption":"/a","file":"'$label'-page-a.png","focus":[]}]' > "$out/$label-manifest.json"`;
const COMPARE = `for f in crop-before crop-after diff; do cp "$PROBE/pixel.png" "$2/$f-page-a.png"; done
echo '[{"image":"page-a.png","changed":5}]' > "$2/compare.json"`;

function rig(t, { start = '', install = '', shoot = SHOOT, compare = COMPARE } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'capture-')));
  const at = (...parts) => path.join(root, ...parts);
  const write = (file, text, mode = 0o755) => {
    fs.mkdirSync(path.dirname(at(file)), { recursive: true });
    fs.writeFileSync(at(file), text, { mode });
  };
  const bash = (text) => `#!/bin/bash\nPROBE=${at('probe')}\n${text}\n`;
  // Every process started through the runuser stand-in carries this, which is how the pkill stand-in finds them.
  const mark = `CAPTURE_TEST_USER=${root}`;
  const marked = `grep -lsaF '${mark}' /proc/[0-9]*/environ | cut -d/ -f3 | grep -vxF -e $$ -e $PPID`;
  // Like the real one, it sets HOME to the user's own home.
  write('tools/bin/runuser', bash(`shift 3\nexport ${mark} HOME=${at('own-home')}\nexec "$@"`));
  write('tools/bin/pgrep', bash(`found=$(${marked}); [ -n "$found" ]`));
  write('tools/bin/pkill', bash(`for p in $(${marked}); do kill -KILL $p 2>/dev/null; done; true`));
  write('tools/bin/chown', bash('true'));
  write('tools/bin/install', bash(`args=(); while [ $# -gt 0 ]; do
    case "$1" in -o|-g) shift 2 ;; *) args+=("$1"); shift ;; esac; done; exec /usr/bin/install "\${args[@]}"`));
  write('tools/bin/bundle', bash(`echo "gems $PWD" >> "$PROBE/calls"; mkdir -p "$BUNDLE_PATH"; touch "$BUNDLE_PATH/gem"\n${install}`));
  write('tools/bin/yarn', bash(`echo "yarn $PWD" >> "$PROBE/calls"; mkdir -p node_modules\n${install}`));
  write('tools/bin/redis-server', bash('true'));
  write('tools/bin/ruby', bash('exec bash "$@"'));
  fs.symlinkSync(process.execPath, at('tools/bin/node'));
  fs.mkdirSync(at('tools/playwright/node_modules'), { recursive: true });
  write('probe/pixel.png', PNG);
  // Node looks for one in every parent folder, and one in the shared temporary folder could be broken.
  write('package.json', '{}');
  write('block.md', '<!--evidence\npage: /a\n-->', 0o600);

  for (const version of ['staging', 'branch']) {
    write(`${version}/api/bin/verify-stack`, bash(`env > "$PROBE/env-$DEV_DB_NAME"
      echo "start ${version} $DEV_DB_NAME $3" >> "$PROBE/calls"
      ${version === 'branch' ? start : ''}
      echo "APP http://localhost:5180"`));
    write(`${version}/api/bin/pr-evidence`, bash(`if [ "$1" = capture ]; then\n${shoot}\nelse\n${compare}\nfi`));
    write(`${version}/fe/package.json`, '{}');
    write(`${version}/fe/yarn.lock`, 'same');
    write(`${version}/fe/version`, version);
    write(`${version}/fe/.git/config`, 'token');
  }
  let script = fs.readFileSync(path.join(__dirname, 'capture.sh'), 'utf8');
  for (const [from, to] of [['/usr/sbin/runuser', at('tools/bin/runuser')], ['/usr/bin/pgrep', at('tools/bin/pgrep')],
    ['/usr/bin/pkill', at('tools/bin/pkill')], ['/opt/laurel-tools', at('tools')], ['/opt/laurel-capture', at('opt')],
    ['/var/lib/laurel-check/evidence', at('work')], ['/sys/fs/cgroup', at('cgroup')]]) {
    assert.ok(script.includes(from), from);
    script = script.replaceAll(from, to);
  }
  write('lib/capture.sh', script);
  write('lib/evidence.js', fs.readFileSync(path.join(__dirname, 'evidence.js')));

  const env = { PATH: process.env.PATH, HOME: root, GH_TOKEN: 'ghs_fake', LAUREL_SQL_ADMIN_PASSWORD: 'admin-fake' };
  const call = (args, input = '') => spawnSync(at('lib/capture.sh'), args, { input, env, encoding: 'utf8', timeout: 60000 });
  t.after(() => {
    spawnSync(at('tools/bin/pkill'));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const state = (name) => fs.readFileSync(at('opt/state', name), 'utf8').trim();
  // Fails with the logs, which say why.
  const outcome = (expected) => {
    if (state('outcome') === expected) return;
    const logs = fs.readdirSync(at('opt/state')).filter((f) => /\.log$|^error$/.test(f));
    assert.fail(`${state('outcome')}, not ${expected}\n${logs.map((f) => `${f}: ${state(f)}`).join('\n')}`);
  };
  const installed = call(['install', at('lib'), at('staging/api'), at('staging/fe'), os.userInfo().username]);
  assert.equal(installed.status, 0, installed.stderr);
  assert.equal(call(['settings'], SETTINGS).status, 0);
  return {
    at, call, env, state, write, outcome,
    run: (kind = 'fe', seconds = '600') => call(['run', kind, at('branch', kind), at('block.md'), seconds]),
    calls: () => fs.readFileSync(at('probe/calls'), 'utf8').trim().split('\n'),
  };
}

test('a front-end change runs on staging\'s API, with one database for each version', (t) => {
  const r = rig(t);
  r.run('fe');
  r.outcome('ok');
  const starts = r.calls().filter((l) => l.startsWith('start'));
  assert.deepEqual(starts, [
    `start staging Lots_evidence_1_staging ${r.at('work/fe-staging')}`, `start staging Lots_evidence_1 ${r.at('work/fe-branch')}`,
  ]);
  assert.equal(fs.readFileSync(r.at('work/fe-branch/version'), 'utf8'), 'branch');
  assert.ok(!fs.existsSync(r.at('work/fe-branch/.git')), 'the push token stays out of the copy');
  assert.deepEqual(fs.readdirSync(r.at('opt/state/out')).sort(), ['after-manifest.json', 'after-page-a.png', 'before-manifest.json',
    'before-page-a.png', 'compare.json', 'crop-after-page-a.png', 'crop-before-page-a.png', 'diff-page-a.png']);
});

test('an API change runs the branch API with staging\'s front end', (t) => {
  const r = rig(t);
  r.run('api');
  r.outcome('ok');
  assert.ok(r.calls().includes(`start branch Lots_evidence_1 ${r.at('work/fe-staging')}`), r.calls().join('\n'));
});

test('the memory number leaves out the file cache', (t) => {
  const r = rig(t);
  const mb = (n) => n * 1048576;
  r.write('cgroup/memory.peak', `${mb(6144)}\n`);
  r.write('cgroup/memory.current', `${mb(6000)}\n`);
  r.write('cgroup/memory.stat', `anon ${mb(1900)}\nfile ${mb(3700)}\ninactive_file ${mb(3000)}\nactive_file ${mb(700)}\nslab_reclaimable ${mb(200)}\n`);
  r.run('fe');
  r.outcome('ok');
  assert.match(r.state('timings'), /^peak memory of this runner so far, with file cache: 6144 MB$/m);
  assert.match(r.state('timings'), /^highest memory read in this capture, without file cache: 2100 MB$/m);
});

test('the app sees its own database login and nothing else from the job', (t) => {
  const r = rig(t);
  r.run('fe');
  const env = fs.readFileSync(r.at('probe/env-Lots_evidence_1'), 'utf8');
  assert.match(env, /^DEV_DB_PASSWORD=Aa1fakepassword$/m);
  assert.ok(env.includes(`HOME=${r.at('work/stage-after.')}`), 'each stage has a home of its own');
  assert.ok(!/GH_TOKEN|ghs_fake|SQL_ADMIN|admin-fake/.test(env), env);
});

test('a branch that does not start is a failure, with a cleaned log and no password', (t) => {
  const r = rig(t, { start: 'echo "##[error]boom $DEV_DB_PASSWORD"; echo "::set-output name=x::y"; exit 1' });
  // Only an API change runs the branch's verify-stack.
  const { stdout } = r.run('api');
  r.outcome('failed');
  assert.match(r.state('error'), /did not start from this branch/);
  assert.match(r.state('error'), /boom \[password\]/);
  assert.ok(!stdout.includes('Aa1fakepassword') && !/^\s*(::|##\[)/m.test(stdout), stdout);
});

test('a second capture keeps staging\'s pictures and starts only the branch', (t) => {
  const r = rig(t);
  r.run('fe');
  const before = r.calls().length;
  r.run('fe');
  r.outcome('ok');
  assert.deepEqual(r.calls().slice(before).filter((l) => l.startsWith('start')).length, 1);
});

test('hostile files stay behind, and the capture is a failure', (t) => {
  const r = rig(t, {
    shoot: `${SHOOT}
      if [ "$label" = after ]; then
        ln -s /etc/passwd "$out/after-link.png"; echo hi > "$out/after-x.sh"
        echo '[{"kind":"page","caption":"a","file":"after-page-a.png"},{"kind":"page","caption":"l","file":"after-link.png"},{"kind":"download","file":"after-x.sh"}]' > "$out/after-manifest.json"
      fi`,
  });
  r.run('fe');
  r.outcome('failed');
  assert.match(r.state('error'), /after-link\.png.*not a regular file/);
  const out = fs.readdirSync(r.at('opt/state/out'));
  assert.ok(!out.includes('after-link.png') && !out.includes('after-x.sh') && out.includes('after-page-a.png'), out.join());
});

test('a capture past its time is stopped, with everything it started', (t) => {
  const r = rig(t, { start: 'sleep 300 & sleep 300' });
  const script = fs.readFileSync(r.at('lib/capture.sh'), 'utf8').replace('-ge 60 ]', '-ge 1 ]');
  r.write('lib/capture.sh', script);
  const began = Date.now();
  r.run('api', '6');
  assert.ok(Date.now() - began < 30000);
  r.outcome('failed');
  assert.match(r.state('error'), /ran out of time/);
  assert.notEqual(spawnSync(r.at('tools/bin/pgrep')).status, 0, 'processes are left');
});

test('nothing an install left running is there when the next folders are made', (t) => {
  // Each install leaves a loop. The install stand-in logs every one still alive whenever root makes a folder.
  const r = rig(t, { install: '(while :; do sleep 0.1; done) >/dev/null 2>&1 &' });
  r.write('tools/bin/install', fs.readFileSync(r.at('tools/bin/install'), 'utf8')
    .replace('args=()', `"${r.at('tools/bin/pgrep')}" && echo "$*" >> "$PROBE/alive"; args=()`));
  r.run('api');
  r.outcome('ok');
  assert.ok(!fs.existsSync(r.at('probe/alive')), 'processes were alive');
  assert.notEqual(spawnSync(r.at('tools/bin/pgrep')).status, 0, 'processes are left');
});

test('processes that cannot be ended stop the run before root makes another folder', (t) => {
  const r = rig(t);
  // The check fails from the first branch install on. 3 is pgrep's own error, which must not pass for "none found".
  for (const [file, code] of [['still-there', 0], ['broken', 3]]) {
    r.write('tools/bin/pgrep', `#!/bin/bash\n[ ! -f "${r.at('probe', file)}" ] && exit 1\nexit ${code}\n`);
    r.write('tools/bin/bundle', `#!/bin/bash\ncase "$PWD" in *api-branch) touch "${r.at('probe', file)}" ;; esac\n`);
    fs.rmSync(r.at('opt/state/staging-done'), { force: true });
    r.run('api');
    r.outcome('setup');
    const stages = fs.readdirSync(r.at('work')).filter((name) => name.startsWith('stage-after'));
    assert.deepEqual(stages, [], file);
  }
});

test('stop ends a capture that a cancelled step left running, and forgets the settings', async (t) => {
  const r = rig(t, { start: 'touch "$PROBE/started"; sleep 300' });
  const running = spawn(r.at('lib/capture.sh'), ['run', 'api', r.at('branch/api'), r.at('block.md'), '600'], { env: r.env, stdio: 'ignore' });
  const ended = new Promise((resolve) => { running.on('exit', resolve); });
  while (!fs.existsSync(r.at('probe/started'))) await new Promise((resolve) => { setTimeout(resolve, 100); });
  assert.equal(r.call(['stop']).status, 0);
  await ended;
  r.outcome('setup');
  assert.ok(!fs.existsSync(r.at('opt/state/settings')));
  assert.notEqual(spawnSync(r.at('tools/bin/pgrep')).status, 0, 'processes are left');
});

test('a capture that reports success with no pictures is a failure', (t) => {
  const r = rig(t, { shoot: 'echo "[]" > "$4/$2-manifest.json"', compare: 'echo "[]" > "$2/compare.json"' });
  r.run('fe');
  r.outcome('failed');
  assert.match(r.state('error'), /Nothing was captured/);
});

test('both captures share 20 minutes, and one with no time left is not called a fault of the branch', (t) => {
  const r = rig(t);
  r.run('fe');
  r.write('opt/state/used', '1190', 0o644);
  r.run('fe', '1200');
  r.outcome('setup');
  assert.match(r.state('error'), /no time left/);
});

test('missing or unknown settings stop the run', (t) => {
  const r = rig(t);
  r.call(['settings'], `${SETTINGS}LD_PRELOAD=/tmp/x.so\n`);
  r.run('fe');
  r.outcome('setup');
  assert.ok(!fs.existsSync(r.at('probe/calls')));
});

test('wrong arguments show usage and exit 2', (t) => {
  const r = rig(t);
  const run = (kind, seconds) => r.call(['run', kind, r.at('branch/fe'), r.at('block.md'), seconds]).status;
  for (const [kind, seconds] of [['web', '60'], ['fe', ''], ['fe', '6x'], ['fe', '60\n'], ['fe', '-5'], ['', '60']]) {
    assert.equal(run(kind, seconds), 2, JSON.stringify([kind, seconds]));
  }
  assert.equal(r.call(['nope']).status, 2);
  assert.equal(r.call(['stop', 'extra']).status, 2);
  assert.equal(r.call(['inner', 'nope']).status, 2);
});

