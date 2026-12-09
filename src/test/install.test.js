'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { install } = require('../install');

test('kurulum izinleri ve yabanci hooklari korur, yeniden kurulum cogaltmaz', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-install-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, '.claude'));
  const file = path.join(dir, '.claude/settings.json');
  const original = JSON.stringify({ permissions: { deny: ['Bash(rm *)'] }, hooks: {
    PreToolUse: [{ matcher: 'Write', hooks: [{ type: 'command', command: 'echo existing' }] }],
  } });
  fs.writeFileSync(file, original);
  const result = install(dir);
  assert.equal(fs.readFileSync(result.backup, 'utf8'), original);
  const first = JSON.parse(fs.readFileSync(file));
  install(dir);
  const second = JSON.parse(fs.readFileSync(file));
  assert.deepEqual(second, first);
  assert.deepEqual(second.permissions.deny, ['Bash(rm *)']);
  assert.equal(second.hooks.PreToolUse[0].hooks[0].command, 'echo existing');
  const added = second.hooks.PreToolUse.at(-1).hooks[0];
  assert.equal(added.onFailure, 'block');
  assert.ok(added.command.includes('hook.js'));
  assert.equal(added.args, undefined);
});

test('bozuk ayar dosyasi degistirilmez', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tuval-install-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, '.claude'));
  const file = path.join(dir, '.claude/settings.json');
  fs.writeFileSync(file, '{bad');
  assert.throws(() => install(dir));
  assert.equal(fs.readFileSync(file, 'utf8'), '{bad');
});
