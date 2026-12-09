'use strict';
// Tasarım stüdyosu (gerçek Chromium): not (pin) bırak -> sepet -> "Tasarımı güncelle" isteği doğru gövdeyle tek kez gider ->
// ajan yeni sürüm gönderir -> doğrulama listesi + perde karşılaştırma -> gönderilmemiş notla onay engellenir ->
// onay (yalnız açık tıklama) -> sadakat görünümünde "tasarımda olup uygulamada bulunamayanlar".
// Yalnız TEST ONLY verisi; tek onay testin kendi açık tıklamasıdır.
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

const SID='TEST-ONLY-studyo';
const proto=(renk,baslik)=>({
  css:'*{box-sizing:border-box}body{margin:0;background:#faf6ef;color:#1f1b16;font:17px/1.6 system-ui,sans-serif}.nav{display:flex;justify-content:space-between;padding:22px 48px;border-bottom:1px solid #e4dccf}.hero{padding:80px 48px}.hero h1{font:400 52px/1.1 Georgia,serif;margin:0 0 20px}.cta{display:inline-block;background:'+renk+';color:#fff;padding:14px 26px;border-radius:999px}form{margin:48px;display:grid;gap:12px}input{padding:12px}.footer{background:#1f1b16;color:#fff;padding:40px 48px}@media(max-width:700px){.nav{padding:16px 20px}.hero{padding:40px 20px}.hero h1{font-size:34px}}',
  pages:[
    {id:'ana-sayfa',title:'Ana Sayfa',path:'/index.html',html:'<header class="nav" data-tuval="navbar"><b>TEST ONLY Elif</b><span>Anasayfa · Bize yazın</span></header><section class="hero" data-tuval="hero"><h1>'+baslik+'</h1><a class="cta">Teklif al</a></section><footer class="footer" data-tuval="footer">© 2026 TEST ONLY</footer>'},
    {id:'iletisim',title:'İletişim',path:'/iletisim.html',html:'<header class="nav" data-tuval="navbar"><b>TEST ONLY Elif</b><span>Anasayfa · Bize yazın</span></header><form data-tuval="iletisim-formu"><input placeholder="Adın"><button type="button">Mesajı yolla</button></form><footer class="footer" data-tuval="footer">© 2026 TEST ONLY</footer>'},
  ]});
const items=[
  {id:'navbar',kind:'component',title:'Üst gezinme',text:'Logo ve bağlantılar.'},
  {id:'hero',kind:'component',title:'Karşılama',text:'Başlık ve çağrı düğmesi.'},
  {id:'iletisim-formu',kind:'component',title:'İletişim formu',text:'Ad ve gönder.'},
  {id:'footer',kind:'component',title:'Alt bilgi',text:'Koyu zemin.'},
];

test('Tasarım stüdyosu: not sepeti, tasarım turu, doğrulama, perde, onay uyarısı ve sadakat (gerçek Chromium)', {skip:!browser,timeout:240000}, async t=>{
  const scratch=fs.mkdtempSync(path.join(os.tmpdir(),'tuval-ui-studyo-'));
  const proje=path.join(scratch,'proje'); fs.mkdirSync(proje);
  const app=createApp({dataDir:path.join(scratch,'data'),token:'TEST-ONLY-agent',uiToken:'TEST-ONLY-ui'});
  let chrome,ws;const pending=new Map();let seq=0;const errors=[];
  try {
    const port=await app.listen(0);const base='http://127.0.0.1:'+port;
    async function api(url,body,method='POST',token='TEST-ONLY-agent'){
      const r=await fetch(base+url,{method,headers:{'x-tuval-token':token,'content-type':'application/json'},body:body?JSON.stringify(body):undefined});
      assert.equal(r.ok,true,await r.clone().text());return r.json();
    }
    await api('/api/plan',{session_id:SID,summary:'TEST VERİSİ — stüdyo, gerçek kullanıcı onayı değildir',cwd:proje,items,prototype:proto('#c2410c','İnsanların kullandığı ürünler')});
    const v1=(await api('/api/sessions/'+SID,null,'GET','TEST-ONLY-ui')).prototype.hash;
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
    const send=(method,params={})=>new Promise((resolve,reject)=>{const id=++seq;const timeout=setTimeout(()=>{pending.delete(id);reject(Error('CDP timeout: '+method))},10000);pending.set(id,{resolve:r=>{clearTimeout(timeout);resolve(r)},reject:e=>{clearTimeout(timeout);reject(e)}});ws.send(JSON.stringify({id,method,params}));});
    async function ev(expression){const r=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)throw new Error(r.exceptionDetails.exception?.description||r.exceptionDetails.text);return r.result.value;}
    async function until(expr,ms=30000){const end=Date.now()+ms;for(;;){if(await ev(expr))return;if(Date.now()>end)throw new Error('Timeout '+expr+' · '+await ev('JSON.stringify([typeof studioMsg!=="undefined"&&studioMsg,typeof pinDraft!=="undefined"&&pinDraft,document.activeElement&&document.activeElement.id])').catch(()=>''));await wait(80);}}
    async function mouse(pt){
      await send('Input.dispatchMouseEvent',{type:'mousePressed',...pt,button:'left',clickCount:1});
      await send('Input.dispatchMouseEvent',{type:'mouseReleased',...pt,button:'left',clickCount:1});
    }
    async function click(selector){
      const pt=await ev(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw Error('Missing '+${JSON.stringify(selector)});e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect();const x=r.x+r.width/2,y=r.y+r.height/2;const top=document.elementFromPoint(x,y);if(top!==e&&!e.contains(top))throw Error('Covered '+${JSON.stringify(selector)}+' by '+(top&&top.outerHTML.slice(0,80)));return {x,y};})()`);
      await mouse(pt);
    }
    async function key(k,code,modifiers=0,vk=0){await send('Input.dispatchKeyEvent',{type:'keyDown',key:k,code,modifiers,windowsVirtualKeyCode:vk,...(k==='Enter'&&!modifiers?{text:'\r'}:{})});await send('Input.dispatchKeyEvent',{type:'keyUp',key:k,code,modifiers,windowsVirtualKeyCode:vk});}
    // Sahnede metniyle bulunan öğeye gerçek fare tıklaması (sunucunun ölçtüğü öğe kutusunun ortası).
    async function clickText(text){
      const pt=await ev(`(async()=>{const s=currentSession();const e=protoEntry(s.id);for(let i=0;i<100;i++){const els=studioShot&&pageElements(s,s.prototype.hash,e.page,e.vpKey,studioShot.at);if(els){const m=els.filter(x=>x.text===${JSON.stringify(text)}).sort((a,b)=>a.w*a.h-b.w*b.h)[0];if(!m)throw Error('yok: '+els.map(x=>x.text).join('|'));const st=$('design-stage');$('design-scroll').scrollTop=Math.max(0,m.y/studioShot.height*st.offsetHeight-80);await new Promise(r=>requestAnimationFrame(r));const r=st.getBoundingClientRect();const x=r.left+(m.x+m.w/2)/studioShot.width*r.width,y=r.top+(m.y+m.h/2)/studioShot.height*r.height;const top=document.elementFromPoint(x,y);if(!$('design-stage').contains(top))throw Error('Covered by '+(top&&top.outerHTML.slice(0,80)));return {x,y};}await new Promise(r=>setTimeout(r,100));}throw Error('öğeler gelmedi')})()`);
      await mouse(pt);
    }
    const ready=`!$('design-stage').hidden && !$('design-stage').classList.contains('is-loading') && $('design-image').complete && $('design-image').naturalWidth>0 && !!studioShot`;
    await send('Runtime.enable');await send('Page.enable');
    await send('Fetch.enable',{patterns:[{urlPattern:base+'/',resourceType:'Document',requestStage:'Request'}]});
    await send('Emulation.setDeviceMetricsOverride',{width:1440,height:900,deviceScaleFactor:1,mobile:false});
    await send('Page.navigate',{url:app.getSetupUrl()});
    await until(`typeof state!=='undefined' && !!state && state.sessions.length===1 && view==='design'`);
    // İstek sayacı: onay ve tasarım turu istekleri (gövdeleriyle) kaydedilir.
    await ev(`window.__req=[];(()=>{const f=window.fetch;window.fetch=function(u,o){if(/\\/(approve|revise)$/.test(String(u)))__req.push({u:String(u),body:o&&o.body});return f.apply(this,arguments)}})();true`);
    await until(ready+` && $('design-status').textContent.includes('gerçek tarayıcıda çizildi')`,60000);
    assert.equal(await ev(`document.body.classList.contains('is-studio')`),true);
    assert.equal(await ev(`$('studio-panel').hidden`),false);
    assert.equal(await ev(`$('revise-send').disabled`),true,'boş sepet gönderilemez');

    // 0) Seçim ile not ayrı: "Not bırak" kapalıyken sahneye tıklamak yalnız parçayı seçer, not kutusu açılmaz.
    assert.equal(await ev(`$('note-mode').getAttribute('aria-pressed')`),'false');
    await clickText('Teklif al');
    await until(`selectedTarget==='hero'`);
    await wait(200);
    assert.equal(await ev(`$('pin-pop').hidden`),true,'tıklama yalnız seçer');
    assert.equal(await ev(`draftNotes(currentSession()).length`),0);
    assert.match(await ev(`$('studio-msg').textContent`),/“Karşılama” seçildi/);
    // 1) "Not bırak" açıkken sahnede düğmeye tıkla -> not kutusu: başlık öğe metni, kapsam bağlı parça; Ctrl+Enter ekler.
    await click('#note-mode');
    await until(`$('note-mode').getAttribute('aria-pressed')==='true' && $('design-stage').classList.contains('note-mode')`);
    await clickText('Teklif al');
    await until(`!$('pin-pop').hidden && document.activeElement===$('pin-pop-text')`);
    assert.match(await ev(`$('pin-pop-title').textContent`),/“Teklif al” · bağlantı/);
    assert.equal(await ev(`$('pin-pop-scope').textContent`),'Karşılama');
    assert.equal(await ev(`selectedTarget`),'hero','tıklanan öğenin parçası sağ panelde seçili');
    await send('Input.insertText',{text:'TEST ONLY: bu düğme lacivert olsun'});
    await key('Enter','Enter',2,13); // Ctrl+Enter
    await until(`draftNotes(currentSession()).length===1 && $('pin-pop').hidden`);
    assert.equal(await ev(`$('notes-count').textContent`),'1');
    assert.equal(await ev(`document.querySelectorAll('#pin-layer .pin').length`),1,'sahnede numaralı pin');
    assert.equal(await ev(`document.querySelector('#pin-layer .pin').textContent`),'1');
    // Esc ile vazgeçilen kutu not eklemez; düz Enter not göndermez (yalnız yeni satır).
    await clickText('Anasayfa · Bize yazın');
    await until(`!$('pin-pop').hidden`);
    assert.match(await ev(`$('pin-pop-scope').textContent`),/^Ortak: Üst gezinme \(2 sayfa\)$/,'ortak parça kapsamı');
    await key('Enter','Enter',0,13);
    await key('Escape','Escape');
    await until(`$('pin-pop').hidden`);
    assert.equal(await ev(`draftNotes(currentSession()).length`),1);

    // 2) İkinci sayfada klavye alternatifi: seçili parçaya not ekle.
    await click('#design-pages button[data-page="iletisim"]');
    await until(`protoEntry(currentSession().id).page==='iletisim' && `+ready,60000);
    await click('.tree-button[data-target="iletisim-formu"]');
    await until(`selectedTarget==='iletisim-formu'`);
    await ev(`$('note-add-selected').focus()`);
    await key('Enter','Enter',0,13);
    await until(`!$('pin-pop').hidden && document.activeElement===$('pin-pop-text')`);
    assert.equal(await ev(`$('pin-pop-scope').textContent`),'İletişim formu');
    await send('Input.insertText',{text:'TEST ONLY: telefon alanı ekle'});
    await click('#pin-pop-save');
    await until(`draftNotes(currentSession()).length===2`);
    assert.equal(await ev(`$('revise-send').textContent`),'Tasarımı güncelle (2 not)');
    assert.equal(await ev(`$('revise-hint').textContent`),'Yalnız tasarım güncellenir, kod yazılmaz.');
    assert.deepEqual(await ev(`[...document.querySelectorAll('#note-list .note-where')].map(x=>x.textContent)`),['Ana Sayfa · Karşılama · “Teklif al”','İletişim · İletişim formu · “İletişim formu”']);
    // Notlar tarayıcıda kalır (yeniden yüklemeden sonra da).
    assert.equal(await ev(`JSON.parse(localStorage.getItem('tuval-notlar:${SID}')).items.length`),2);

    // 3) Gönderilmemiş notla onay: istek gitmez, açık uyarı.
    await click('#approve');
    await wait(300);
    assert.equal(await ev(`__req.filter(r=>r.u.endsWith('/approve')).length`),0,'gönderilmemiş notla onay isteği yok');
    assert.match(await ev(`uiNote`),/gönderilmemiş 2 notun var — önce tasarımı güncelle ya da notları sil/);
    assert.match(await ev(`$('studio-msg').textContent`),/gönderilmemiş 2 notun var/);
    // Uyarı, düğmeye basılan yerde (alttaki eylem çubuğu) de görünür; durum alanı gönderilmemiş notu söyler.
    assert.match(await ev(`$('ab-note').hidden?'':$('ab-note').textContent`),/gönderilmemiş 2 notun var/);
    assert.match(await ev(`$('ab-title').textContent`),/Gönderilmemiş 2 notun var/);

    // 4) Tasarımı güncelle: çift tıklama tek istek; gövde sözleşmeye uygun.
    const rev=(await api('/api/sessions/'+SID,null,'GET','TEST-ONLY-ui')).revision;
    const pt=await ev(`(()=>{const e=$('revise-send');e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
    await mouse(pt); await mouse(pt);
    await until(`!!currentSession().revise`,10000);
    await wait(300);
    const sent=await ev(`__req.filter(r=>r.u.endsWith('/revise')).map(r=>JSON.parse(r.body))`);
    assert.equal(sent.length,1,'çift tıklama ikinci istek göndermez');
    assert.equal(sent[0].expectedRevision,rev);
    assert.equal(sent[0].actor,'ui');
    assert.equal(sent[0].pins.length,2);
    assert.deepEqual({...sent[0].pins[0],selector:undefined},{text:'TEST ONLY: bu düğme lacivert olsun',page:'ana-sayfa',target:'hero',label:'Teklif al',selector:undefined});
    assert.match(sent[0].pins[0].selector,/a:nth-of-type\(1\)$/);
    assert.deepEqual(sent[0].pins[1],{text:'TEST ONLY: telefon alanı ekle',page:'iletisim',target:'iletisim-formu',label:'İletişim formu'});
    const sv=await api('/api/sessions/'+SID,null,'GET','TEST-ONLY-ui');
    assert.equal(sv.revise.pins.length,2);
    assert.equal(sv.approvedRevision,null,'tasarım turu onay değildir');
    // Ajan çalışırken: "Reddedildi" değil; eski sürüm görünür; kod kapısı kapalı.
    await until(`$('ab-title').textContent.includes('Ajan tasarımı güncelliyor') && $('ab-detail').textContent.includes('Bu sırada kod yazılmaz')`);
    // Notlar gönderilince "gönderilmemiş not" uyarısı kendiliğinden kalkar (eskiden kırmızı uyarı kalıyordu).
    assert.doesNotMatch(await ev(`uiNote`),/gönderilmemiş/);
    assert.equal(await ev(`$('ab-note').hidden`),true);
    assert.equal(await ev(`$('save-note').classList.contains('bad')`),false);
    assert.equal(await ev(`$('studio-strip').hidden || !$('studio-strip').textContent.includes('Ajan tasarımı güncelliyor')`),true,'tek durum alanı: aynı bilgi şeritte tekrar edilmez');
    assert.equal(await ev(`$('project-state').textContent`),'Ajan tasarımı güncelliyor');
    assert.equal(await ev(`[...document.querySelectorAll('body *')].filter(n=>n.children.length===0&&n.tagName!=='SCRIPT'&&n.textContent.includes('Reddedildi')).map(n=>n.id+':'+n.textContent).join(' | ')`),'');
    assert.equal(await ev(`$('approve').disabled`),true);
    assert.equal(await ev(`document.querySelectorAll('#sent-list .note-item').length`),2);
    assert.equal(await ev(`draftNotes(currentSession()).length`),0);

    // 5) Ajan (test sürücüsü) yeni sürüm gönderir -> doğrulama listesi.
    await api('/api/plan',{session_id:SID,summary:'TEST VERİSİ — stüdyo',cwd:proje,items,prototype:proto('#1e3a8a','Sade ekranlar tasarlıyorum')});
    await until(`!currentSession().revise && document.querySelectorAll('#verify-list .note-item').length===2`,20000);
    await until(`$('verify-title').textContent==='v2 hazır — 2 notun karşılığı' && $('studio-strip').textContent.includes('v2 hazır')`,30000);
    await click('#verify-list li:nth-child(1) .note-actions button');
    await until(`document.querySelector('#verify-list li:nth-child(1) .note-state').textContent==='Oldu ✓'`);
    await click('#verify-list li:nth-child(2) .note-actions button:nth-child(2)');
    await until(`draftNotes(currentSession()).length===1`);
    assert.equal(await ev(`draftNotes(currentSession())[0].text`),'TEST ONLY: telefon alanı ekle','Tekrar iste notu sepete koyar');
    await click('#verify-list li:nth-child(2) .note-go');
    await until(`protoEntry(currentSession().id).page==='iletisim'`);

    // 6) Perde karşılaştırma: aynı boyutta üst üste; kaydırıcı; Boşluk basılı = önceki.
    await click('#design-pages button[data-page="ana-sayfa"]');
    await until(`protoEntry(currentSession().id).page==='ana-sayfa' && `+ready,60000);
    await click('#verify-compare');
    await until(`!$('cmp-bar').hidden && !$('cmp-old').hidden && $('cmp-old-image').complete && $('cmp-old-image').naturalWidth>0`,60000);
    assert.match(await ev(`$('cmp-old-image').getAttribute('src')`),new RegExp('/prototype/ana-sayfa\\.png\\?vp=1440x900&v='+v1));
    assert.equal(await ev(`$('cmp-old-image').naturalWidth===$('design-image').naturalWidth`),true,'aynı boyut');
    assert.deepEqual(await ev(`[$('cmp-label-l').textContent,$('cmp-label-r').textContent]`),['◀ v1 (önceki)','v2 (yeni) ▶']);
    assert.equal(await ev(`$('cmp-line').hidden`),false);
    assert.equal(await ev(`document.querySelectorAll('#design-overlays .design-box').length`),0,'perdede parça kutuları yok');
    await ev(`$('cmp-range').value='30';$('cmp-range').dispatchEvent(new Event('input'));true`);
    assert.equal(await ev(`$('design-stage').style.getPropertyValue('--cmp')`),'30%');
    await ev(`document.activeElement.blur();true`);
    await send('Input.dispatchKeyEvent',{type:'keyDown',key:' ',code:'Space',windowsVirtualKeyCode:32});
    await until(`$('cmp-old').classList.contains('is-full')`);
    await send('Input.dispatchKeyEvent',{type:'keyUp',key:' ',code:'Space',windowsVirtualKeyCode:32});
    await until(`!$('cmp-old').classList.contains('is-full')`);
    await click('#design-compare');
    await until(`$('cmp-bar').hidden`);

    // 7) Notu sil, açık tıklamayla onayla (bu testteki tek onay).
    await click('#note-list li .danger-btn');
    await until(`draftNotes(currentSession()).length===0`);
    await click('#approve');
    await until(`currentSession().approvedRevision===currentSession().revision`,10000);
    assert.equal(await ev(`__req.filter(r=>r.u.endsWith('/approve')).length`),1);
    // Onaydan sonra onay düğmesi kaybolur, durum alanı onaylandığını söyler; not bırakma kapanır.
    await until(`$('approve').hidden && /^Onaylandı/.test($('ab-title').textContent)`);
    assert.equal(await ev(`$('note-mode').hidden && $('note-mode').getAttribute('aria-pressed')==='false'`),true);

    // 8) Sadakat: uygulama (CTA eksik) ↔ onaylanan tasarım.
    const page=(h)=>'<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>body{margin:0;font:17px system-ui}header{padding:22px 48px}h1{padding:40px 48px;font:400 52px Georgia,serif}</style></head><body>'+h+'</body></html>';
    fs.writeFileSync(path.join(proje,'index.html'),page('<header><b>TEST ONLY Elif</b> Anasayfa · Bize yazın</header><h1>Sade ekranlar tasarlıyorum</h1><footer>© 2026 TEST ONLY</footer>'));
    fs.writeFileSync(path.join(proje,'iletisim.html'),page('<header><b>TEST ONLY Elif</b> Anasayfa · Bize yazın</header><form><input placeholder="Adın"><button type="button">Mesajı yolla</button></form><footer>© 2026 TEST ONLY</footer>'));
    await api('/api/event',{session_id:SID,type:'write_done',tool:'Write',file:path.join(proje,'index.html')});
    await until(`!$('studio-modes').hidden`);
    await click('#studio-mode-fidelity');
    await until(`!$('fid-box').hidden && document.querySelectorAll('#fid-list li>span').length>0 && /Teklif al/.test($('fid-list').textContent)`,90000);
    assert.deepEqual(await ev(`[...document.querySelectorAll('#fid-list li>span')].map(x=>x.textContent)`),['“Teklif al”']);
    assert.match(await ev(`$('fid-list').textContent`),/bağlantı · parça: Karşılama/);
    assert.match(await ev(`$('fid-help').textContent`),/Kontrol edilecek ipuçları.*puan değil/);
    assert.doesNotMatch(await ev(`$('studio-panel').textContent`),/%|puan:|skor/i,'sahte yüzde/puan yok');
    await until(`!$('cmp-old').hidden && $('cmp-old-image').naturalWidth>0 && $('design-image').naturalWidth>0`,60000);
    const approvedHash=(await api('/api/sessions/'+SID,null,'GET','TEST-ONLY-ui')).approvedPrototype.hash;
    assert.match(await ev(`$('design-image').getAttribute('src')`),/\/fidelity\/ana-sayfa\.png\?vp=1440x900/);
    assert.match(await ev(`$('cmp-old-image').getAttribute('src')`),new RegExp('&v='+approvedHash));
    assert.equal(await ev(`$('pin-layer').children.length`),0,'sadakatte not bırakılmaz');
    // Sadakatte perde düğmeleri "Önceki/Yeni" değil, neyin karşılaştırıldığını söyler.
    assert.deepEqual(await ev(`[$('cmp-mode-old').textContent,$('cmp-mode-new').textContent]`),['Onaylanan','Uygulama']);

    // 9) 390px: taşma yok; ekran görüntüsü.
    await send('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true});
    await wait(300);
    assert.equal(await ev(`document.documentElement.scrollWidth<=innerWidth`),true,'390px: yatay taşma yok');
    fs.writeFileSync(path.join(scratch,'studyo-390.png'),Buffer.from((await send('Page.captureScreenshot',{format:'png'})).data,'base64'));
    // Tek onay testin açık tıklamasıdır; kendiliğinden onay yok.
    const st=await api('/api/state',null,'GET','TEST-ONLY-ui');
    assert.equal(st.events.filter(e=>e.type==='decision_approved').length,1);
    assert.equal(st.events.filter(e=>e.type==='decision_auto_approved').length,0);
    assert.deepEqual(errors,[]);
    t.diagnostic('PASS pin->composer->basket, keyboard note, unsent-approve warning, single revise body, revising strip, v2 verify (ok/again), curtain+space, explicit approve, fidelity missing list, 390 no overflow');
  } finally {
    try{ws&&ws.close();}catch{}
    // Linux/macOS'ta tarayici yolu bir sarmalayici olabilir (/usr/bin/microsoft-edge): yalniz sarmalayiciyi oldurmek
    // asil tarayiciyi profil klasorune yazarken birakiyor, klasor silinemiyordu (CI: ENOTEMPTY). Surec grubu oldurulur.
    try{chrome&&chrome.kill();}catch{}
    if(chrome&&process.platform!=='win32'){try{process.kill(-chrome.pid,'SIGKILL');}catch{}}
    // CI'daki msedge SIGTERM'i yok sayabiliyor: acik kalan tarayici baglantilari sureci canli tutmasin.
    if(chrome&&chrome.exitCode===null&&chrome.signalCode===null){await wait(500);try{if(chrome.exitCode===null)chrome.kill('SIGKILL');}catch{}}
    await app.close();
    await wait(200);
    for(let i=0;i<60;i++){try{fs.rmSync(scratch,{recursive:true,force:true});break;}catch(e){if(i===59)throw e;await wait(100);}}
  }
});
