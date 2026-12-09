'use strict';
// Tuval plan gonderim araci.
// JSON'u stdin'den (varsayilan) veya --json / --json-base64 ile alir;
// POST /api/plan yapar ve servis cevabini yazar. Onay VERMEZ.
const { redact } = require('./common');
const { submitPlan, waitForApproval } = require('./plan-core');

const SID_RE = /^[\w.\-:]{1,100}$/;


function usage() {
  return [
    'Kullanim: node src/plan.js --session <oturum> [--cwd <dizin>] [secenek]',
    '  --json <JSON>        Plan JSON\'unu arguman olarak ver (tek tirnak icinde)',
    '  --json-base64 <b64>  Plan JSON\'unun base64 hali',
    '  --from-draft         Plan JSON\'unu bu oturumun tasarim taslak klasorundeki plan.json dosyasindan oku',
    '  --url <URL>          Servis adresi (varsayilan TUVAL_URL veya http://127.0.0.1:7788)',
    '  --summary <metin>    JSON\'da summary yoksa kullanilir',
    '  --help               Bu yardim',
    'JSON bicimi: {"summary":"...","items":[{"id":"...","kind":"feature","title":"...","text":"..."}]}',
    'stdin: --json/--json-base64 verilmezse JSON stdin\'den okunur.',
  ].join('\n');
}

function parseArgs(argv) {
  const a = { help: false };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--help' || k === '-h') { a.help = true; continue; }
    if (k === '--session') { a.session = argv[++i]; continue; }
    if (k === '--cwd') { a.cwd = argv[++i]; continue; }
    if (k === '--json') { a.json = argv[++i]; continue; }
    if (k === '--json-base64') { a.jsonBase64 = argv[++i]; continue; }
    if (k === '--from-draft') { a.fromDraft = true; continue; }
    if (k === '--summary') { a.summary = argv[++i]; continue; }
    if (k === '--url') { a.url = argv[++i]; continue; }
    if (k === '--wait') { a.wait = true; continue; }
    throw new Error('Bilinmeyen secenek: ' + k);
  }
  return a;
}

function readStdin(timeoutMs) {
  return new Promise((resolve, reject) => {
    let buf = '';
    let done = false;
    let timer = null;
    const finish = (err, v) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (err) reject(err); else resolve(v);
    };
    timer = setTimeout(() => {
      try { process.stdin.destroy(); } catch { /* yok */ }
      finish(new Error('stdin zaman asimi: plan JSON gelmedi'));
    }, timeoutMs || 10000);
    if (timer.unref) timer.unref();
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => { buf += c; });
    process.stdin.on('end', () => finish(null, buf));
    process.stdin.on('error', (e) => finish(e));
  });
}

// Bash aracinin varsayilan zaman asimi 120 sn; altinda kal.
const WAIT_MS = Math.max(1000, Math.min(Number(process.env.TUVAL_PLAN_WAIT_MS) || 100000, 100000));

function printResult(result) {
  if (result.status === 'error') console.error(result.text);
  else console.log(result.text);
  return result.exitCode;
}

async function waitAndPrint(session, url) {
  return printResult(await waitForApproval({ session, url, waitMs: WAIT_MS }));
}

async function run() {
  let args;
  try { args = parseArgs(process.argv.slice(2)); } catch (e) {
    console.error(redact(e.message));
    console.error(usage());
    return 1;
  }
  if (args.help) { console.log(usage()); return 0; }

  const session = args.session || process.env.CLAUDE_SESSION_ID || process.env.TUVAL_SESSION_ID;
  if (!SID_RE.test(session || '')) {
    console.error('Oturum kimligi yok/gecersiz. --session <id> ver veya CLAUDE_SESSION_ID ayarla.');
    console.error('Ipucu: oturum kimligi UserPromptSubmit baglaminda yazilidir.');
    return 1;
  }
  const cwd = args.cwd || process.cwd();

  // Yalniz bekleme: plan zaten gonderilmis, onay bekleniyor.
  if (args.wait && args.json === undefined && args.jsonBase64 === undefined && !args.fromDraft) {
    return waitAndPrint(session, args.url);
  }

  let raw;
  if (args.fromDraft && (args.json !== undefined || args.jsonBase64 !== undefined)) {
    console.error('--from-draft ile --json/--json-base64 birlikte kullanilamaz.'); return 1;
  }
  if (args.fromDraft) {
    try { raw = require('./prototip').readDraftFile(require('./common').dataDir(), session, 'plan.json', 512 * 1024); }
    catch (e) { console.error('Taslak plan.json okunamadi: ' + redact(e.message) + '\nKod yazma; once Write ile plan.json dosyasini yaz.'); return 1; }
  } else if (args.json !== undefined) raw = args.json;
  else if (args.jsonBase64 !== undefined) {
    try { raw = Buffer.from(args.jsonBase64, 'base64').toString('utf8'); } catch { raw = ''; }
  } else {
    if (process.stdin.isTTY) {
      console.error('Plan JSON yok. stdin\'den JSON ver veya --json/--json-base64 kullan.');
      return 1;
    }
    try { raw = await readStdin(10000); } catch (e) {
      console.error(redact(e.message));
      return 1;
    }
  }
  if (!raw || !raw.trim()) {
    console.error('Plan JSON bos. stdin veya --json/--json-base64 ile ver.');
    return 1;
  }

  let plan;
  try { plan = JSON.parse(raw); } catch (e) {
    console.error('Plan JSON ayristirilamadi: ' + redact(e.message));
    return 1;
  }
  const submitted = await submitPlan({ session, cwd, plan, url: args.url });
  if (printResult(submitted)) return 1;
  // Plan gonderildi: kullanici Tuval'de inceleyip onaylayana dek BEKLE ve onayli kararlari al.
  console.log('Kullanici onayi bekleniyor (Tuval arayuzu)...');
  return waitAndPrint(session, args.url);
}

run().then((code) => { process.exitCode = code; }).catch((e) => {
  console.error('Beklenmeyen hata: ' + redact(e && e.message));
  process.exitCode = 1;
});
