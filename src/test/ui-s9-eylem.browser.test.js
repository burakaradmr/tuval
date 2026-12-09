'use strict';
// Sprint 9 arayüz davranışları (gerçek servis + gerçek Chromium, CDP):
// ilk dakika yönlendirmesi -> anlamlı başlık -> tek durum alanı (kapıda bekleyen araç) -> yapışkan onay düğmesi
// 1440x900 / 1280x800'de görünür -> çift tıklama tek onay isteği -> onaydan sonra düğme kaybolur -> geç karar düğmeyi
// geri getirir -> bağlantı kopunca anlaşılır mesaj + otomatik yeniden bağlanma -> 390px mobil sekmeler.
// Yalnız TEST ONLY verisi; tek onay "test sürücüsü"nün açık tıklamasıdır, kendiliğinden onay yoktur.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawn} = require('node:child_process');
const staged = fs.existsSync(path.join(__dirname,'ui.html'));
const {createApp} = require(staged ? '../../../src/server' : '../server');
const uiPath = path.join(__dirname,staged ? 'ui.html' : '../ui.html');
const browser = require(staged ? '../../../src/onizleme' : '../onizleme').browserPath();
const wait = ms => new Promise(r=>setTimeout(r,ms));

const SID='TEST-ONLY-s9-eylem';
const SUMMARY='TEST ONLY portfolyo — test sürücüsü';
const proto={
  css:'*{box-sizing:border-box}body{margin:0;background:#faf6ef;color:#1f1b16;font:17px/1.6 system-ui,sans-serif}.nav{display:flex;justify-content:space-between;padding:22px 48px}.hero{padding:80px 48px}.hero h1{font:400 52px/1.1 Georgia,serif;margin:0 0 20px}.cta{display:inline-block;background:#c2410c;color:#fff;padding:14px 26px;border-radius:999px}.footer{background:#1f1b16;color:#fff;padding:40px 48px}',
  pages:[{id:'ana-sayfa',title:'Ana Sayfa',path:'/index.html',html:'<header class="nav" data-tuval="navbar"><b>TEST ONLY</b><span>Anasayfa</span></header><section class="hero" data-tuval="hero"><h1>TEST ONLY başlık</h1><a class="cta">Teklif al</a></section><footer class="footer" data-tuval="footer">© TEST ONLY</footer>'}]};
const items=[
  {id:'navbar',kind:'component',title:'Üst gezinme',text:'Logo ve bağlantılar.'},
  {id:'hero',kind:'component',title:'Karşılama',text:'Başlık ve çağrı düğmesi.'},
  {id:'footer',kind:'component',title:'Alt bilgi',text:'Koyu zemin.'},
];

test('Sprint 9: yönlendirme, tek durum alanı, yapışkan onay, onay sonrası, geç karar, yeniden bağlanma, mobil sekmeler (gerçek Chromium)', {skip:!browser,timeout:240000}, async t=>{
  const scratch=fs.mkdtempSync(path.join(os.tmpdir(),'tuval-ui-s9-'));
  const proje=path.join(scratch,'klasor-adi-degil'); fs.mkdirSync(proje);
  const app=createApp({dataDir:path.join(scratch,'data'),token:'TEST-ONLY-agent',uiToken:'TEST-ONLY-ui'});
  let chrome,ws;const pending=new Map();let seq=0;const errors=[];
  try {
    const port=await app.listen(0);const base='http://127.0.0.1:'+port;
    async function api(url,body,method='POST',token='TEST-ONLY-agent'){
      const r=await fetch(base+url,{method,headers:{'x-tuval-token':token,'content-type':'application/json'},body:body?JSON.stringify(body):undefined});
      assert.equal(r.ok,true,await r.clone().text());return r.json();
    }
    chrome=spawn(browser,['--headless=new','--disable-gpu','--no-sandbox','--password-store=basic','--no-first-run','--no-default-browser-check','--remote-debugging-port=0','--user-data-dir='+path.join(scratch,'ui-browser'),'about:blank'],{stdio:'ignore',windowsHide:true,detached:process.platform!=='win32'});
    let debugPort;
    for(let i=0;i<100&&!debugPort;i++){try{debugPort=fs.readFileSync(path.join(scratch,'ui-browser','DevToolsActivePort'),'utf8').split('\n')[0];}catch{await wait(100);}}
    assert(debugPort,'browser debugging port unavailable');
    const target=await (await fetch('http://127.0.0.1:'+debugPort+'/json/new?about:blank',{method:'PUT'})).json();
    ws=new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve,reject)=>{ws.addEventListener('open',resolve,{once:true});ws.addEventListener('error',reject,{once:true});});
    ws.addEventListener('message',e=>{const m=JSON.parse(e.data);if(m.id){const p=pending.get(m.id);if(p){pending.delete(m.id);m.error?p.reject(new Error(m.error.message)):p.resolve(m.result);}}
      if(m.method==='Runtime.exceptionThrown')errors.push(m.params.exceptionDetails.exception?.description||m.params.exceptionDetails.text);
      if(m.method==='Fetch.requestPaused')send('Fetch.fulfillRequest',{requestId:m.params.requestId,responseCode:200,responseHeaders:[{name:'content-type',value:'text/html; charset=utf-8'}],body:Buffer.from(fs.readFileSync(uiPath,'utf8').replaceAll('__TOKEN__','cookie-auth')).toString('base64')}).catch(e=>errors.push(e.message));
    });
    const send=(method,params={},ms=10000)=>new Promise((resolve,reject)=>{const id=++seq;const timeout=setTimeout(()=>{pending.delete(id);reject(Error('CDP timeout: '+method))},ms);pending.set(id,{resolve:r=>{clearTimeout(timeout);resolve(r)},reject:e=>{clearTimeout(timeout);reject(e)}});ws.send(JSON.stringify({id,method,params}));});
    async function ev(expression){const r=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)throw new Error(r.exceptionDetails.exception?.description||r.exceptionDetails.text);return r.result.value;}
    async function until(expr,ms=30000){const end=Date.now()+ms;for(;;){if(await ev(expr))return;if(Date.now()>end)throw new Error('Timeout '+expr);await wait(80);}}
    async function mouse(pt){
      await send('Input.dispatchMouseEvent',{type:'mousePressed',...pt,button:'left',clickCount:1});
      await send('Input.dispatchMouseEvent',{type:'mouseReleased',...pt,button:'left',clickCount:1});
    }
    // Kaydırmadan: öğe şu anki ekranda görünür ve üstü örtülü değilse ortasının koordinatı.
    const visiblePoint=(sel)=>ev(`(()=>{const e=document.querySelector(${JSON.stringify(sel)});if(!e||e.hidden||!e.offsetParent)return null;const r=e.getBoundingClientRect();if(r.top<0||r.bottom>innerHeight||r.left<0||r.right>innerWidth)return null;const x=r.x+r.width/2,y=r.y+r.height/2;const top=document.elementFromPoint(x,y);return top===e||e.contains(top)?{x,y}:null})()`);
    async function click(selector){
      const pt=await ev(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw Error('Missing '+${JSON.stringify(selector)});e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect();const x=r.x+r.width/2,y=r.y+r.height/2;const top=document.elementFromPoint(x,y);if(top!==e&&!e.contains(top))throw Error('Covered '+${JSON.stringify(selector)}+' by '+(top&&top.outerHTML.slice(0,80)));return {x,y};})()`);
      await mouse(pt);
    }
    await send('Runtime.enable',{},20000);await send('Page.enable',{},20000);
    await send('Fetch.enable',{patterns:[{urlPattern:base+'/',resourceType:'Document',requestStage:'Request'}]},20000);
    await send('Emulation.setDeviceMetricsOverride',{width:1440,height:900,deviceScaleFactor:1,mobile:false});
    await send('Page.navigate',{url:app.getSetupUrl()});
    await until(`typeof state!=='undefined' && !!state`);

    // 1) İlk dakika: plan yokken ne olacağını ve ajanın nasıl bağlanacağını anlatır; eylem çubuğu yok.
    await until(`!$('center-empty').hidden && !$('onboard-steps').hidden`);
    assert.equal(await ev(`$('center-empty').querySelector('h3').textContent`),'Henüz plan yok');
    assert.equal(await ev(`$('onboard-steps').children.length`),3);
    assert.match(await ev(`$('onboard-help').textContent`),/tuval doctor/);
    assert.equal(await ev(`$('actionbar').hidden`),true,'plan yokken onay çubuğu yok');
    assert.equal(await ev(`!!document.getElementById('gate-banner')`),false,'üstte ikinci durum şeridi yok');
    assert.equal(await ev(`[...document.querySelectorAll('body *')].some(n=>!n.children.length&&n.offsetParent&&/^Canlı/.test(n.textContent.trim()))`),false,'"Canlı" belirsiz etiketi yok');

    // 2) Plan + ajan kapıda bekliyor: başlık plan başlığı; durum alanı hangi araçta beklediğini söyler.
    await api('/api/plan',{session_id:SID,summary:SUMMARY,cwd:proje,items,prototype:proto});
    const held=fetch(base+'/api/gate',{method:'POST',headers:{'x-tuval-token':'TEST-ONLY-agent','content-type':'application/json'},body:JSON.stringify({session_id:SID,tool_name:'Write',tool_use_id:'TEST-ONLY-tu',summary:'index.html yaz',wait_ms:120000,file_path:path.join(proje,'index.html'),cwd:proje})}).then(r=>r.json()).catch(()=>null);
    await until(`!!currentSession() && currentSession().decisions.length===3 && !$('actionbar').hidden`);
    await until(`$('ab-title').textContent.startsWith('Ajan onayını bekliyor: dosya yazma (Write) · index.html yaz')`,20000);
    assert.equal(await ev(`$('onboard-steps').hidden`),true);
    assert.equal(await ev(`$('project-title').textContent`),SUMMARY,'başlık klasör adı değil plan başlığı');
    assert.match(await ev(`$('project-sub').textContent`),/klasor-adi-degil/);
    assert.equal(await ev(`document.querySelector('.session-button .sid').textContent`),SUMMARY);
    assert.equal(await ev(`$('approve').hidden`),false);

    // 3) Birincil eylem her boyutta ekranda, kaydırmadan tıklanabilir (stüdyo/tasarım görünümü, not paneli dolu).
    await until(`view==='design' && !$('studio-panel').hidden`,20000);
    for(const [w,h] of [[1440,900],[1280,800]]){
      await send('Emulation.setDeviceMetricsOverride',{width:w,height:h,deviceScaleFactor:1,mobile:false});
      await ev(`window.scrollTo(0,0);true`);await wait(250);
      assert.ok(await visiblePoint('#approve'),w+'x'+h+': "Onayla ve devam et" en üstte ekranda görünür');
      await ev(`window.scrollTo(0,document.documentElement.scrollHeight);true`);await wait(250);
      assert.ok(await visiblePoint('#approve'),w+'x'+h+': en altta da görünür');
    }
    await ev(`window.scrollTo(0,0);true`);

    // 4) Çift tıklama: tek onay isteği (test sürücüsü). Onaydan sonra düğme kaybolur, durum "Onaylandı".
    await ev(`window.__req=[];(()=>{const f=window.fetch;window.fetch=function(u,o){if(/\\/approve$/.test(String(u)))__req.push(String(u));return f.apply(this,arguments)}})();true`);
    const pt=await visiblePoint('#approve');
    await mouse(pt);await mouse(pt);
    await until(`currentSession().approvedRevision===currentSession().revision`,10000);
    await wait(400);
    assert.equal(await ev(`__req.length`),1,'çift tıklama ikinci onay isteği göndermez');
    // Ajan kapıda beklediği için onay hemen teslim edilir (gerçek faz: delivered); durum bunu söyler.
    await until(`$('approve').hidden && $('ab-title').textContent==='Onaylandı · ajana teslim edildi' && currentSession().phase==='delivered'`,8000);
    assert.match(await ev(`$('ab-detail').textContent`),/Ajan kararlarını aldı/);
    assert.equal(await ev(`$('ab-note').hidden`),true,'başarı mesajı durum alanını tekrar etmez');
    const gate=await held;
    assert.equal(gate&&gate.action,'pass','kapıdaki araç yalnız açık onayla geçer: '+JSON.stringify(gate));

    // 5) Geç karar: onaydan sonra karar değişirse onay düğmesi geri gelir ve açıkça "geç karar" denir.
    const d=await ev(`JSON.parse(JSON.stringify(currentSession().decisions.find(x=>x.targetId==='hero')))`);
    await api('/api/decisions/'+d.id,{text:'TEST ONLY: onaydan sonra değişti',baseVersion:d.version,actor:'test'},'PUT','TEST-ONLY-ui');
    await until(`!$('approve').hidden && $('ab-title').textContent==='Onaydan sonra plan değişti'`,10000);
    assert.match(await ev(`$('ab-detail').textContent`),/Geç karar/);

    // 6) Bağlantı kopar: ham "Failed to fetch" yok; anlaşılır mesaj, otomatik yeniden deneme sayacı, elle "yeniden dene".
    await ev(`window.__realFetch=window.fetch;window.fetch=()=>Promise.reject(new TypeError('Failed to fetch'));refresh();true`);
    await until(`offline && !$('offline-banner').hidden && $('actionbar').contains($('offline-banner'))`);
    const off=await ev(`[$('offline-title').textContent,$('offline-detail').textContent,$('conn-status').textContent,$('offline-retry').hidden]`);
    assert.equal(off[0],'Tuval servisine ulaşılamıyor');
    assert.doesNotMatch(off.join(' '),/Failed to fetch/);
    assert.match(off[1],/Kendiliğinden yeniden bağlanmayı deniyorum/);
    assert.equal(off[2],'Bağlantı yok');
    assert.equal(off[3],false);
    assert.equal(await ev(`$('approve').disabled`),true,'bağlantı yokken onay verilemez');
    await until(`/[2-9]\\. deneme/.test($('offline-detail').textContent)`,15000);
    await ev(`window.fetch=window.__realFetch;true`);
    await click('#offline-retry');
    await until(`!offline && $('offline-banner').hidden && $('ab-detail').textContent.includes('Bağlantı yeniden kuruldu')`,10000);

    // 7) Mobil 390x844: sekmeler; tasarım sekmesinde karar paneli yok, Karar sekmesinde var; onay her sekmede görünür.
    await send('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true});
    await until(`!$('mtabs').hidden && getComputedStyle($('mtabs')).display==='flex'`);
    await ev(`window.scrollTo(0,0);true`);await wait(300);
    assert.equal(await ev(`$('mtab-design').getAttribute('aria-pressed')`),'true');
    assert.equal(await ev(`getComputedStyle(document.querySelector('.inspector')).display`),'none');
    assert.equal(await ev(`getComputedStyle(document.querySelector('.sidebar')).display`),'none');
    assert.ok(await visiblePoint('#approve'),'390: onay düğmesi ilk ekranda');
    const designH=await ev(`document.documentElement.scrollHeight`);
    assert.ok(designH<2000,'390: tasarım sekmesi kısa (eskiden ~2.400+ px), şimdi '+designH);
    await click('#mtab-decision');
    await until(`getComputedStyle(document.querySelector('.inspector')).display!=='none' && getComputedStyle(document.querySelector('.center')).display==='none'`);
    assert.equal(await ev(`$('decision-text').offsetParent!==null`),true);
    assert.equal(await ev(`getComputedStyle($('studio-panel')).display`),'none','Karar sekmesinde not paneli yok');
    await click('#mtab-notes');
    await until(`getComputedStyle($('studio-panel')).display!=='none' && getComputedStyle(document.querySelector('.inspector-heading')).display==='none'`);
    // Parçalar sekmesinden parça seçince sekme Tasarım'a geçer (seçilen parça sahnede görünür).
    await click('#mtab-parts');
    await until(`getComputedStyle(document.querySelector('.sidebar')).display!=='none'`);
    await click('.tree-button[data-target="footer"]');
    await until(`selectedTarget==='footer' && $('mtab-design').getAttribute('aria-pressed')==='true'`);
    assert.equal(await ev(`document.documentElement.scrollWidth<=innerWidth`),true,'390: yatay taşma yok');
    await send('Emulation.setDeviceMetricsOverride',{width:320,height:700,deviceScaleFactor:1,mobile:true});
    await wait(300);
    assert.equal(await ev(`document.documentElement.scrollWidth<=innerWidth`),true,'320: yatay taşma yok');
    assert.ok(await visiblePoint('#approve'),'320: onay düğmesi görünür');

    // Kendiliğinden onay yok: tek onay testin açık tıklaması.
    const st=await api('/api/state',null,'GET','TEST-ONLY-ui');
    assert.equal(st.events.filter(e=>e.type==='decision_approved').length,1);
    assert.equal(st.events.filter(e=>e.type==='decision_auto_approved').length,0);
    assert.deepEqual(errors,[]);
    t.diagnostic('PASS onboarding, plan title, single status (held tool), sticky approve 1440/1280, dblclick=1 request, approved hides action, late decision, friendly offline + auto-retry + reconnect, mobile tabs 390/320');
  } finally {
    try{ws&&ws.close();}catch{}
    try{chrome&&chrome.kill();}catch{}
    if(chrome&&process.platform!=='win32'){try{process.kill(-chrome.pid,'SIGKILL');}catch{}}
    if(chrome&&chrome.exitCode===null&&chrome.signalCode===null){await wait(500);try{if(chrome.exitCode===null)chrome.kill('SIGKILL');}catch{}}
    await app.close();
    await wait(200);
    for(let i=0;i<60;i++){try{fs.rmSync(scratch,{recursive:true,force:true});break;}catch(e){if(i===59)throw e;await wait(100);}}
  }
});
