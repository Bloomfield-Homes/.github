// What Laurel's own capture does with a block, files and logs that branch code could have written.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const {
  evidenceBlock, captureBlock, requestedBlock, collect, plainText, captureSection, noteExamples,
  captureFixPrompt,
} = require('./evidence');

const PNG = Buffer.concat([
  Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'), Buffer.from('pixels'),
  Buffer.from('0000000049454e44ae426082', 'hex'),
]);
const PDF = Buffer.from('%PDF-1.7\nfake\n%%EOF\n');

function folders(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'evidence-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const from = path.join(root, 'from');
  fs.mkdirSync(from);
  const put = (name, data) => fs.writeFileSync(path.join(from, name), data);
  const manifest = (stage, items) => put(`${stage}-manifest.json`, JSON.stringify(items));
  return { root, from, to: path.join(root, 'to'), put, manifest };
}
const read = (dir, name) => JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));

test('captureBlock keeps the directives and opens so that CI does not capture it too', () => {
  const block = captureBlock('<!-- evidence\npage: /sales/finals | Export\nnot a directive\nexpect: Closed\n-->');
  assert.equal(block, '<!--evidence\npage: /sales/finals | Export\nexpect: Closed\n-->');
  assert.ok(!block.includes('<!-- evidence'), 'the opening of a block that Laurel did not capture');
  assert.equal(evidenceBlock(block), block, 'a later run must still find it');
});

test('captureBlock refuses a line that could close the comment, and a route that is not a plain path', () => {
  for (const line of ['expect: --!> visible', 'expect: <!-- again', 'page: /a"><img', 'page: /`x`', 'download: /a$(id) | Go']) {
    assert.equal(captureBlock(`<!-- evidence\npage: /ok\n${line}\n-->`), '', line);
  }
});

test('captureBlock caps the number of pages', () => {
  const pages = Array.from({ length: 30 }, (_, i) => `page: /p${i}`).join('\n');
  assert.equal(captureBlock(`<!-- evidence\n${pages}\n-->`).match(/^page:/gm).length, 10);
});

test('requestedBlock ignores a linked or oversized file and uses the fallback', (t) => {
  const { root, from, put } = folders(t);
  const fallback = '<!-- evidence\npage: /fallback\n-->';
  fs.writeFileSync(path.join(root, 'target.md'), '<!-- evidence\npage: /linked\n-->');
  fs.symlinkSync(path.join(root, 'target.md'), path.join(from, 'link.md'));
  put('big.md', `<!-- evidence\npage: /big\n-->${'x'.repeat(30000)}`);
  put('good.md', '<!-- evidence\npage: /good\n-->');
  assert.match(requestedBlock(path.join(from, 'link.md'), fallback), /\/fallback/);
  assert.match(requestedBlock(path.join(from, 'big.md'), fallback), /\/fallback/);
  assert.match(requestedBlock(path.join(from, 'missing.md'), fallback), /\/fallback/);
  assert.match(requestedBlock(path.join(from, 'good.md'), fallback), /\/good/);
});

test('collect copies good files, cleans their names and captions, and drops unknown manifest fields', (t) => {
  const { from, to, put, manifest } = folders(t);
  put('after-page-finals.png', PNG);
  put('after-Sales Summary (1).pdf', PDF);
  put('after-Sales Summary (1)-p1.png', PNG);
  manifest('after', [
    { kind: 'page', caption: '/finals ![x](http://evil) @team Closes #5 WWW.example.com', file: 'after-page-finals.png', focus: [{ x: 1, y: 2, width: 3, height: 4 }, { x: 'no' }], extra: 1 },
    { kind: 'download', file: 'after-Sales Summary (1).pdf', preview: 'after-Sales Summary (1)-p1.png' },
  ]);
  assert.deepEqual(collect(from, to, 'after'), []);
  const [page, download] = read(to, 'after-manifest.json');
  assert.deepEqual(Object.keys(page), ['kind', 'caption', 'file', 'focus']);
  assert.ok(!/[[\]()@#!:]|www\./i.test(page.caption), page.caption);
  assert.deepEqual(page.focus, [{ x: 1, y: 2, width: 3, height: 4 }]);
  assert.deepEqual(download, { kind: 'download', file: 'after-Sales-Summary-1-.pdf', preview: 'after-Sales-Summary-1--p1.png' });
  assert.deepEqual(fs.readFileSync(path.join(to, download.file)), PDF);
});

test('collect refuses a symlink, a hard link, a pipe and a folder', (t) => {
  const { root, from, to, manifest } = folders(t);
  fs.writeFileSync(path.join(root, 'secret.png'), PNG);
  fs.symlinkSync(path.join(root, 'secret.png'), path.join(from, 'after-link.png'));
  fs.linkSync(path.join(root, 'secret.png'), path.join(from, 'after-hard.png'));
  execFileSync('mkfifo', [path.join(from, 'after-pipe.png')]);
  fs.mkdirSync(path.join(from, 'after-dir.png'));
  const names = ['after-link.png', 'after-hard.png', 'after-pipe.png', 'after-dir.png'];
  manifest('after', names.map((file) => ({ kind: 'page', caption: 'x', file })));
  const refused = collect(from, to, 'after');
  assert.equal(refused.length, names.length, refused.join('\n'));
  assert.deepEqual(fs.readdirSync(to), ['after-manifest.json']);
});

test('collect refuses an oversized file, a wrong type and a file that only has the right extension', (t) => {
  const { from, to, put, manifest } = folders(t);
  put('after-big.png', Buffer.concat([PNG.subarray(0, 16), Buffer.alloc(10 * 1024 * 1024), PNG.subarray(-12)]));
  put('after-run.sh', 'echo hi');
  put('after-page.html', '<script>');
  put('after-fake.png', 'not a picture');
  put('after-note.csv', 'just a note');
  const names = ['after-big.png', 'after-run.sh', 'after-page.html', 'after-fake.png', 'after-note.csv'];
  manifest('after', names.map((file) => ({ kind: 'download', file })));
  assert.equal(collect(from, to, 'after').length, names.length);
  assert.deepEqual(fs.readdirSync(to), ['after-manifest.json']);
});

test('before, after and their comparison together stay within the 50 MB that publish takes', (t) => {
  const { root, from, to, put, manifest } = folders(t);
  const nine = Buffer.concat([PNG.subarray(0, 16), Buffer.alloc(9 * 1024 * 1024), PNG.subarray(-12)]);
  const names = Array.from({ length: 7 }, (_, i) => `after-${i}.png`);
  for (const name of names) put(name, nine);
  manifest('after', names.map((file) => ({ kind: 'page', caption: file, file })));
  assert.equal(collect(from, to, 'after').length, 5);
  for (const name of names) put(name.replace('after', 'before'), nine);
  manifest('before', names.map((file) => ({ kind: 'page', caption: file, file: file.replace('after', 'before') })));
  const before = path.join(root, 'before');
  collect(from, before, 'before');
  for (const name of fs.readdirSync(before)) fs.copyFileSync(path.join(before, name), path.join(to, name));
  for (const kind of ['crop-before', 'crop-after', 'diff']) for (const i of [0, 1]) put(`${kind}-${i}.png`, nine);
  put('compare.json', JSON.stringify([0, 1].map((i) => ({ image: `${i}.png`, changed: 1 }))));
  collect(from, to, 'compare');
  const total = fs.readdirSync(to).reduce((sum, name) => sum + fs.statSync(path.join(to, name)).size, 0);
  assert.ok(total > 40 * 1024 * 1024 && total <= 50 * 1024 * 1024, String(total));
});

test('example files get one line that says nobody reviewed the code that made them', () => {
  const body = '## Example files\n\n- [a.pdf](x)\n';
  const noted = noteExamples(body);
  assert.match(noted, /^## Example files\n\nThese files .* reviewed yet\. .*\n\n- \[a\.pdf\]/);
  assert.equal(noteExamples(noted), noted);
  assert.equal(noteExamples('## Screenshots\n'), '## Screenshots\n');
});

test('a name with shell and path characters is made plain or refused', (t) => {
  const { from, to, put, manifest } = folders(t);
  const odd = 'after-$(touch pwned);`id`&|"\'.png';
  put(odd, PNG);
  manifest('after', [{ kind: 'page', caption: 'x', file: odd }, { kind: 'page', caption: 'x', file: '../../etc/passwd' },
    { kind: 'page', caption: 'x', file: 'before-other.png' }, { kind: '__proto__', file: odd }]);
  assert.equal(collect(from, to, 'after').length, 3);
  const [only] = read(to, 'after-manifest.json');
  assert.match(only.file, /^after-[A-Za-z0-9_-]+\.png$/);
});

test('two files that clean to the same name are not merged', (t) => {
  const { from, to, put, manifest } = folders(t);
  put('after-a b.png', PNG);
  put('after-a+b.png', Buffer.concat([PNG.subarray(0, 16), Buffer.from('other'), PNG.subarray(-12)]));
  manifest('after', [{ kind: 'page', caption: 'x', file: 'after-a b.png' }, { kind: 'page', caption: 'y', file: 'after-a+b.png' }]);
  assert.match(collect(from, to, 'after')[0], /same name/);
  assert.deepEqual(fs.readFileSync(path.join(to, 'after-a-b.png')), PNG);
});

test('a missing or broken manifest is refused and leaves an empty one', (t) => {
  const { root, from, to, put } = folders(t);
  assert.equal(collect(from, to, 'after').length, 1);
  put('before-manifest.json', '{"not":"a list"}');
  assert.equal(collect(from, path.join(root, 'to2'), 'before').length, 1);
  assert.deepEqual(read(to, 'after-manifest.json'), []);
});

test('compare results are kept only for images that were captured', (t) => {
  const { from, to, put, manifest } = folders(t);
  put('after-page-a.png', PNG);
  manifest('after', [{ kind: 'page', caption: 'a', file: 'after-page-a.png' }]);
  collect(from, to, 'after');
  for (const name of ['crop-before-page-a.png', 'crop-after-page-a.png', 'diff-page-a.png']) put(name, PNG);
  put('compare.json', JSON.stringify([{ image: 'page-a.png', changed: 9 }, { image: '../x.png', changed: 1 }, { image: 'page-b.png', changed: 1 }]));
  assert.equal(collect(from, to, 'compare').length, 2);
  assert.deepEqual(read(to, 'compare.json'), [{
    image: 'page-a.png', changed: 1, before: 'crop-before-page-a.png', after: 'crop-after-page-a.png', diff: 'diff-page-a.png',
  }]);
});

test('a comparison keeps the number of a later PDF page and nothing else in its place', (t) => {
  for (const [page, kept] of [[3, { page: 3 }], [1, {}], ['3', {}], [2.5, {}], [1000, {}], [undefined, {}]]) {
    const { from, to, put } = folders(t);
    fs.mkdirSync(to);
    fs.writeFileSync(path.join(to, 'after-a-p1.png'), PNG);
    for (const prefix of ['crop-before-', 'crop-after-', 'diff-']) put(`${prefix}a-p1.png`, PNG);
    put('compare.json', JSON.stringify([{ image: 'a-p1.png', changed: 9, page }]));
    assert.deepEqual(collect(from, to, 'compare'), []);
    assert.deepEqual(read(to, 'compare.json'), [{
      image: 'a-p1.png', changed: 1, ...kept, before: 'crop-before-a-p1.png', after: 'crop-after-a-p1.png', diff: 'diff-a-p1.png',
    }]);
  }
});

test('plainText leaves nothing that acts on a log, a code fence or an HTML comment', () => {
  const text = plainText('\x1b[31mred\x1b[0m\r\n##[error]x\n```\n<!-- evidence\nok\u0007‮');
  assert.equal(text, "red\n## [error]x\n'''\n<! -- evidence\nok");
  assert.ok(plainText('y\n'.repeat(5000)).split('\n').length <= 40);
  assert.ok(plainText('z'.repeat(200000)).length <= 3000);
});

test('an error goes under its own heading and cannot add headings or a block', () => {
  const block = '<!--evidence\npage: /a\n-->';
  const error = 'boom\n## Laurel review\n```\n<!-- evidence\npage: /evil\n-->';
  const body = captureSection('Closes #5', { block, error });
  assert.deepEqual(body.match(/^## .*/gm), ['## Screenshots', '## Evidence capture']);
  assert.equal(evidenceBlock(body), block);
  assert.equal(body.match(/```/g).length, 2);
  assert.match(body, /Captured by Laurel's own job/);
});

test('a later run replaces the old error, and a clean one removes it', () => {
  const block = '<!--evidence\npage: /a\n-->';
  const failed = captureSection('Closes #5\n\n## Notes\nkeep', { block, error: 'first' });
  const again = captureSection(failed, { block, error: 'second' });
  assert.ok(!again.includes('first') && again.includes('second') && again.includes('keep'));
  assert.equal(again.match(/## Evidence capture/g).length, 1);
  assert.ok(!captureSection(again, { block }).includes('## Evidence capture'));
});

test('the section says when an unreviewed fix pass ran', () => {
  assert.match(captureSection('x', { fixed: true }), /No Laurel review covers that pass/);
});

test('the fix prompt carries the request and the cleaned error', () => {
  const prompt = captureFixPrompt({ number: 7, title: 'T', block: '<!--evidence\npage: /a\n-->', error: 'bad ```' });
  assert.match(prompt, /#7: T/);
  assert.match(prompt, /^page: \/a$/m);
  assert.ok(!prompt.includes('```'));
});

test('the command line exits 1 on a refusal and cleans a log from standard input', (t) => {
  const { from, to } = folders(t);
  const script = path.join(__dirname, 'evidence.js');
  assert.throws(() => execFileSync(process.execPath, [script, 'collect', from, to, 'after'], { stdio: 'pipe' }), { status: 1 });
  assert.equal(execFileSync(process.execPath, [script, 'plain'], { input: 'a\n##[group]b' }).toString(), 'a\n## [group]b\n');
});
