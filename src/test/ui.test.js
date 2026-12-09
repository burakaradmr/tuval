'use strict';
// Synthetic UI fixtures only. No connection to a user's Tuval session.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const html = fs.readFileSync(path.join(__dirname, fs.existsSync(path.join(__dirname,'ui.html')) ? 'ui.html' : '../ui.html'), 'utf8');
const script = html.match(/<script>([\s\S]*?)<\/script>/)[1].split('const tokenMissing =')[0];
function harness() {
  const nodes = new Map();
  const node = id => {
    if (!nodes.has(id)) nodes.set(id, {value:'original',dataset:{},setAttribute(){},replaceChildren(){},focus(){},scrollIntoView(){}});
    return nodes.get(id);
  };
  const context = vm.createContext({document:{getElementById:node,querySelectorAll:()=>[]},setTimeout,clearTimeout,AbortController,console});
  vm.runInContext(script, context);
  const run = code => vm.runInContext(code, context);
  run(`state={sessions:[{id:'TEST-ONLY',revision:1,decisions:[{id:'test-d',targetId:'word',version:1,text:'original',title:'TEST ONLY',draw:{shape:'heading',sample:'apple'}}]}]};selectedSession='TEST-ONLY';selectedTarget='word';
    renderInspector=()=>{};renderAll=()=>{};renderCenter=()=>{};renderConnectivity=()=>{};
    refresh=async()=>true;`);
  return {run,node,context};
}
test('no automatic approval: stale plan refresh stops explicit click', async()=>{
  const {run}=harness();
  run(`requests=[];request=async(p,o)=>{requests.push(p);return {res:{ok:true},data:{}}};refresh=async()=>{state.sessions[0]={...currentSession(),revision:2};return true};`);
  await run('approvePlan()');
  assert.equal(run('requests.length'),0);
  assert.match(run('uiNote'),/plan değişti/);
});
test('approval cannot follow selection into another session', async()=>{
  const {run}=harness();
  run(`requests=[];request=async(p,o)=>{requests.push(p);return {res:{ok:true},data:{}}};refresh=async()=>{state.sessions.push({...currentSession(),id:'OTHER-TEST'});selectedSession='OTHER-TEST';return true};`);
  await run('approvePlan()');
  assert.equal(run('requests.length'),0);
});
test('dirty approval saves only; second deliberate click approves TEST ONLY data', async()=>{
  const {run}=harness();
  run(`requests=[];edits.set('test-d',{text:'edited',baseVersion:1,dirty:true});request=async(p,o)=>{requests.push({p,body:o.body});if(o.method==='PUT'){currentDecision().text=o.body.text;currentDecision().version=2;currentSession().revision=2;}return {res:{ok:true},data:{version:2}}};`);
  await run('approvePlan()');
  assert.equal(run('requests.length'),1);
  assert.match(run('uiNote'),/onay verilmedi/);
  // Kayittan hemen sonraki tiklama (cift tiklama) inceleme kilidine takilir (Codex S9-8).
  await run('approvePlan()');
  assert.equal(run('requests.length'),1,'inceleme suresi dolmadan onay yok');
  run('approveLockUntil=0'); // inceleme suresi gecti: bilincli ikinci tiklama
  await run('approvePlan()');
  assert.equal(run('requests[1].p'),'/api/sessions/TEST-ONLY/approve');
  assert.equal(run('requests[1].body.expectedRevision'),2);
});
test('conflict disables save and approval and blocks direct handlers', async()=>{
  const {run,node}=harness();
  run(`edits.set('test-d',{text:'local',baseVersion:1,dirty:true});conflicts.set('test-d',{version:2});requests=[];request=async()=>{requests.push(1)};updateButtons()`);
  assert.equal(node('save').disabled,true);
  assert.equal(node('approve').disabled,true);
  await run('saveCurrentDecision()'); await run('approvePlan()');
  assert.equal(run('requests.length'),0);
});
test('in-flight mutation locks input and selection',()=>{
  const {run,node}=harness();
  run(`busy=true;updateButtons();selectSession('other');selectTarget('other')`);
  assert.equal(node('decision-text').disabled,true);
  assert.equal(run('selectedSession'),'TEST-ONLY');
  assert.equal(run('selectedTarget'),'word');
});
test('state-only save retains behavior draft without approval', async()=>{
  const {run}=harness();
  run(`edits.set('test-d',{text:'unsaved behavior',baseVersion:1,dirty:true});requests=[];request=async(p,o)=>{requests.push(o.body);return {res:{ok:true},data:{version:2}}};`);
  await run(`saveInitialState('test-d','hidden')`);
  assert.equal(run('requests.length'),1);
  assert.equal(run('requests[0].text'),'original');
  assert.equal(run('requests[0].state'),'hidden');
  assert.equal(run("edits.get('test-d').text"),'unsaved behavior');
  assert.equal(run("edits.get('test-d').baseVersion"),2);
});
test('409 preserves local draft and does not approve or retry', async()=>{
  const {run}=harness();
  run(`edits.set('test-d',{text:'local',baseVersion:1,dirty:true});requests=[];request=async(p,o)=>{requests.push(p);return {res:{ok:false,status:409},data:{error:'stale',currentVersion:2}}};`);
  await run('approvePlan()');
  assert.equal(run('requests.length'),1);
  assert.equal(run("edits.get('test-d').text"),'local');
  assert.equal(run("conflicts.get('test-d').version"),2);
});
test('network failure retains edits and releases busy lock', async()=>{
  const {run,node}=harness();
  run(`edits.set('test-d',{text:'local',baseVersion:1,dirty:true});request=async()=>{throw new Error('TEST offline')};`);
  await run('saveCurrentDecision()');
  assert.equal(run('offline'),true);
  assert.equal(run('busy'),false);
  assert.equal(run("edits.get('test-d').text"),'local');
  assert.equal(node('approve').disabled,true);
});
test('approval POST 409 refreshes without retrying', async()=>{
  const {run}=harness();
  run(`requests=[];request=async(p)=>{requests.push(p);return {res:{ok:false,status:409},data:{error:'stale'}}};`);
  await run('approvePlan()');
  assert.equal(run('requests.length'),1);
  assert.match(run('uiNote'),/revizyon değişti/);
});
test('same revision with changed decisions still needs review', async()=>{
  const {run}=harness();
  run(`requests=[];request=async(p)=>{requests.push(p)};refresh=async()=>{currentDecision().text='Changed';return true};`);
  await run('approvePlan()');
  assert.equal(run('requests.length'),0);
});

test('reject opens locally; cancel and a direct uncomposed submit never reject', async()=>{
  const {run,node}=harness();
  run(`requests=[];request=async()=>{requests.push(1)};openReject()`);
  assert.equal(node('reject-panel').hidden,false);
  assert.equal(node('approve').disabled,true);
  assert.equal(run('requests.length'),0);
  run('closeReject()');
  await run('rejectPlan()');
  assert.equal(run('requests.length'),0);
  assert.equal(node('reject-panel').hidden,true);
});

test('reject submits reason and revision once; success acknowledges only its session', async()=>{
  const {run,node}=harness();
  run(`requests=[];openReject();rejectDraft.text='Arama ekle';request=async(p,o)=>{requests.push({p,body:o.body});currentSession().phase='rejected';return {res:{ok:true},data:{}}}`);
  await run('rejectPlan()');
  assert.equal(run('requests[0].body.reason'),'Arama ekle');
  assert.equal(run('requests[0].body.expectedRevision'),1);
  assert.equal(run('requests[0].body.actor'),'ui');
  run('renderReject(currentSession())');
  assert.equal(node('rejection-receipt').textContent,"Notun Claude'a iletildi: Arama ekle");
  await run('rejectPlan()');
  assert.equal(run('requests.length'),1);
});

test('empty note remains valid; handler bounds programmatic notes to 500', async()=>{
  for (const note of ['', 'x'.repeat(510)]) {
    const {run}=harness();
    run(`openReject();rejectDraft.text=${JSON.stringify(note)};request=async(p,o)=>{sent=o.body;return {res:{ok:true},data:{}}}`);
    await run('rejectPlan()');
    assert.equal(run('sent.reason').length,Math.min(note.length,500));
  }
});

test('reject 409 retains note, does not retry, requires deliberate reopening', async()=>{
  const {run,node}=harness();
  run(`openReject();rejectDraft.text='Keep this';requests=[];request=async()=>{requests.push(1);return {res:{status:409,ok:false},data:{}}};refresh=async()=>{currentSession().revision=2;return true}`);
  await run('rejectPlan()');
  assert.equal(run('rejectDraft.text'),'Keep this');
  assert.equal(node('reject-send').disabled,true);
  assert.equal(node('reject').disabled,false);
  await run('rejectPlan()');
  assert.equal(run('requests.length'),1);
  run('openReject()');
  assert.equal(run('rejectDraft.revision'),2);
  assert.equal(run('rejectDraft.text'),'Keep this');
});

test('polling revision change blocks rejection and a session switch discards its draft', async()=>{
  const {run}=harness();
  run(`openReject();rejectDraft.text='First only';currentSession().revision=2;requests=[];request=async()=>{requests.push(1)}`);
  await run('rejectPlan()');
  assert.equal(run('requests.length'),0);
  run(`state.sessions.push({...currentSession(),id:'OTHER'});selectSession('OTHER')`);
  assert.equal(run('rejectDraft'),null);
});

test('failed rejection retains note and releases busy lock', async()=>{
  const {run}=harness();
  run(`openReject();rejectDraft.text='Keep offline';request=async()=>{throw Error('TEST network failure')}`);
  await run('rejectPlan()');
  assert.equal(run('rejectDraft.text'),'Keep offline');
  assert.equal(run('busy'),false);
  assert.equal(run('offline'),true);
});

test('no invented note after reload or already-rejected response', async()=>{
  const {run,node}=harness();
  run(`currentSession().phase='rejected';renderReject(currentSession())`);
  assert.match(node('rejection-receipt').textContent,/Sunucu son notu/);
  run(`currentSession().rejectReason='<img src=x onerror=alert(1)>';renderReject(currentSession())`);
  assert.equal(node('rejection-receipt').textContent,"Notun Claude'a iletildi: <img src=x onerror=alert(1)>");
});

test('legacy functions have no remaining definitions or call sites; dynamic HTML stays text only',()=>{
  assert.doesNotMatch(html,/\b(renderLegacyCenter|annotationFor|decisionStateLabel)\s*\(/);
  assert.doesNotMatch(html,/\.innerHTML\s*=/);
});

test('preview elements map is cached per timestamp and mode; nested hit picks smallest area or existing selector', async()=>{
  const {run}=harness();
  run(`
    state.sessions[0].decisions[0].draw.selector='.word';
    elemCalls=[];
    request=async(p)=>{
      elemCalls.push(p);
      return {res:{ok:true},data:{at:'2026-11-12T10:00:00Z',elements:[
        {sel:'.card',tag:'article',text:'Kart',x:80,y:160,w:640,h:320},
        {sel:'.word',tag:'h2',text:'apple',x:116,y:210,w:400,h:72},
        {sel:'button.study',tag:'button',text:'Çalış',x:140,y:380,w:110,h:40}
      ]}};
    };
    previewEntry('TEST-ONLY').meta={
      url:'http://localhost:5173/',
      live:{at:'2026-11-12T10:00:00Z',width:800,height:600,boxes:{word:{x:116,y:210,w:400,h:72,visible:true}}}
    };
  `);
  await run(`ensurePreviewElements(currentSession(),'live','2026-11-12T10:00:00Z')`);
  await run(`ensurePreviewElements(currentSession(),'live','2026-11-12T10:00:00Z')`);
  assert.equal(run('elemCalls.length'),1);
  assert.equal(run('elemCalls[0]'),'/api/sessions/TEST-ONLY/preview?elements=live');
  // Nested inside .card (640x320): button.study (110x40) has smaller area and wins at (160, 395).
  assert.equal(run(`pickPreviewHit(currentSession(),160,395).type`),'element');
  assert.equal(run(`pickPreviewHit(currentSession(),160,395).elItem.sel`),'button.study');
  // Clicking an element whose selector matches an existing decision selects that decision directly.
  run(`selectedTarget='other';openRequest({sel:'.word',tag:'h2',text:'apple',x:116,y:210,w:400,h:72})`);
  assert.equal(run('requestDraft'),null);
  assert.equal(run('selectedTarget'),'word');
});

test('user request composer submits POST /requests, selects new decision, and blocks approval while open', async()=>{
  const {run,node}=harness();
  run(`
    requests=[];
    openRequest({sel:'button.study',tag:'button',text:'Çalış',x:140,y:380,w:110,h:40});
    updateButtons(); // harness stubs renderAll, which calls updateButtons in the real UI
  `);
  assert.equal(node('approve').disabled,true);
  assert.equal(node('request-submit').disabled,true);
  run(`
    nodeText='Çalış yazısı Öğren olsun, yeşil';
    requestDraft.text=nodeText;
    updateButtons();
    request=async(p,o)=>{
      requests.push({p,method:o.method,body:o.body});
      state.sessions[0].revision=2;
      state.sessions[0].decisions.push({
        id:'dec-user-1',targetId:'user-2',origin:'user',kind:'component',
        title:'Senin istegin: Çalış',text:o.body.text,version:1,status:'edited',
        draw:{selector:'button.study',user:true}
      });
      return {res:{ok:true,status:200},data:{ok:true,id:'dec-user-1',targetId:'user-2',revision:2}};
    };
  `);
  assert.equal(node('request-submit').disabled,false);
  await run('submitUserRequest()');
  assert.equal(run('requests.length'),1);
  assert.equal(run('requests[0].p'),'/api/sessions/TEST-ONLY/requests');
  assert.equal(run('requests[0].method'),'POST');
  assert.equal(run('requests[0].body.expectedRevision'),1);
  assert.equal(run('requests[0].body.selector'),'button.study');
  assert.equal(run('requests[0].body.label'),'Çalış');
  assert.equal(run('requests[0].body.text'),'Çalış yazısı Öğren olsun, yeşil');
  assert.equal(run('requestDraft'),null);
  assert.equal(run('selectedTarget'),'user-2');
});

test('user request 409 preserves draft without retry and session switch resets requestDraft', async()=>{
  const {run,node}=harness();
  run(`
    openRequest({sel:'button.study',tag:'button',text:'Çalış',x:140,y:380,w:110,h:40});
    requestDraft.text='Yeşil düğme olsun';
    requests=[];
    request=async(p,o)=>{requests.push(p);return {res:{ok:false,status:409},data:{error:'stale',revision:2}}};
    refresh=async()=>{currentSession().revision=2;return true};
  `);
  await run('submitUserRequest()');
  assert.equal(run('requests.length'),1);
  assert.equal(run('requestDraft.text'),'Yeşil düğme olsun');
  assert.equal(node('request-submit').disabled,true);
  await run('submitUserRequest()');
  assert.equal(run('requests.length'),1);
  run(`openRequest({sel:'button.study',tag:'button',text:'Çalış',x:140,y:380,w:110,h:40})`);
  assert.equal(run('requestDraft.revision'),2);
  assert.equal(run('requestDraft.text'),'Yeşil düğme olsun');
  run(`state.sessions.push({...currentSession(),id:'OTHER-SESSION'});selectSession('OTHER-SESSION')`);
  assert.equal(run('requestDraft'),null);
});

test('removeUserRequest sends DELETE only for origin==="user" and handles 409 without retry', async()=>{
  const {run}=harness();
  run(`requests=[];request=async(p,o)=>{requests.push({p,method:o.method,body:o.body});return {res:{ok:true,status:200},data:{revision:2}}}`);
  // Non-user decision cannot be deleted.
  await run('removeUserRequest()');
  assert.equal(run('requests.length'),0);
  // User decision sends DELETE with expectedRevision.
  run(`
    state.sessions[0].decisions.push({id:'dec-u',targetId:'user-9',origin:'user',kind:'component',title:'Senin istegin: Çalış',text:'Öğren olsun',version:1,draw:{selector:'button.study',user:true}});
    selectedTarget='user-9';
  `);
  await run('removeUserRequest()');
  assert.equal(run('requests.length'),1);
  assert.equal(run('requests[0].p'),'/api/decisions/dec-u');
  assert.equal(run('requests[0].method'),'DELETE');
  assert.equal(run('requests[0].body.expectedRevision'),1);
  // 409 does not retry automatically.
  run(`request=async(p,o)=>{requests.push({p,method:o.method});return {res:{ok:false,status:409},data:{error:'stale'}}}`);
  await run('removeUserRequest()');
  assert.equal(run('requests.length'),2);
  assert.match(run('uiNote'),/revizyon değişti/);
});


test('farkListesi: kullanici metni, durumu, eklenen istek ve ajan karsi onerisi ayri turlerde listelenir', () => {
  const {run}=harness();
  const r=JSON.parse(run(`JSON.stringify(farkListesi([
    {id:'1',targetId:'a',title:'A',text:'a',proposedText:'a',draw:{}},
    {id:'2',targetId:'b',title:'B',text:'yeni',proposedText:'eski',draw:{}},
    {id:'3',targetId:'c',title:'C',text:'c',proposedText:'c',state:'hidden',draw:{state:'visible'}},
    {id:'4',targetId:'user-4',title:'U',text:'istek',origin:'user',draw:{user:true}},
    {id:'5',targetId:'e',title:'E',text:'benim',proposedText:'ilk',agentCounter:'ajan yeni',draw:{}}
  ]))`));
  assert.deepEqual(r.map(x=>[x.targetId,x.tur]),[['b','metin'],['c','durum'],['user-4','eklendi'],['e','metin']]);
  assert.equal(r[0].ajan,'eski'); assert.equal(r[0].simdi,'yeni');
  assert.equal(r[1].simdiDurum,'hidden');
  assert.equal(r[3].karsi,'ajan yeni');
});

test('elemFark: ekrandaki gercek farki (yazi, boyut, konum, yeni/kayip) olcer; ajan beyanina dayanmaz', () => {
  const {run}=harness();
  const f=(b,n)=>JSON.parse(run(`JSON.stringify(elemFark(${JSON.stringify(b)},${JSON.stringify(n)},'button.study'))`));
  const e=(o)=>Object.assign({sel:'button.study',tag:'button',text:'Çalış',x:10,y:10,w:100,h:40},o);
  assert.equal(f([e()],[e()]).durum,'ayni');
  assert.equal(f([e()],[e({x:11,w:101})]).durum,'ayni','2px ve altı gürültüdür');
  const t=f([e()],[e({text:'Öğren'})]); assert.equal(t.durum,'degisti'); assert.match(t.ayrinti,/“Çalış” → “Öğren”/);
  assert.match(f([e()],[e({w:160,h:50})]).ayrinti,/boyut 100×40 → 160×50/);
  assert.match(f([e()],[e({y:90})]).ayrinti,/konum/);
  assert.match(f([],[e()]).ayrinti,/yeni göründü/);
  assert.match(f([e()],[]).ayrinti,/kayboldu/);
  assert.equal(f([],[]).durum,'bilinmiyor');
});

test('yanEtkiFarklari: plan disinda kalan ve kaybolan ya da >24px kayan ogeleri yakalar, plan icini ve kucuk farki atlar', () => {
  const {run}=harness();
  const yf=(b,n,sels)=>JSON.parse(run(`JSON.stringify(yanEtkiFarklari(${JSON.stringify(b)},${JSON.stringify(n)},${JSON.stringify(sels)}))`));
  const before=[
    {sel:'#btnSave',tag:'button',text:'Kaydet',x:10,y:10,w:100,h:40},
    {sel:'#navHeader',tag:'nav',text:'Üst Menü',x:0,y:0,w:800,h:60},
    {sel:'#footerNote',tag:'p',text:'Alt Bilgi',x:0,y:500,w:400,h:30},
    {sel:'#tinyIcon',tag:'span',text:'',x:5,y:5,w:8,h:8}
  ];
  const live=[
    {sel:'#btnSave',tag:'button',text:'Kaydet',x:10,y:90,w:100,h:40},
    {sel:'#navHeader',tag:'nav',text:'Üst Menü',x:0,y:45,w:800,h:60}
  ];
  const r=yf(before,live,['#btnSave']);
  assert.equal(r.length,2);
  assert.equal(r[0].sel,'#navHeader');
  assert.match(r[0].ayrinti,/plan dışı öğe kaydı: konum \(0,0\) → \(0,45\)/);
  assert.equal(r[1].sel,'#footerNote');
  assert.match(r[1].ayrinti,/plan dışı öğe ekrandan kayboldu/);
});

test('startFromScreen ve formatPromptForAgent: sifir plan oturumu acar ve secilen istekleri ajana kopyalanabilir bicimde uretir', async () => {
  const {run}=harness();
  run(`
    requests=[];
    $('start-url').value='http://localhost:4173';
    refresh=async()=>{
      state={sessions:[{id:'ui-abc12345',revision:1,phase:'awaiting_approval',decisions:[{id:'dec-1',targetId:'user-1',origin:'user',title:'Senin istegin: Çalış',text:'Öğren olsun',version:1,draw:{selector:'#tabStudy',user:true}}]}],events:[]};
      return true;
    };
    request=async(p,o)=>{
      requests.push({p,method:o?.method||'GET',body:o?.body});
      if(p==='/api/sessions/start') return {res:{ok:true,status:200},data:{ok:true,id:'ui-abc12345'}};
      if(p.includes('/preview')) return {res:{ok:true,status:200},data:{url:'http://localhost:4173/',busy:false,error:null,before:null,live:null}};
      return {res:{ok:true,status:200},data:{}};
    };
  `);
  await run('startFromScreen()');
  assert.equal(run('requests[0].p'),'/api/sessions/start');
  assert.equal(run('requests[0].body.url'),'http://localhost:4173');
  assert.equal(run('selectedSession'),'ui-abc12345');
  assert.equal(run('view'),'live');
  const prompt=run('formatPromptForAgent(currentSession())');
  assert.match(prompt,/Uygulama: http:\/\/localhost:4173\//);
  assert.match(prompt,/\[user-1\] \(#tabStudy\) Öğren olsun/);
});

test('screen dependencies include nested controls and shared API data without unrelated screens', () => {
  const {run} = harness();
  const ids = run(`(() => {
    const screen = {kind:'screen',targetId:'home'};
    const decisions = [screen, {targetId:'panel',draw:{parent:'home'}},
      {targetId:'save',draw:{parent:'panel',links:[{to:'api'}]}},
      {targetId:'elsewhere',kind:'screen',draw:{links:[{to:'api'}]}},
      {targetId:'api',kind:'api',draw:{links:[{to:'data'}]}},
      {targetId:'data',kind:'data',draw:{links:[{to:'api'}]}}];
    return screenLinks({decisions},screen).map(l => l.source.targetId + '/' + l.to).join(',');
  })()`);
  assert.equal(ids, 'save/api,api/data,data/api');
});

test('approval preview always exposes every planned file path without developer mode', () => {
  assert.doesNotMatch(html, /:root:not\(\[data-dev="1"\]\) \.wire-hit>\.file-scope\{display:none!important\}/);
  assert.match(html, /files\.forEach\(p => box\.appendChild\(el\('span', 'file-badge', p\)\)\)/);
  assert.doesNotMatch(html, /files\.slice\(0, 4\)\.forEach/);
});

test('UX: mobile jump to decision is accessible and never grants approval', () => {
  assert.match(html, /id="jump-decision"[^>]*aria-controls="inspector"/);
  assert.match(html, /class="skip-link" href="#inspector"/);
  assert.match(html, /function focusDecisionEditor\(\)/);
  assert.match(html, /ta\.focus\(\{ preventScroll: true \}\)/);
  assert.match(html, /'jump-decision'\)\.addEventListener\('click', focusDecisionEditor\)/);
  assert.match(html, /'jump-decision'\)\.disabled = !d \|\| busy/);
});
test('UX: keyboard save, reduced motion and focus states are present', () => {
  assert.match(html, /event\.ctrlKey \|\| event\.metaKey/);
  assert.match(html, /event\.key\.toLowerCase\(\) === 's'/);
  assert.match(html, /prefers-reduced-motion:reduce/);
  assert.match(html, /focus-visible\{outline:3px solid var\(--accent\)/);
});

test('UX: project search is keyboard accessible and safe for normal typing', () => {
  assert.match(html, /id="tree-search"[^>]*type="search"/);
  assert.match(html, /aria-controls="tree"/);
  assert.match(html, /event\.key !== '\/'/);
  assert.match(html, /target\.isContentEditable/);
  assert.match(html, /\[d\.title, d\.targetId, d\.kind, d\.text\]/);
  assert.match(html, /Bu aramayla eşleşen plan parçası yok/);
});

test('friendlyPreviewError: ham teknik metni sade Türkçeye çevirir, ham metin yalnız geliştirici kipinde', () => {
  const {run}=harness();
  const f=x=>run(`friendlyPreviewError(${JSON.stringify(x)})`);
  assert.equal(f('connect ECONNREFUSED 127.0.0.1:3000'),'Uygulama yanıt vermiyor; geliştirme sunucusunun çalıştığını kontrol et.');
  assert.equal(f('Sayfa acilamadi: net::ERR_CONNECTION_REFUSED (uygulama calisiyor mu?)'),'Uygulama yanıt vermiyor; geliştirme sunucusunun çalıştığını kontrol et.');
  assert.equal(f('Onizleme yeni belgenin yuklenmesini dogrulayamadi; eski sayfanin DOM verisi kullanilmadi. CDP durum: x'),'Sayfa zamanında yüklenemedi; Yenile ile tekrar dene.');
  assert.equal(f('Failed to fetch'),'Tuval servisine ulaşılamadı.');
  assert.match(f('Tarayici bulunamadi (Edge/Chrome). TUVAL_BROWSER ile yol ver.'),/Edge veya Chrome/);
  assert.match(f('Sayfa yerel olmayan bir adrese yonlendi; goruntu alinmadi.'),/yerel olabilir/);
  assert.equal(f('AbortError'),'İstek zaman aşımına uğradı; biraz sonra yeniden dene.');
  assert.equal(f('beklenmeyen xyz'),'Önizleme alınamadı; uygulamanın çalıştığını kontrol edip yenile.');
  assert.equal(f(undefined),'Önizleme alınamadı; uygulamanın çalıştığını kontrol edip yenile.');
  for (const raw of ['ECONNREFUSED','Failed to fetch','CDP durum: x','beklenmeyen xyz']) assert.equal(f(raw).includes(raw),false,'normal kipte ham metin sızmaz');
  run('devMode=true');
  assert.match(f('connect ECONNREFUSED 127.0.0.1:3000'),/^Uygulama yanıt vermiyor.*\(connect ECONNREFUSED 127\.0\.0\.1:3000\)$/);
});
test('inspector atlama hedefi odaklanabilir (tabindex=-1)', () => {
  assert.match(html, /<aside class="inspector" id="inspector" tabindex="-1"/);
});

// Sprint 3: gorsel karar studyosu - saf yardimcilar davranis olarak (kaynak metni degil) test edilir.
test('kararYolu: kaydedilmedi -> kaydedildi -> onaylandi -> ajan okudu -> dosyasi yazildi; okumak uygulamak degildir', () => {
  const {run} = harness();
  const yol = (d, s, dirty, evs) => JSON.parse(JSON.stringify(run(`kararYolu(${JSON.stringify(d)}, ${JSON.stringify(s)}, ${dirty}, ${JSON.stringify(evs)})`)));
  const d = { id: 'd1', status: 'pending', draw: { files: ['src/kart.js'] } };
  const s = { revision: 2, approvedRevision: null };
  assert.deepEqual(yol(d, s, true, []).map(x => x.state), ['current', 'todo', 'todo', 'todo'], 'yerel degisiklik: kayit adiminda');
  assert.deepEqual(yol(d, s, false, []).map(x => x.state), ['done', 'current', 'todo', 'todo']);
  const ok = { ...d, status: 'approved' }, sOk = { revision: 2, approvedRevision: 2 };
  const onay = { type: 'decision_approved', revision: 2, ts: '2026-12-02T10:00:00Z' };
  const teslim = { type: 'decision_delivered', revision: 2, ts: '2026-12-02T10:00:05Z' };
  assert.deepEqual(yol(ok, sOk, false, [onay]).map(x => x.state), ['done', 'done', 'current', 'todo'], 'onaylandi ama ajan okumadi');
  let st = yol(ok, sOk, false, [onay, teslim]);
  assert.deepEqual(st.map(x => x.state), ['done', 'done', 'done', 'current'], 'okudu, kod yok');
  assert.match(st[2].detail, /uyguladığı anlamına gelmez/);
  // Eski revizyonun teslimi bu onayi karsilamaz.
  assert.equal(yol(ok, sOk, false, [onay, { type: 'decision_delivered', revision: 1, ts: '2026-12-02T09:00:00Z' }])[2].state, 'current');
  st = yol(ok, sOk, false, [onay, teslim, { type: 'write_done', file: 'C:\\proje\\src\\kart.js', ts: '2026-12-02T10:01:00Z' }, { type: 'write_done', file: 'src/baska.js', ts: '2026-12-02T10:01:01Z' }]);
  assert.deepEqual(st.map(x => x.state), ['done', 'done', 'done', 'done']);
  assert.match(st[3].detail, /1 yazma/); assert.match(st[3].detail, /doğrulandığı anlamına gelmez/);
  // Tesliminden ONCE yapilan yazma bu kararin uygulamasi sayilmaz.
  assert.equal(yol(ok, sOk, false, [{ type: 'write_done', file: 'src/kart.js', ts: '2026-12-02T09:59:00Z' }, onay, teslim])[3].state, 'current');
  // Onaydan sonra plan degisti (revizyon artti): onay sayilmaz.
  assert.equal(yol(ok, { revision: 3, approvedRevision: 2 }, false, [])[1].state, 'current');
  // Kismi onay: yalniz listedeki parcalar; BOS liste "kismi onay yok" demektir (DeepSeek bulgusu).
  assert.equal(yol(d, { revision: 2, approvedParts: ['d1'] }, false, [])[1].state, 'done');
  assert.equal(yol({ ...d, id: 'd2' }, { revision: 2, approvedParts: ['d1'] }, false, [])[1].state, 'current');
  assert.equal(yol(ok, { revision: 2, approvedRevision: 2, approvedParts: [] }, false, [])[1].state, 'done', 'bos approvedParts tam onayi bozmaz');
  // Ortak dosya: yazma kaniti durustce "paylasiliyor" der.
  const ortak = { revision: 2, approvedRevision: 2, decisions: [ok, { id: 'd9', draw: { files: ['src/kart.js'] } }] };
  assert.match(yol(ok, ortak, false, [onay, teslim, { type: 'write_done', file: 'src/kart.js', ts: '2026-12-02T10:02:00Z' }])[3].detail, /başka kararlar da paylaşıyor/);
  assert.match(yol({ id: 'd3', draw: {} }, s, false, [])[3].detail, /dosya belirtmiyor/);
});

test('cihaz boyutlari: hazir cihazlar, ozel boyut dogrulamasi ve adlandirma', () => {
  const {run} = harness();
  assert.deepEqual(JSON.parse(JSON.stringify(run('CIHAZLAR.map(c => [c.label, c.width, c.height])'))),
    [['Masaüstü', 1440, 900], ['Dizüstü', 1280, 800], ['Tablet', 768, 1024], ['Mobil', 390, 844]]);
  assert.equal(run('gecerliBoyut(390, 844)'), true);
  for (const [w, h] of [[319, 800], [2561, 800], [800, 319], [800, 4001], [800.5, 600], ['800', 600]]) assert.equal(run(`gecerliBoyut(${JSON.stringify(w)}, ${JSON.stringify(h)})`), false, w + 'x' + h);
  assert.equal(run('cihazAdi({width:390,height:844})'), 'Mobil');
  assert.equal(run('cihazAdi({width:1000,height:700})'), 'Özel 1000×700');
  assert.equal(run(String.raw`dosyaEslesir("C:\\p\\src\\kart.js", "./src/kart.js")`), true);
  assert.equal(run('dosyaEslesir("src/kartlar.js", "kart.js")'), false);
});

// Tasarım stüdyosu: notlar ve tasarım turu (TEST ONLY; ağ yok, istekler sahte).
function studioHarness(){
  const h=harness();
  h.run(`state.sessions[0].prototype={hash:'a'.repeat(40),pages:[{id:'ana-sayfa',title:'Ana Sayfa'}]};state.sessions[0].phase='awaiting_approval';
    renderStudioPanel=()=>{};renderDesign=()=>{};
    notesOf('TEST-ONLY').items.push({id:'n1',page:'ana-sayfa',ver:'',vp:'',x:1,y:2,sel:'body > a',tag:'a',label:'Düğme',target:'word',text:'TEST ONLY: lacivert',at:1});`);
  h.node('note-general').value='';
  return h;
}
test('studyo: gönderilmemiş not varken onay isteği gitmez, uyarı verir', async()=>{
  const {run}=studioHarness();
  run(`requests=[];request=async(p,o)=>{requests.push(p);return {res:{ok:true,status:200},data:{}}};`);
  await run('approvePlan()');
  assert.equal(run('requests.length'),0);
  assert.match(run('uiNote'),/gönderilmemiş 1 notun var — önce tasarımı güncelle ya da notları sil/);
});
test('studyo: tasarım turu tek istek, sözleşmeye uygun gövde; eşzamanlı ikinci çağrı yok sayılır', async()=>{
  const {run}=studioHarness();
  run(`requests=[];let rel;request=async(p,o)=>{requests.push({p,body:o&&o.body});await new Promise(r=>rel=r);return {res:{ok:true,status:200},data:{ok:true}}};`);
  const a=run('sendRevise()'); const b=run('sendRevise()');
  await new Promise(r=>setTimeout(r,10)); run('rel()'); await a; await b;
  assert.equal(run('requests.length'),1);
  assert.equal(run('requests[0].p'),'/api/sessions/TEST-ONLY/revise');
  assert.deepEqual(JSON.parse(JSON.stringify(run('requests[0].body'))),{expectedRevision:1,note:'',pins:[{text:'TEST ONLY: lacivert',page:'ana-sayfa',target:'word',selector:'body > a',label:'Düğme'}],actor:'ui'});
  assert.equal(run('draftNotes(currentSession()).length'),0,'gönderilen not sepetten çıkar');
  assert.equal(run('notesOf("TEST-ONLY").sent.items.length'),1);
});
test('studyo: 409 notları korur, yeniden denemez; onaylı planda gönderim engellenir', async()=>{
  const {run}=studioHarness();
  run(`requests=[];request=async(p,o)=>{requests.push(p);return {res:{ok:false,status:409},data:{error:'stale'}}};`);
  await run('sendRevise()');
  assert.equal(run('requests.length'),1);
  assert.equal(run('draftNotes(currentSession()).length'),1);
  assert.match(run('studioMsg'),/Notların korundu/);
  run(`requests=[];state.sessions[0].approvedRevision=1;state.sessions[0].phase='approved_undelivered';`);
  await run('sendRevise()');
  assert.equal(run('requests.length'),0);
  assert.match(run('studioMsg'),/Plan onaylandı/);
});
test('studyo: bekleyen tasarım turu "Reddedildi" değil "Ajan tasarımı güncelliyor" diye gösterilir', ()=>{
  const {run}=studioHarness();
  run(`state.sessions[0].phase='rejected';state.sessions[0].revise={at:'x',pins:[],note:'n'};`);
  assert.equal(run('phaseInfo(phaseKey(currentSession())).label'),'Ajan tasarımı güncelliyor');
  assert.equal(run('decisionBadge(currentDecision(),currentSession()).label'),'Tasarım güncelleniyor');
  run(`state.sessions[0].revise=null;`);
  assert.equal(run('phaseInfo(phaseKey(currentSession())).label'),'Reddedildi');
});
test('studyo: not deposu bozuk/yabancı veriyi süzer; metin yalnız textContent ile basılır', ()=>{
  const {run}=harness();
  assert.equal(run(`cleanNote({id:'x',page:'p',text:'<img src=x onerror=1>'.repeat(200)}).text.length`),500);
  assert.equal(run(`cleanNote({id:1,page:'p',text:'t'})`),null);
  assert.equal(run(`cleanNote({id:'x',page:'p',text:'t',vp:'javascript:'}).vp`),'');
  assert.doesNotMatch(html,/\.innerHTML\s*=/);
});
test('S9 B2: oturumda kanca olayi yoksa tek durum alaninda kalici kanca uyarisi gorunur, varsa gizli', () => {
  const {run,node}=harness();
  run(`offline=false;`);
  run(`renderStatus({...currentSession(),phase:'awaiting_approval',hookWarning:true})`);
  assert.equal(node('ab-hook').hidden,false);
  assert.match(node('ab-hook').textContent,/kanca olayı gelmedi/);
  assert.match(node('ab-hook').textContent,/\/hooks/);
  run(`renderStatus({...currentSession(),phase:'awaiting_approval',hookWarning:false})`);
  assert.equal(node('ab-hook').hidden,true);
  assert.equal(node('ab-hook').textContent,'');
});
