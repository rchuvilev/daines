/**
 * What `npx daines` actually ships.
 *
 * The tarball is the artefact users get — a file present in git but missing
 * from `files` simply does not exist for them. These assertions run against
 * package.json rather than the working tree for exactly that reason.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

test('the package exposes the daines binary', () => {
  assert.equal(pkg.bin.daines, 'bin/daines.js');
  const bin = path.join(ROOT, pkg.bin.daines);
  assert.ok(fs.existsSync(bin), 'the bin target must exist');
  assert.match(fs.readFileSync(bin, 'utf8'), /^#!\/usr\/bin\/env node/, 'needs a shebang to run via npx');
});

test('the binary is executable', () => {
  const mode = fs.statSync(path.join(ROOT, pkg.bin.daines)).mode;
  assert.ok(mode & 0o111, 'bin/daines.js must have the execute bit');
});

test('the skill ships with the package', () => {
  // Without it, `npx daines` gives an agent the tool and no instructions,
  // which is the one combination the CLI+skill design must not produce.
  assert.ok(pkg.files.includes('skill'), 'files must include the skill directory');
  assert.ok(fs.existsSync(path.join(ROOT, 'skill', 'SKILL.md')));
  assert.ok(fs.existsSync(path.join(ROOT, 'skill', 'install.sh')));
});

test('every path listed in files exists', () => {
  const missing = pkg.files.filter((f) => !fs.existsSync(path.join(ROOT, f)));
  assert.deepEqual(missing, [], `files lists paths that do not exist: ${missing.join(', ')}`);
});

test('every source module the binary needs is shipped', () => {
  assert.ok(pkg.files.includes('src'), 'src must ship or the binary cannot resolve its imports');
  const binSrc = fs.readFileSync(path.join(ROOT, pkg.bin.daines), 'utf8');
  for (const m of [...binSrc.matchAll(/from '\.\.\/src\/(\w+)\.js'/g)].map((x) => x[1])) {
    assert.ok(fs.existsSync(path.join(ROOT, 'src', `${m}.js`)), `bin imports missing src/${m}.js`);
  }
});

test('the package declares no runtime dependencies', () => {
  assert.equal(Object.keys(pkg.dependencies ?? {}).length, 0,
    'zero runtime dependencies is the defining property; npx must stay instant');
});

test('tests and examples are NOT shipped', () => {
  for (const unwanted of ['test', 'examples', 'tsconfig.json']) {
    assert.ok(!pkg.files.includes(unwanted), `${unwanted} must not ship to users`);
  }
});

test('the package is publishable and self-describing', () => {
  assert.ok(!pkg.private, 'private would block publishing');
  assert.ok(pkg.description && pkg.description.length > 20);
  assert.ok(pkg.license);
  assert.ok(pkg.repository?.url?.includes('daines'));
  assert.ok(Array.isArray(pkg.keywords) && pkg.keywords.length > 0);
});

test('engines states the Node floor the code relies on', () => {
  assert.match(pkg.engines.node, /20|22/, 'the code uses Node >= 20.6 features');
});

test('the CLI can install the skill it ships with', () => {
  // Shipping SKILL.md is useless if there is no way to place it. An agent
  // that runs `npx daines` must be able to install its own instructions
  // without cloning the repo.
  const bin = fs.readFileSync(path.join(ROOT, pkg.bin.daines), 'utf8');
  assert.match(bin, /skill/, 'the binary must expose a skill install path');
});

test('secrets cannot be committed and templates can', () => {
  const ignore = fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8');
  // The publish script writes a temporary .npmrc holding the token; if that
  // pattern is missing, one bad `git add -A` publishes the credential.
  assert.match(ignore, /^\.env$/m, '.env must be ignored');
  assert.match(ignore, /\.npmrc/, 'the temporary npmrc must be ignored');
  assert.ok(fs.existsSync(path.join(ROOT, '.sample.env')), 'the template must exist');
  assert.ok(!fs.existsSync(path.join(ROOT, '.env')), 'a real .env must not be in the repo');
});

test('the sample env documents every variable the code reads', () => {
  const sample = fs.readFileSync(path.join(ROOT, '.sample.env'), 'utf8');
  const used = new Set();
  for (const dir of ['src', 'bin']) {
    for (const f of fs.readdirSync(path.join(ROOT, dir))) {
      if (!f.endsWith('.js')) continue;
      const body = fs.readFileSync(path.join(ROOT, dir, f), 'utf8');
      for (const m of body.matchAll(/DAINES_[A-Z_]+/g)) used.add(m[0]);
    }
  }
  assert.ok(used.size > 0, 'positive control: the scan must find variables at all');
  const undocumented = [...used].filter((v) => !sample.includes(v));
  assert.deepEqual(undocumented, [], `variables read but not documented: ${undocumented.join(', ')}`);
});

test('publishing is scripted, not improvised', () => {
  assert.ok(pkg.scripts.release, 'a release script must exist');
  assert.ok(pkg.scripts['publish:npm'], 'publishing must be a script, not a remembered command');
  assert.ok(fs.existsSync(path.join(ROOT, 'tools', 'publish.sh')));
  const script = fs.readFileSync(path.join(ROOT, 'tools', 'publish.sh'), 'utf8');
  assert.match(script, /--access public/, 'an unscoped package needs explicit public access');
  assert.match(script, /trap cleanup/, 'the token file must be removed even on failure');
});
