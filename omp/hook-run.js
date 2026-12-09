'use strict';
// Tuval kancasini stdin ile calistirir: omp tarafindan JSON dosyasi olarak verilen olayi
// src/hook.js'e borular, stdout'u aynen gecirir. Karar yorumu omp/tuval.js'te.
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const [payloadFile, cwdArg, waitArg] = process.argv.slice(2);
if (!payloadFile) {
  process.stderr.write('hook-run: payload dosyasi gerekli\n');
  process.exit(2);
}
const cwd = cwdArg || process.cwd();
const waitMs = Number(waitArg) > 0 ? String(Math.floor(Number(waitArg))) : '240000';
const hook = path.join(__dirname, '..', 'src', 'hook.js');

let payload;
try { payload = fs.readFileSync(payloadFile); }
catch (e) { process.stderr.write('hook-run: ' + e.message + '\n'); process.exit(2); }

const child = spawn(process.execPath, [hook, '--eklenti'], {
  cwd,
  env: Object.assign({}, process.env, { CLAUDE_PROJECT_DIR: cwd, TUVAL_GATE_WAIT_MS: waitMs }),
  stdio: ['pipe', 'pipe', 'pipe'],
  windowsHide: true,
});

let stdout = '';
let stderr = '';
child.stdout.on('data', (d) => { stdout += d; });
child.stderr.on('data', (d) => { stderr += d; });

// hook.js kendi zaman asimini yonetir; yine de surec asili kalmasin (tuval.mjs 280sn'den uzun).
const timer = setTimeout(() => child.kill(), 290000);
child.on('error', (e) => {
  clearTimeout(timer);
  process.stderr.write('hook-run: ' + e.message + '\n');
  process.exitCode = 2;
});
child.on('close', (code, signal) => {
  clearTimeout(timer);
  if (stdout) process.stdout.write(stdout);
  if (stderr) process.stderr.write(stderr);
  // Fail-closed: hook.js sinyal ile oldurulduyse veya 0 disi ciktiysa hata kodunu koru.
  if (signal) {
    process.stderr.write('hook-run: sinyal ile sonlandi (' + signal + ')\n');
    process.exitCode = 2;
  } else {
    process.exitCode = (code === 0) ? 0 : (code || 1);
  }
});
child.stdin.on('error', () => { /* kanca erken kapattiysa yok say */ });
child.stdin.end(payload);
