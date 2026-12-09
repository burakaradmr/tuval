'use strict';
// Windows izin testi (yalniz windows-latest CI'da kosar): denetim borusu (named pipe) ve veri klasoru dosyalarinin
// ACL'leri genis gruplara (Everyone, Anonymous, Authenticated Users, Users, Network) YAZMA/okuma vermemeli.
// ACL PowerShell Get-Acl ile okunur; ham ACE listesi tanilama olarak yazdirilir (kanit).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const servis = require('../servis');

const GENIS = { 'S-1-1-0': 'Everyone', 'S-1-5-7': 'Anonymous', 'S-1-5-11': 'Authenticated Users', 'S-1-5-32-545': 'Users', 'S-1-5-2': 'Network' };
const WRITE = 0x2 | 0x4 | 0x40000000 | 0x10000000 | 0x40000 | 0x80000; // WriteData, AppendData, GenericWrite, GenericAll, WriteDac, WriteOwner
const READ = 0x1 | 0x80000000; // ReadData, GenericRead

// CI kabugu pwsh 7 ise PSModulePath'i Windows PowerShell 5.1'e sizar ve Security modulu yuklenemez; varsayilana birak.
function psEnv() {
  const e = { ...process.env };
  for (const k of Object.keys(e)) if (k.toLowerCase() === 'psmodulepath') delete e[k];
  return e;
}

// Adli boru: Get-Acl boru yolunda hata 87 verir; ACL baglanan istemci akisinin GetAccessControl'u ile okunur.
function boruAcl(sockPath) {
  const ad = String(sockPath).replace(/^\\\\\.\\pipe\\/, '').replace(/'/g, "''");
  const ps = `$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Core; $c = New-Object System.IO.Pipes.NamedPipeClientStream('.', '${ad}', [System.IO.Pipes.PipeDirection]::InOut); $c.Connect(5000); try { $c.GetAccessControl().GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]) | ForEach-Object { [pscustomobject]@{ sid = $_.IdentityReference.Value; rights = [int64]$_.PipeAccessRights; type = [string]$_.AccessControlType } } | ConvertTo-Json -Compress } finally { $c.Dispose() }`;
  const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', timeout: 30000, env: psEnv() }).trim();
  const v = out ? JSON.parse(out) : [];
  return Array.isArray(v) ? v : [v];
}

function acl(p) {
  const ps = `$ErrorActionPreference='Stop'; Import-Module Microsoft.PowerShell.Security; (Get-Acl -LiteralPath '${p.replace(/'/g, "''")}').Access | ForEach-Object { [pscustomobject]@{ sid = $_.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value; rights = [int64]$_.FileSystemRights; type = [string]$_.AccessControlType } } | ConvertTo-Json -Compress`;
  const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', timeout: 30000, env: psEnv() }).trim();
  const v = out ? JSON.parse(out) : [];
  return Array.isArray(v) ? v : [v];
}

test('Windows: denetim borusu ve veri klasoru ACL genis gruplara yazma/okuma vermez', { skip: process.platform !== 'win32', timeout: 90000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.homedir(), '.tuval-test-izin-'));
  const app = { server: { address: () => ({ port: 1 }) }, getSetupUrl: () => 'http://127.0.0.1:1/bootstrap?key=TEST', tailscaleInfo: () => ({ enabled: false }) };
  const ctl = await servis.createControlServer(app, { dataDir: dir });
  t.after(async () => { await ctl.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  fs.writeFileSync(path.join(dir, 'token'), 'TEST-token');
  const pipeAcl = boruAcl(ctl.sockPath);
  t.diagnostic('boru ACE: ' + JSON.stringify(pipeAcl));
  for (const a of pipeAcl) {
    if (a.type === 'Allow' && GENIS[a.sid]) assert.equal(Number(a.rights) & WRITE, 0, `boru: ${GENIS[a.sid]} yazabiliyor (${a.rights})`);
  }
  for (const f of ['token', 'ctl.key']) {
    const fa = acl(path.join(dir, f));
    t.diagnostic(f + ' ACE: ' + JSON.stringify(fa));
    for (const a of fa) {
      if (a.type === 'Allow' && GENIS[a.sid]) assert.equal(Number(a.rights) & (WRITE | READ), 0, `${f}: ${GENIS[a.sid]} erisebiliyor (${a.rights})`);
    }
  }
  // Kanitsiz bootstrap boruda da reddedilir.
  const net = require('node:net');
  const r = await new Promise((ok, no) => { const c = net.createConnection(ctl.sockPath); let b = ''; c.on('connect', () => c.write('{"cmd":"bootstrap"}\n')); c.on('data', (d) => { b += d; if (b.includes('\n')) { c.destroy(); ok(JSON.parse(b)); } }); c.on('error', no); });
  assert.equal(r.error, 'kanit_gerekli');
});
