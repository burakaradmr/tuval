'use strict';
// Real browser + real service; disposable TEST ONLY sessions, never a live user approval.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawn} = require('node:child_process');
const staged = fs.existsSync(path.join(__dirname,'ui.html'));
const {createApp} = require(staged ? '../../../src/server' : '../server');
const uiPath = path.join(__dirname,staged ? 'ui.html' : '../ui.html');
// Varsayilan: gecici klasor. npm test izlenen PNG'leri degistirmesin; belge gorsellerini yenilemek icin
// TUVAL_UI_OUTPUT_DIR=cikti/gorsel/canli-onizleme ver.
const outputDir = process.env.TUVAL_UI_OUTPUT_DIR || (staged ? __dirname : fs.mkdtempSync(path.join(os.tmpdir(),'tuval-ui-shots-')));
fs.mkdirSync(outputDir,{recursive:true});
const edgePath = require(staged ? '../../../src/onizleme' : '../onizleme').browserPath();
const wait = ms => new Promise(r=>setTimeout(r,ms));
test('Chromium: draw, edit, conflict, explicit TEST ONLY approval, auth and offline', {skip:!edgePath,timeout:90000}, async t=>{
  const scratch=fs.mkdtempSync(path.join(os.tmpdir(),'tuval-ui-test-'));
  let captureCount=0, captureFailure=false, captureBlocked=null, captureElements=null, captureSizes=[];
  let previewPngBefore,previewPngLive;
  const fakeCapture=async({url,width,height})=>{
    captureCount++; captureSizes.push([width,height]);
    if(captureBlocked)await captureBlocked;
    if(captureFailure)throw Error('TEST ONLY application unavailable');
    return {png:captureCount===1?previewPngBefore:previewPngLive,width:800,height:600,title:'TEST ONLY · Kelime kartları '+captureCount,url,boxes:{card:{x:80,y:160,w:640,h:320,visible:true},word:{x:116,y:210,w:400,h:72,visible:true},hidden:{x:0,y:0,w:0,h:0,visible:false},missing:null},elements:captureElements||[]};
  };
  const app=createApp({dataDir:path.join(scratch,'data'),token:'TEST-ONLY-agent',uiToken:'TEST-ONLY-ui',previewCapture:fakeCapture});
  let edge,ws,closed=false;
  const pending=new Map();let seq=0;const errors=[];
  try {
    const port=await app.listen(0);const base='http://127.0.0.1:'+port;
    async function api(url,body,method='POST',token='TEST-ONLY-agent') {
      const r=await fetch(base+url,{method,headers:{'x-tuval-token':token,'content-type':'application/json'},body:body?JSON.stringify(body):undefined});
      assert.equal(r.ok,true,await r.clone().text());return r.json();
    }
    await api('/api/plan',{session_id:'TEST-ONLY-browser',summary:'TEST VERİSİ — gerçek kullanıcı onayı değildir',items:[
      {id:'screen',kind:'screen',shape:'screen',title:'TEST ekranı',text:'Test ekranı'},
      {id:'card',kind:'component',parent:'screen',shape:'card',title:'Kart',text:'Kart',files:['web/app.tsx','src/**','web/styles/card.css','tests/card.test.js','docs/plan.md','assets/cards.json']},
      {id:'word',kind:'component',parent:'card',shape:'heading',sample:'apple',state:'visible',title:'Kelime',text:'Kelimeyi göster'},
      {id:'meaning',kind:'component',parent:'card',shape:'text',sample:'elma',state:'hidden',title:'Anlam',text:'Anlamı gizle'},
      {id:'show',kind:'component',parent:'screen',shape:'button',sample:'Göster',title:'Göster',text:'Anlamı göster',links:[{to:'meaning',rel:'triggers'}]}
    ]});
    edge=spawn(edgePath,['--headless=new','--disable-gpu','--no-sandbox','--password-store=basic','--no-first-run','--no-default-browser-check','--remote-debugging-port=0','--user-data-dir='+path.join(scratch,'edge'),'about:blank'],{stdio:'ignore',windowsHide:true,detached:process.platform!=='win32'});
    edge.on('error',e=>console.log('Edge launch error:',e.code));
    let debugPort;
    for(let i=0;i<100;i++){try{debugPort=fs.readFileSync(path.join(scratch,'edge','DevToolsActivePort'),'utf8').split('\n')[0];break;}catch{await wait(100);}}
    assert(debugPort,'Edge debugging port unavailable');
    const target=await (await fetch('http://127.0.0.1:'+debugPort+'/json/new?about:blank',{method:'PUT'})).json();
    ws=new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve,reject)=>{ws.addEventListener('open',resolve,{once:true});ws.addEventListener('error',reject,{once:true});});
    ws.addEventListener('message',e=>{const m=JSON.parse(e.data);if(m.id){const p=pending.get(m.id);if(p){pending.delete(m.id);m.error?p.reject(new Error(m.error.message)):p.resolve(m.result);}}if(m.method==='Runtime.exceptionThrown')errors.push(m.params.exceptionDetails.text);
      // Serve only the staged UI to this test browser. The real service handles all APIs.
      if(m.method==='Fetch.requestPaused')send('Fetch.fulfillRequest',{requestId:m.params.requestId,responseCode:200,responseHeaders:[{name:'content-type',value:'text/html; charset=utf-8'}],body:Buffer.from(fs.readFileSync(uiPath,'utf8').replaceAll('__TOKEN__','cookie-auth')).toString('base64')}).catch(e=>errors.push(e.message));
    });
    const send=(method,params={},ms=8000)=>new Promise((resolve,reject)=>{const id=++seq;const timeout=setTimeout(()=>{pending.delete(id);reject(Error('CDP timeout: '+method))},ms);pending.set(id,{resolve:r=>{clearTimeout(timeout);resolve(r)},reject:e=>{clearTimeout(timeout);reject(e)}});ws.send(JSON.stringify({id,method,params}));});
    async function ev(expression){const r=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true}).catch(e=>{e.message+=' ['+String(expression).replace(/\s+/g,' ').slice(0,120)+']';throw e;});if(r.exceptionDetails)throw new Error(r.exceptionDetails.exception?.description||r.exceptionDetails.text);return r.result.value;}
    async function until(expr){for(let i=0;i<100;i++){if(await ev(expr))return;await wait(50);}throw new Error('Timeout '+expr);}
    // Gercek fare olayi gercek koordinata gider; once hedef o noktada gercekten tiklanabilir olmali (iki kare sonra
    // olculur). Aksi halde yeni goruntu yuklenirken gizli kutular (is-loading) ya da arada yeniden cizilen panel
    // tiklamayi baska ogeye dusuruyordu (PR #16 sonrasi macOS CI: 376 ve 423. satirlar). Hic tiklanabilir olmazsa
    // test acik hatayla duser; elementFromPoint null donerse (bazi Windows CI ortamlari) eski davranis korunur.
    async function click(selector){let pt;for(let i=0;i<100;i++){pt=await ev(`(async()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw Error('Missing target');e.scrollIntoView({block:'center'});await Promise.race([new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))),new Promise(r=>setTimeout(r,200))]);const r=e.getBoundingClientRect();const x=r.x+r.width/2,y=r.y+r.height/2;const h=document.elementFromPoint(x,y);return {x,y,ok:!h||h===e||e.contains(h),hit:h?h.tagName+'#'+h.id+'.'+h.className:null};})()`);if(pt.ok)break;await wait(50);}if(!pt.ok)throw new Error('Hedef tiklanabilir degil: '+selector+' ustunde '+pt.hit);pt={x:pt.x,y:pt.y};await send('Input.dispatchMouseEvent',{type:'mousePressed',...pt,button:'left',clickCount:1});await send('Input.dispatchMouseEvent',{type:'mouseReleased',...pt,button:'left',clickCount:1});}
    // Yeni baslatilan tarayicinin ilk komutlari, urunun soguk baslatma butcesiyle ayni (20 sn) sureyi alir: macOS CI'da
    // 40 tekrardan birinde Fetch.enable 8 sn'yi asti (tani kosusu 46975665983). Sonraki tum komutlar 8 sn sinirinda.
    await send('Runtime.enable',{},20000);await send('Page.enable',{},20000);
    await send('Fetch.enable',{patterns:[{urlPattern:base+'/',resourceType:'Document',requestStage:'Request'}]},20000);
    // Make deterministic TEST ONLY PNGs in this disposable browser, then return to the real UI.
    // fakeCapture returns pixels and measured boxes; it never launches Edge or visits a user application.
    await send('Emulation.setDeviceMetricsOverride',{width:800,height:600,deviceScaleFactor:1,mobile:false});
    const fixture='<!doctype html><meta charset="utf-8"><title>TEST ONLY fixture</title><style>*{box-sizing:border-box}body{margin:0;background:#f3f4ee;color:#223c30;font:18px "Segoe UI",sans-serif}header{padding:24px 40px;border-bottom:1px solid #d1d9ce;display:flex;justify-content:space-between}main{padding:24px 80px}h1{font-size:26px;margin:0}small{font-size:13px;color:#596b5d}.card{position:absolute;left:80px;top:160px;width:640px;height:320px;border-radius:14px;background:white;padding:32px 36px}.word{font-size:48px;font-weight:600;line-height:72px;margin:0}.meaning{font-size:18px;color:#5b685e;margin-top:24px}button{background:#35634c;color:white;border:0;border-radius:6px;padding:12px 26px;font:16px "Segoe UI";margin-top:30px}footer{position:absolute;bottom:24px;left:80px;font-size:13px;color:#596b5d}</style><header><strong>kelime</strong><small>TEST ONLY · Örnek uygulama</small></header><main><h1>Bugünkü kelimeler</h1><small>İngilizce · Günlük tekrar</small></main><article class="card"><small>01 / 12 · İsim</small><h2 class="word">apple</h2><p class="meaning">Anlamını hatırlıyor musun?</p><button>Anlamı göster</button></article><footer>Bu görüntü test verisidir; kullanıcının uygulaması değildir.</footer>';
    await send('Page.navigate',{url:'data:text/html;charset=utf-8,'+encodeURIComponent(fixture)});
    await until('document.querySelector(".word")?.textContent==="apple"');
    previewPngBefore=Buffer.from((await send('Page.captureScreenshot',{format:'png'})).data,'base64');
    await ev('document.querySelector(".meaning").textContent="elma · Güncel uygulama görüntüsü"');
    previewPngLive=Buffer.from((await send('Page.captureScreenshot',{format:'png'})).data,'base64');
    await send('Emulation.setDeviceMetricsOverride',{width:1440,height:1000,deviceScaleFactor:1,mobile:false});
    await send('Page.navigate',{url:app.getSetupUrl()});
    await until(`document.querySelectorAll('.wire-hit').length===5`);
    assert.equal(await ev('location.pathname'),'/');
    // Ana eylem okunur olmali: tanimsiz tasarim degiskeni (--color-on-light) yuzunden "Onayla ve devam et" acik temada
    // seffaf zemin + beyaz yazi ile GORUNMEZDI (Sprint 6, gercek ekranda bulundu). Iki temada hesaplanan renk + WCAG AA.
    for (const scheme of ['light','dark']) {
      await send('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:scheme}]});
      const c=await ev(`(()=>{const lum=s=>{const m=s.match(/[\\d.]+/g).map(Number);if(m.length>3&&m[3]<1)return null;return m.slice(0,3).map(v=>{v/=255;return v<=.03928?v/12.92:((v+.055)/1.055)**2.4}).reduce((a,v,i)=>a+v*[.2126,.7152,.0722][i],0)};
        const b=document.getElementById('approve'),cs=getComputedStyle(b),bg=lum(cs.backgroundColor),fg=lum(cs.color);
        const accent=getComputedStyle(document.documentElement).getPropertyValue('--accent').trim();
        return {bg:cs.backgroundColor,fg:cs.color,accent,ratio:bg==null||fg==null?0:(Math.max(bg,fg)+.05)/(Math.min(bg,fg)+.05)}})()`);
      assert.ok(c.accent,`${scheme}: --accent tanimli olmali (${JSON.stringify(c)})`);
      assert.ok(c.ratio>=4.5,`${scheme}: "Onayla ve devam et" okunur olmali, kontrast ${c.ratio.toFixed(2)} (${c.bg} / ${c.fg})`);
    }
    await send('Emulation.setEmulatedMedia',{features:[]});
    assert.equal(await ev("document.cookie.includes('tuval_ui=')"),false,'HttpOnly cookie hidden from JavaScript');
    assert.match(await ev("sessionStorage.getItem('tuval_ui')||''"),/^[0-9a-f]{64}$/,'onay sirri yalniz bu kokenin sessionStorage\'inda');
    assert.equal(await ev('TOKEN'),'cookie-auth','public marker is not a credential');
    // Stop polling to make deliberate server races deterministic.
    await ev('loopGen++;clearTimeout(pollTimer)');
    // Legacy plans and empty sessions must still render after removing the old center.
    await ev(`savedUiState=state;state={sessions:[{id:'LEGACY-TEST',revision:1,phase:'awaiting_approval',decisions:[{id:'legacy',targetId:'legacy',kind:'component',title:'Eski plan',text:'Çizim verisi olmayan davranış',version:1}]}],events:[]};selectedSession='LEGACY-TEST';selectedTarget='legacy';renderAll()`);
    assert.equal(await ev(`$('wire-canvas').textContent.includes('Çizim verisi olmayan davranış') && $('decision-files').textContent==='Dosya kapsamı belirtilmedi'`),true);
    await ev(`state={sessions:[],events:[]};selectedSession=null;selectedTarget=null;renderAll()`);
    assert.equal(await ev(`!$('center-empty').hidden && $('inspector-body').hidden && $('approve').disabled`),true);
    await ev(`state=savedUiState;selectedSession='TEST-ONLY-browser';selectedTarget='screen';renderAll()`);
    assert.equal(await ev(`document.querySelector('[data-wire-target="card"]>.wire-hit .file-scope').textContent.includes('assets/cards.json')`),true);
    assert.equal(await ev(`document.querySelector('[data-wire-target="card"]>.wire-hit .file-scope').children.length`),6);
    // Parça parça onay: klavyeyle (Space) işaretleyince liste yeniden çizilir ama odak aynı kutuda kalmalı.
    assert.equal(await ev(`!$('parca-panel').hidden`),true);
    await ev(`(()=>{const c=document.querySelector('#parca-list input:not([disabled])');if(!c)throw Error('parca checkbox yok');window.__parcaKey=c.dataset.focusKey;c.focus();})()`);
    await send('Input.dispatchKeyEvent',{type:'keyDown',key:' ',code:'Space',text:' ',windowsVirtualKeyCode:32});
    await send('Input.dispatchKeyEvent',{type:'keyUp',key:' ',code:'Space',windowsVirtualKeyCode:32});
    await until(`document.querySelector('#parca-list input[data-focus-key="'+window.__parcaKey+'"]')?.checked===true`);
    assert.equal(await ev(`document.activeElement===document.querySelector('#parca-list input[data-focus-key="'+window.__parcaKey+'"]')`),true,'odak yeniden çizimden sonra checkbox üzerinde kalır');
    assert.equal(await ev(`$('inspector').getAttribute('tabindex')`),'-1');
    await click('.wire-hit[data-target="card"]');
    assert.equal(await ev(`$('decision-files').textContent.includes('web/app.tsx') && $('decision-files').textContent.includes('assets/cards.json')`),true);
    await click('.wire-hit[data-target="word"]');
    assert.equal(await ev(`$('wire-canvas').textContent.includes('Dosya kapsamı belirtilmedi')`),false);
    assert.equal(await ev(`$('decision-files').textContent`),'Dosya kapsamı belirtilmedi');
    assert.equal(await ev(`!!document.querySelector('[data-wire-target="card"] [data-wire-target="word"]')`),true);
    assert.equal(await ev(`document.querySelector('[data-wire-target="meaning"]').classList.contains('is-hidden')`),true);
    assert.equal(await ev(`$('plan-links').textContent.includes('tetikler')`),true);
    await click('#plan-links [data-target="meaning"]');
    assert.equal(await ev('selectedTarget'),'meaning');
    await click('.wire-hit[data-target="word"]');
    await until(`!!document.querySelector('.quick-actions')`);
    await click('[data-focus-key="quick-edit:word"]');
    assert.equal(await ev(`document.activeElement===$('decision-text')`),true);
    await ev(`$('decision-text').value='TEST ONLY düzenlenmiş davranış';$('decision-text').dispatchEvent(new Event('input'))`);
    assert.equal(await ev(`$('approve').textContent`),'Değişiklikleri kaydet ve incele');
    await click('#save');await until('!busy');
    assert.equal(await ev(`currentDecision().text`),'TEST ONLY düzenlenmiş davranış');
    await click('.wire-hit[data-target="word"]');await click('.quick-state[data-focus-key$=":hidden"]');await until('!busy');
    assert.equal(await ev(`effectiveState(currentDecision())`),'hidden');
    // Cift basis geri almaz (Burak testi): secili 'Gizli'ye tekrar basmak durumu degistirmez.
    const v0=await ev(`currentDecision().version`);await click('.quick-state[data-focus-key$=":hidden"]');await until('!busy');
    assert.equal(await ev(`effectiveState(currentDecision())`),'hidden');assert.equal(await ev(`currentDecision().version`),v0);
    assert.equal((await api('/api/state',null,'GET')).events.filter(e=>e.type==='decision_approved').length,0);
    t.diagnostic('PASS hierarchy/sample/state; word click -> editor; text/state PUT; no automatic approval');
    await ev(`$('decision-text').value='TEST ONLY local conflict';$('decision-text').dispatchEvent(new Event('input'))`);
    const d=await ev('JSON.parse(JSON.stringify(currentDecision()))');
    await api('/api/decisions/'+d.id,{text:'TEST ONLY concurrent server edit',baseVersion:d.version,actor:'test'},'PUT','TEST-ONLY-ui');
    await click('#save');await until('!busy');
    assert.equal(await ev(`!$('conflict-box').hidden && $('approve').disabled && $('save').disabled`),true);
    assert.equal(await ev(`$('decision-text').value`),'TEST ONLY local conflict');
    await click('#load-server');assert.equal(await ev(`$('decision-text').value`),'TEST ONLY concurrent server edit');
    t.diagnostic('PASS real 409, draft preserved, explicit server reload');
    // Explicitly marked test fixture only; this is not Burak's approval.
    await click('#approve');await until('!busy');
    const approved=await api('/api/state',null,'GET');
    assert.equal(approved.events.filter(e=>e.type==='decision_approved').length,1);
    assert.equal(approved.sessions[0].id,'TEST-ONLY-browser');
    // Reject opens an inline composer and preserves existing approval until submit.
    await click('.wire-hit[data-target="card"]');await click('#reject');
    assert.equal((await api('/api/state',null,'GET')).sessions[0].phase,'approved_undelivered');
    assert.equal(await ev(`document.activeElement===$('reject-reason') && !$('reject-panel').hidden && $('approve').disabled`),true);
    assert.equal(await ev(`getComputedStyle($('reject-reason')).outlineWidth`),'3px');
    assert.equal(await ev(`$('save-note').getAttribute('aria-live')`),'polite');
    await send('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
    await send('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
    assert.equal(await ev(`$('reject-panel').hidden && document.activeElement===$('reject')`),true);
    await click('#reject');
    await ev(`$('reject-reason').value='x'.repeat(510);$('reject-reason').dispatchEvent(new Event('input'))`);
    assert.equal(await ev(`$('reject-reason').value.length`),500);
    assert.equal(await ev(`$('reject-count').textContent`),'500 / 500');
    await click('#reject-cancel');
    assert.equal(await ev(`$('reject-panel').hidden`),true);
    // A real stale revision returns 409; the note survives and no automatic retry occurs.
    await click('#reject');
    await ev(`$('reject-reason').value='Arama kutusu ekle, test sayfasını çıkar.';$('reject-reason').dispatchEvent(new Event('input'))`);
    const card=await ev('JSON.parse(JSON.stringify(currentDecision()))');
    await api('/api/decisions/'+card.id,{text:'Kartın güncel davranışı',baseVersion:card.version,actor:'test'},'PUT','TEST-ONLY-ui');
    await click('#reject-send');await until('!busy');
    assert.equal(await ev(`$('reject-reason').value`),'Arama kutusu ekle, test sayfasını çıkar.');
    assert.equal(await ev(`$('reject-send').disabled && !$('reject').disabled`),true);
    assert.equal((await api('/api/state',null,'GET')).events.filter(e=>e.type==='decision_rejected').length,0);
    await click('#reject');
    // Rendered screenshots: staged UI, real disposable service, labelled TEST ONLY data.
    async function shot(name,full=false) {
      await ev('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
      let opts={format:'png',captureBeyondViewport:full};
      if(full){const m=await send('Page.getLayoutMetrics');opts.clip={x:0,y:0,width:m.cssContentSize.width,height:m.cssContentSize.height,scale:1};}
      const img=await send('Page.captureScreenshot',opts);
      fs.writeFileSync(path.join(outputDir,name),Buffer.from(img.data,'base64'));
    }
    await ev(`quickTarget=null;renderAll();$('theme').value='light';$('theme').dispatchEvent(new Event('change'));$('reject-reason').focus()`);
    await shot('desktop-light.png');
    await ev(`$('theme').value='dark';$('theme').dispatchEvent(new Event('change'))`);
    await shot('desktop-dark.png');
    await send('Emulation.setDeviceMetricsOverride',{width:375,height:900,deviceScaleFactor:1,mobile:false});
    await ev(`$('theme').value='light';$('theme').dispatchEvent(new Event('change'));window.scrollTo(0,0)`);
    assert.equal(await ev('document.documentElement.scrollWidth<=innerWidth'),true);
    await shot('mobile-375-full.png',true);
    await ev(`$('wire-canvas').scrollIntoView({block:'start'})`);await shot('mobile-375-canvas.png');
    await ev(`$('reject-panel').scrollIntoView({block:'center'});$('reject-reason').focus()`);await shot('mobile-375-note.png');
    await ev(`$('theme').value='dark';$('theme').dispatchEvent(new Event('change'))`);await shot('mobile-375-dark.png');
    // XSS payload is text in both surfaces, with no injected HTML nodes.
    await ev(`currentDecision().draw.files=['<img src=x onerror=alert(1)>'];wireSig='';renderAll()`);
    assert.equal(await ev(`$('decision-files').querySelector('img')===null && $('decision-files').textContent.includes('<img')`),true);
    const reason='Bir de arama kutusu ekle; <img src=x onerror=alert(1)> metin olarak kalsın.';
    await ev(`$('reject-reason').value=${JSON.stringify(reason)};$('reject-reason').dispatchEvent(new Event('input'))`);
    await send('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter',windowsVirtualKeyCode:13,modifiers:2});
    await send('Input.dispatchKeyEvent',{type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13,modifiers:2});
    await until('!busy && currentSession().phase==="rejected"');
    assert.equal((await api('/api/state',null,'GET')).sessions[0].phase,'rejected');
    assert.equal(app.model().sessions['TEST-ONLY-browser'].rejectReason,reason);
    assert.equal(await ev(`$('rejection-receipt').textContent`),"Notun Claude'a iletildi: "+reason);
    assert.equal(await ev(`$('rejection-receipt').querySelector('img')===null`),true);
    assert.equal(await ev(`$('verified').textContent`),'Henüz doğrulama kaydı yok'); // Sprint 3: teknik ek yalniz gelistirici kipinde
    // Reload: the note comes back from the server (sessionView.rejectReason), not from local storage.
    // Page.reload CDP istegi eski belge acikken donebilir: once gercek yeni
    // document'a gecildigini kanitla, sonra ret notunun cizilmesini bekle.
    await ev('window.__tuvalBeforeReload = true');
    await send('Page.reload');
    await until(`!window.__tuvalBeforeReload && typeof currentSession==='function' && currentSession()?.phase==="rejected" && $('rejection-receipt').textContent===${JSON.stringify("Notun Claude'a iletildi: "+reason)}`);
    await ev('loopGen++;clearTimeout(pollTimer)');
    assert.equal(await ev(`$('rejection-receipt').textContent`),"Notun Claude'a iletildi: "+reason);
    t.diagnostic('PASS inline composer, Escape/focus, cancel, 500 cap, real rejection 409, Ctrl+Enter, stored reason, XSS text, reload limitation, 375px and both themes; screenshots saved');
    // Empty-note rejection remains accepted against a separate disposable session.
    await api('/api/plan',{session_id:'TEST-ONLY-empty',items:[{id:'empty',kind:'component',shape:'text',title:'Boş not testi',text:'Test'}]});
    await ev(`refresh()`);await ev(`selectSession('TEST-ONLY-empty')`);await click('#reject');await click('#reject-send');await until('!busy && currentSession().phase==="rejected"');
    assert.equal(app.model().sessions['TEST-ONLY-empty'].rejectReason,'');
    assert.equal(await ev(`$('rejection-receipt').textContent`),'Plan not eklenmeden geri gönderildi.');
    await ev(`selectSession('TEST-ONLY-browser')`);
    t.diagnostic('PASS explicit synthetic approval and rejection; no real user approval claimed');
    await send('Emulation.setDeviceMetricsOverride',{width:320,height:900,deviceScaleFactor:1,mobile:false});
    await click('.wire-hit[data-target="word"]');
    assert.equal(await ev('document.documentElement.scrollWidth<=innerWidth'),true);
    await ev(`$('theme').value='dark';$('theme').dispatchEvent(new Event('change'))`);
    assert.equal(await ev(`document.documentElement.dataset.theme`),'dark');
    t.diagnostic('PASS 320px quick actions and dark theme');
    // Live preview integration: real service/cookie/APIs, synthetic application pixels.
    await send('Emulation.setDeviceMetricsOverride',{width:1440,height:1000,deviceScaleFactor:1,mobile:false});
    await ev(`$('theme').value='light';$('theme').dispatchEvent(new Event('change'))`);
    await api('/api/plan',{session_id:'TEST-ONLY-preview',summary:'Canlı önizleme · TEST ONLY',preview_url:'http://localhost:5173/',items:[
      {id:'card',kind:'component',title:'Kelime kartı',text:'Kartı göster',selector:'.card'},
      {id:'word',kind:'component',title:'Kelime',text:'Kelimeyi göster',selector:'.word'},
      {id:'hidden',kind:'component',title:'İpucu',text:'İpucunu gizle',selector:'.hidden'},
      {id:'missing',kind:'component',title:'Arama',text:'Aramayı göster',selector:'.missing'},
      {id:'new',kind:'component',title:'Yeni kelime ekle',text:'Yeni giriş alanı'}
    ]});
    await ev(`refresh();`);await ev(`selectSession('TEST-ONLY-preview')`);
    await until(`view==='live' && document.querySelectorAll('.preview-box').length===3 && $('preview-image').complete && $('preview-image').naturalWidth===800 && !$('preview-stage').classList.contains('is-loading') && getComputedStyle($('preview-overlays')).visibility!=='hidden'`);
    assert.equal(await ev(`$('view-live').getAttribute('aria-pressed')`),'true');
    assert.equal(await ev(`$('draft-notice').hidden && $('canvas-caption').hidden`),true);
    const beforeSrc=await ev(`$('preview-image').getAttribute('src')`);
    assert.match(beforeSrc,/\/live\.png\?t=/);
    // Sprint 3: gelistirici kipi kapaliyken teknik ifade gizli; yerine gercek tarayici + cihaz boyutu.
    assert.equal(await ev(`$('preview-status').textContent.includes("model token'ı harcanmadı")`),false);
    assert.equal(await ev(`$('preview-status').textContent.includes('Gerçek tarayıcı görüntüsü') && $('preview-status').textContent.includes('×')`),true);
    assert.equal(await ev(`document.querySelector('.preview-box[data-target="hidden"]').getAttribute('aria-label').includes('gizli')`),true);
    assert.equal(await ev(`$('preview-not-found').textContent`),'Arama');
    assert.equal(await ev(`$('preview-new').textContent`),'Yeni kelime ekle');
    await click('.preview-box[data-target="word"]');
    const clickDebug = await ev(`(()=>{const e=document.querySelector('.preview-box[data-target="word"]');const r=e.getBoundingClientRect();const top=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);return {selectedTarget,behavior:$('behavior-title').textContent,hit:top?.outerHTML?.slice(0,200),rect:{x:r.x,y:r.y,w:r.width,h:r.height},scrollY,view}})()`);
    t.diagnostic('Preview click diagnostic (synthetic UI): '+JSON.stringify(clickDebug));
    assert.equal(await ev(`selectedTarget==='word' && $('behavior-title').textContent==='Kelime'`),true);
    // Keyboard activation uses the native button behavior.
    await ev(`document.querySelector('.preview-box[data-target="hidden"]').focus()`);
    assert.equal(await ev(`document.activeElement.dataset.target`),'hidden');
    await send('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter',text:'\r',unmodifiedText:'\r',windowsVirtualKeyCode:13});
    await send('Input.dispatchKeyEvent',{type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
    assert.equal(await ev(`selectedTarget`),'hidden');
    await click('#preview-not-found button');assert.equal(await ev('selectedTarget'),'missing');
    await click('#preview-new button');assert.equal(await ev('selectedTarget'),'new');
    await click('.preview-box[data-target="word"]');
    await ev(`$('decision-text').value='Kelimeyi daha büyük göster';$('decision-text').dispatchEvent(new Event('input'))`);
    assert.equal(await ev(`document.querySelector('.preview-box[data-target="word"]').classList.contains('is-changed')`),true);
    await click('#save');await until('!busy');
    await click('.preview-box[data-target="card"]');
    assert.equal(await ev(`document.querySelector('.preview-box[data-target="word"]').classList.contains('is-changed')`),true);
    await send('Emulation.setDeviceMetricsOverride',{width:1440,height:1280,deviceScaleFactor:1,mobile:false});
    await ev(`$('center-canvas').scrollTop=0;window.scrollTo(0,0)`);
    await shot('canli-desktop.png');
    await click('#preview-before');await until(`$('preview-image').complete && !$('preview-stage').classList.contains('is-loading')`);
    assert.match(await ev(`$('preview-image').getAttribute('src')`),/\/before\.png\?t=/);
    const fixedBefore=await ev(`$('preview-image').getAttribute('src')`);
    await click('#preview-now');await until(`!$('preview-stage').classList.contains('is-loading')`);
    // Count actual PNG requests: metadata polling and selection must not redownload pixels.
    let pngRequests=0,metaRequests=0;
    const networkListener=e=>{const m=JSON.parse(e.data);if(m.method==='Network.requestWillBeSent'){const u=m.params.request.url;if(/\/preview\/(live|before)\.png/.test(u))pngRequests++;if(/\/preview$/.test(u))metaRequests++;}};
    ws.addEventListener('message',networkListener);await send('Network.enable');
    await ev(`refreshPreview(currentSession(),true)`);await click('.preview-box[data-target="word"]');
    await ev(`refreshPreview(currentSession(),true)`);assert.equal(pngRequests,0);
    let releaseCapture; captureBlocked=new Promise(resolve=>{releaseCapture=resolve;});
    await click('#preview-refresh');await wait(100);await ev(`refreshPreview(currentSession(),true)`);
    assert.equal(await ev(`$('preview-status').textContent.endsWith('boyutunda görüntü alınıyor…') && $('preview-refresh').disabled`),true);
    releaseCapture();captureBlocked=null;
    await ev(`restartPolling()`);
    await until(`$('preview-image').getAttribute('src')!==${JSON.stringify(beforeSrc)} && !$('preview-stage').classList.contains('is-loading')`);
    const pollsStart=metaRequests;await wait(4400);
    assert(metaRequests-pollsStart>=2,'metadata is polled every ~2 seconds');
    await ev('loopGen++;clearTimeout(pollTimer)');
    assert.equal(pngRequests,1,'one new PNG per new capture timestamp');
    const preWriteSrc=await ev(`$('preview-image').getAttribute('src')`);
    await api('/api/event',{session_id:'TEST-ONLY-preview',type:'write_done',tool:'Write',file:'TEST-ONLY-card.html'});
    await ev(`restartPolling()`);
    await until(`$('preview-image').getAttribute('src')!==${JSON.stringify(preWriteSrc)} && !$('preview-stage').classList.contains('is-loading')`);
    await ev('loopGen++;clearTimeout(pollTimer)');
    assert.equal(pngRequests,2,'write_done automatically updates the live PNG');
    await click('#preview-before');await until(`!$('preview-stage').classList.contains('is-loading')`);
    assert.equal(await ev(`$('preview-image').getAttribute('src')`),fixedBefore,'before snapshot remains unchanged');
    await click('#preview-now');await until(`!$('preview-stage').classList.contains('is-loading')`);
    await send('Emulation.setDeviceMetricsOverride',{width:375,height:900,deviceScaleFactor:1,mobile:false});
    await ev(`$('live-preview').scrollIntoView({block:'start'})`);
    assert.equal(await ev(`document.documentElement.scrollWidth<=innerWidth`),true);
    assert.equal(await ev(`$('preview-image').getBoundingClientRect().width <= innerWidth && $('preview-image').getBoundingClientRect().width>0`),true);
    const geometry=await ev(`(()=>{const i=$('preview-image').getBoundingClientRect(),b=document.querySelector('.preview-box[data-target="word"]').getBoundingClientRect();return {offset:b.left-i.left,width:b.width,scale:i.width/800}})()`);
    assert(Math.abs(geometry.offset-116*geometry.scale)<1);
    assert(Math.abs(geometry.width-400*geometry.scale)<1);
    await shot('canli-mobile-375.png');await shot('canli-mobile-375-full.png',true);
    await ev(`$('theme').value='dark';$('theme').dispatchEvent(new Event('change'))`);await shot('canli-mobile-375-dark.png');
    captureFailure=true;
    await click('#preview-refresh');await wait(100);await ev(`refreshPreview(currentSession(),true)`);
    assert.equal(await ev(`!$('preview-error').hidden && $('preview-error').textContent.includes('çalıştığını kontrol')`),true);
    assert.equal(await ev(`!$('preview-stage').hidden`),true,'last good image survives capture failure');
    captureFailure=false;await click('#preview-refresh');await wait(100);await ev(`refreshPreview(currentSession(),true)`);
    await until(`$('preview-error').hidden`);
    // XSS text in the frame label and unmatched-item list stays inert.
    await ev(`currentSession().decisions.find(d=>d.targetId==='word').title='<img src=x onerror=alert(1)>';currentSession().decisions.find(d=>d.targetId==='missing').title='<svg onload=alert(1)>';renderAll()`);
    assert.equal(await ev(`$('preview-overlays').querySelector('img')===null && $('preview-not-found').querySelector('svg')===null`),true);
    await api('/api/plan',{session_id:'TEST-ONLY-bind',items:[{id:'bind',kind:'component',title:'Adres bağlama',text:'TEST ONLY'}]});
    await ev(`refresh()`);await ev(`selectSession('TEST-ONLY-bind')`);await until(`previewCache.get('TEST-ONLY-bind')?.meta`);
    assert.equal(await ev('view'),'draft');await click('#view-live');
    assert.equal(await ev(`!$('preview-connect').hidden`),true);
    await ev(`$('preview-url').value='https://example.com'`);await click('#preview-bind');
    // CDP tiklamasi eszamansiz: gonderim isleyicisi calismadan `!posting` hemen dogru olabiliyordu (CI'da
    // Windows'ta aralikli). Hatanin GORUNMESINI bekle; gorunmezse until zaman asimiyla test duser.
    await until(`!previewEntry(selectedSession).posting && !$('preview-error').hidden && $('preview-error').textContent.includes('yerel')`);
    assert.equal(await ev(`!$('preview-error').hidden && $('preview-error').textContent.includes('yerel')`),true,'400 error is visible');
    await ev(`refreshPreview(currentSession(),true)`);
    assert.equal(await ev(`!$('preview-error').hidden && $('preview-error').textContent.includes('yerel')`),true,'polling preserves address validation error');
    assert.equal(await ev(`$('preview-url').value`),'https://example.com','invalid address is retained for correction');
    await ev(`$('preview-url').value='http://localhost:5173/'`);await click('#preview-bind');await until(`!previewEntry(selectedSession).posting`);
    await wait(100);await ev(`refreshPreview(currentSession(),true)`);
    assert.equal(await ev(`$('preview-connect').hidden && previewEntry(selectedSession).meta.url==='http://localhost:5173/'`),true);
    // A late response from another session must not switch or repaint the selected session.
    await ev(`savedPreviewRequest=request;request=async(p,o)=>{if(p.includes('TEST-ONLY-preview/preview'))await new Promise(r=>setTimeout(r,150));return savedPreviewRequest(p,o)};delayedPreview=refreshPreview(state.sessions.find(s=>s.id==='TEST-ONLY-preview'),true);selectSession('TEST-ONLY-bind');`);
    await ev(`(async()=>{await delayedPreview;request=savedPreviewRequest})()`);
    assert.equal(await ev('selectedSession'),'TEST-ONLY-bind');
    assert.equal(await ev(`$('preview-image').getAttribute('src').includes('TEST-ONLY-bind')`),true);
    await ev(`selectSession('TEST-ONLY-preview')`);await until('view==="live"');
    // Sprint 3: gorsel karar studyosu - gercek kullanici etkilesimleri.
    // (a) Cihaz secimi gercek yakalama boyutunu degistirir; kararlar, surum ve onay durumu degismez.
    const kararOnce=await ev(`JSON.stringify(currentSession().decisions.map(d=>[d.id,d.version,d.text,d.status]))`);
    await until(`document.querySelectorAll('#cihaz-list button').length===5`);
    assert.deepEqual(JSON.parse(await ev(`JSON.stringify([...document.querySelectorAll('#cihaz-list button')].map(b=>b.textContent))`)),['Masaüstü','Dizüstü','Tablet','Mobil','Özel']);
    assert.equal(await ev(`document.querySelector('#cihaz-list button[aria-pressed="true"]').textContent`),'Dizüstü','varsayilan 1280x800');
    const sizesBefore=captureSizes.length;
    await click('#cihaz-list button[title^="Mobil"]');
    for(let i=0;i<100 && !captureSizes.slice(sizesBefore).some(([w,h])=>w===390&&h===844);i++) await wait(50);
    assert.ok(captureSizes.slice(sizesBefore).some(([w,h])=>w===390&&h===844),'yakalama 390x844 ile istenmeli: '+JSON.stringify(captureSizes.slice(sizesBefore)));
    await ev(`refreshPreview(currentSession(),true)`);
    await until(`$('preview-status').textContent.includes('Mobil 390×844') && document.querySelector('#cihaz-list button[aria-pressed="true"]').textContent==='Mobil'`);
    assert.equal(await ev(`JSON.stringify(currentSession().decisions.map(d=>[d.id,d.version,d.text,d.status]))`),kararOnce,'cihaz degistirmek kararlari degistirmez');
    // Ozel boyut: gecersiz deger reddedilir (istek gitmez), gecerli deger yakalamaya gider.
    await click('#cihaz-list button[aria-controls="cihaz-ozel"]');
    assert.equal(await ev(`!$('cihaz-ozel').hidden && document.activeElement===$('cihaz-w')`),true,'ozel boyut formu acilir, odak genislikte');
    const sizesOzel=captureSizes.length;
    await ev(`$('cihaz-w').value='200';$('cihaz-h').value='600';$('cihaz-ozel').requestSubmit()`);
    assert.equal(await ev(`$('cihaz-w').validity.rangeUnderflow`),true,'tarayici form dogrulamasi 320 altini reddeder');
    // Programatik cagri da ayni sinirlari uygular ve anlasilir Turkce hata gosterir.
    await ev(`cihazSec(200,600)`);await until(`$('preview-error').textContent.includes('320')`);
    await ev(`previewEntry(currentSession().id).actionError='';$('cihaz-w').value='1000';$('cihaz-h').value='700';$('cihaz-ozel').requestSubmit()`);
    for(let i=0;i<100 && !captureSizes.slice(sizesOzel).some(([w,h])=>w===1000&&h===700);i++) await wait(50);
    assert.ok(captureSizes.slice(sizesOzel).some(([w,h])=>w===1000&&h===700),'ozel boyut yakalamaya gitmeli');
    assert.ok(!captureSizes.slice(sizesOzel).some(([w])=>w===200),'gecersiz boyut sunucuya gitmemeli');
    await click('#cihaz-list button[title^="Dizüstü"]');
    for(let i=0;i<100 && captureSizes.at(-1)[0]!==1280;i++) await wait(50);
    // (b) Goruntu uzerindeki kutuya tiklamak karar panelini o bilesene baglar; panel ne oldugunu ve kararin yolunu gosterir.
    await ev(`refreshPreview(currentSession(),true)`);await until(`!!document.querySelector('.preview-box[data-target="word"]')`);
    // Dis kutu (card) :hover durumundayken ic bilesen (word) yigin sirasinda ustte kalmali; aksi halde imlec once
    // dis kutudan gecince ic bilesen tiklanamaz (Sprint 3'te yakalanan hata). Ekran koordinatina bagli
    // elementFromPoint Windows main CI'da ortama gore null donuyordu; dogrudan hesaplanan z-index karsilastirilir.
    await send('DOM.enable');await send('CSS.enable');
    const docNode=(await send('DOM.getDocument',{depth:1})).root.nodeId;
    const cardNode=(await send('DOM.querySelector',{nodeId:docNode,selector:'.preview-box[data-target="card"]'})).nodeId;
    await send('CSS.forcePseudoState',{nodeId:cardNode,forcedPseudoClasses:['hover']});
    const yigin=JSON.parse(await ev(`JSON.stringify((()=>{const z=(t)=>Number(getComputedStyle(document.querySelector('.preview-box[data-target="'+t+'"]')).zIndex);const r=document.querySelector('.preview-box[data-target="word"]').getBoundingClientRect();return {card:z('card'),word:z('word'),cardHover:document.querySelector('.preview-box[data-target="card"]').matches(':hover'),rect:[Math.round(r.left),Math.round(r.top),Math.round(r.width),Math.round(r.height)],vp:[innerWidth,innerHeight]};})())`));
    assert.ok(Number.isFinite(yigin.card)&&Number.isFinite(yigin.word),'z-index sayisal olmali: '+JSON.stringify(yigin));
    assert.ok(yigin.word>yigin.card,'dis kutu uzerine gelinse de ic bilesen ustte kalir: '+JSON.stringify(yigin));
    await send('CSS.forcePseudoState',{nodeId:cardNode,forcedPseudoClasses:[]});
    await click('.preview-box[data-target="word"]');
    assert.equal(await ev('selectedTarget'),'word');
    assert.equal(await ev(`$('behavior-title').textContent===currentDecision().title`),true);
    assert.ok((await ev(`$('parca-ozet').textContent`)).includes('dosya'),'parca ozeti: tur, dosya, baglanti');
    assert.equal(await ev(`$('karar-yol').children.length`),4);
    assert.equal(await ev(`$('karar-yol').children[1].querySelector('strong').textContent`),'Onay bekliyor');
    assert.match(await ev(`$('preview-legend').textContent`),/kaynak kodunu ajan, sen onayladıktan sonra yazar/);
    // (c) Gelistirici kipi: kapaliyken teknik ayrinti yok, acikken var.
    assert.equal(await ev(`$('desired').textContent.includes('(v') || $('preview-status').textContent.includes('model token')`),false);
    await ev(`applyDevMode(true);renderAll();renderInspector(currentSession());renderPreview(currentSession())`);
    assert.equal(await ev(`$('desired').textContent.includes('(v')`),true,'gelistirici kipi: surum gorunur: '+await ev(`$('desired').textContent`));
    assert.equal(await ev(`$('preview-status').textContent.includes('model token')`),true,'gelistirici kipi: teknik not gorunur: '+await ev(`$('preview-status').textContent`));
    await ev(`applyDevMode(false);renderAll()`);
    await click('#view-draft');await ev(`refreshPreview(currentSession(),true)`);assert.equal(await ev('view'),'draft','manual tab choice survives polling');
    ws.removeEventListener('message',networkListener);
    assert.equal((await api('/api/state',null,'GET')).events.filter(e=>e.session_id==='TEST-ONLY-preview' && /decision_(approved|rejected)/.test(e.type)).length,0);
    t.diagnostic('PASS live default and unbound draft default; overlay/list click and keyboard -> inspector; dirty/saved amber; before/now; busy/error/recovery; 400 and local address binding; actual ~2s metadata polling; unchanged PNG not redownloaded; stable before; delayed-session response; XSS text; 375px scaling/no overflow; screenshots use synthetic TEST ONLY application pixels');
    // Editable live canvas: click any visible element ("Çalış" inside .card) -> Yeni İstek Ekle -> POST /requests -> edit PUT -> DELETE.
    await send('Emulation.setDeviceMetricsOverride',{width:1440,height:1000,deviceScaleFactor:1,mobile:false});
    captureElements=[
      {sel:'.card',tag:'article',text:'Kelime kartı',x:80,y:160,w:640,h:320},
      {sel:'.word',tag:'h2',text:'apple',x:116,y:210,w:400,h:72},
      {sel:'button.study',tag:'button',text:'Çalış',x:116,y:360,w:140,h:44},
      {sel:'span.xss',tag:'span',text:'<img src=x onerror=alert(1)>',x:520,y:360,w:140,h:44}
    ];
    await api('/api/plan',{session_id:'TEST-ONLY-elements',summary:'Her tarafı düzenlenebilir canlı tuval',preview_url:'http://localhost:5173/',items:[
      {id:'card',kind:'component',title:'Kart kapsayıcı',text:'Kartı göster',selector:'.card'},
      {id:'word',kind:'component',title:'Kelime başlığı',text:'Kelimeyi göster',selector:'.word'}
    ]});
    await ev('refresh()');await ev(`selectSession('TEST-ONLY-elements')`);
    await until(`view==='live' && document.querySelectorAll('.preview-box.is-element').length===2 && $('preview-image').complete`);
    // Önce/şimdi yan yana + "İsteklerinin sonucu" paneli (ajan henüz yazmadı: iki görüntü aynı).
    assert.equal(await ev(`!$('sonuc-panel').hidden && /henüz yazmadı/.test($('sonuc-not').textContent)`),true);
    await click('#preview-both');
    assert.equal(await ev(`!$('preview-compare').hidden && $('preview-stage').hidden && document.querySelectorAll('#preview-compare img').length===2`),true);
    await click('#preview-now');
    assert.equal(await ev(`$('preview-compare').hidden && !$('preview-stage').hidden`),true);
    // XSS element label stays inert text in overlay.
    assert.equal(await ev(`$('preview-overlays').querySelector('img')===null`),true);
    // Nested inside .card (640x320): clicking button.study (140x44) hits button.study (smaller w*h) and opens Yeni İstek Ekle.
    await click('.preview-box.is-element[data-selector="button.study"]');
    assert.equal(await ev(`!$('request-panel').hidden && $('decision-editor').hidden`),true);
    assert.equal(await ev(`$('request-label').textContent==='Çalış' && $('request-selector').textContent==='button.study'`),true);
    await ev(`$('request-text').value='Çalış yazısı Öğren olsun, yeşil';$('request-text').dispatchEvent(new Event('input'))`);
    // Concurrent revision bump triggers 409; draft is preserved and not auto-retried.
    const wordDec=await ev(`state.sessions.find(s=>s.id==='TEST-ONLY-elements').decisions.find(d=>d.targetId==='word')`);
    await api('/api/decisions/'+wordDec.id,{text:'Kelimeyi büyük göster',baseVersion:wordDec.version,actor:'test'},'PUT','TEST-ONLY-ui');
    await click('#request-submit');await until('!busy');
    assert.equal(await ev(`!$('request-panel').hidden && $('request-text').value==='Çalış yazısı Öğren olsun, yeşil' && $('request-submit').disabled`),true);
    // Re-selecting the element refreshes expectedRevision while keeping the draft text, then submits cleanly.
    await click('.preview-box.is-element[data-selector="button.study"]');
    assert.equal(await ev(`$('request-text').value==='Çalış yazısı Öğren olsun, yeşil' && !$('request-submit').disabled`),true);
    await click('#request-submit');await until('!busy && $("request-panel").hidden');
    assert.equal(await ev(`currentDecision().origin==='user' && currentDecision().text==='Çalış yazısı Öğren olsun, yeşil'`),true);
    assert.equal(await ev(`!$('user-origin-badge').hidden && !$('remove-request').hidden`),true);
    assert.equal(await ev(`$('tree').textContent.includes('Senin isteğin')`),true);
    // User can also edit their own added request via PUT /api/decisions/:id.
    await ev(`$('decision-text').value='Çalış yazısı Öğren olsun, koyu yeşil';$('decision-text').dispatchEvent(new Event('input'))`);
    await click('#save');await until('!busy');
    assert.equal(await ev(`currentDecision().text`),'Çalış yazısı Öğren olsun, koyu yeşil');
    // User can withdraw their request via DELETE /api/decisions/:id ("İsteği kaldır").
    const userTargetId=await ev(`currentDecision().targetId`);
    await click('#remove-request');await until('!busy');
    assert.equal(await ev(`currentSession().decisions.some(d=>d.targetId===${JSON.stringify(userTargetId)})`),false);
    captureElements=null;
    t.diagnostic('PASS live elements map, nested smallest-area click -> Yeni İstek Ekle, 409 draft preservation, POST /requests, Senin isteğin badge, PUT edit, DELETE remove');
    await ev(`selectSession('TEST-ONLY-browser');setView('draft')`);
    await click('.wire-hit[data-target="word"]');

    await ev(`originalRequest=request;request=async()=>({res:{status:401,ok:false},data:{}});refresh()`);
    assert.equal(await ev(`!$('offline-banner').hidden && $('offline-title').textContent.includes('401') && $('approve').disabled`),true);
    await ev(`request=async()=>{const e=new Error('TEST timeout');e.name='AbortError';throw e};refresh()`);
    assert.equal(await ev(`lastErr.kind`),'timeout');
    await ev('request=originalRequest;refresh()');
    assert.equal(await ev('offline'),false);
    await app.close();closed=true;await ev('refresh()');
    assert.equal(await ev(`!$('offline-banner').hidden && $('approve').disabled && document.querySelector('.quick-state').disabled`),true);
    assert.deepEqual(errors,[]);
    t.diagnostic('PASS auth/timeout handling (injected), recovery and real service disconnect; no browser runtime errors');
  } finally {
    if(ws)ws.close();
    if(edge){try{const cp=require('node:child_process');cp.spawnSync('taskkill',['/PID',String(edge.pid),'/T','/F'],{windowsHide:true});cp.spawnSync('powershell',['-NoProfile','-NonInteractive','-Command',"Get-CimInstance Win32_Process -Filter \"Name='msedge.exe'\" | Where-Object { $_.CommandLine -like '*"+path.basename(scratch)+"*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"],{windowsHide:true,timeout:20000});}catch{}edge.kill();if(process.platform!=='win32'){try{process.kill(-edge.pid,'SIGKILL');}catch{}}await new Promise(resolve=>{if(edge.exitCode!==null)return resolve();edge.once('exit',resolve);setTimeout(resolve,3000);});}
    if(!closed)await app.close();
    // Remove only the exact disposable directory returned by mkdtemp, after containment check.
    assert.equal(path.dirname(scratch),os.tmpdir());assert(path.basename(scratch).startsWith('tuval-ui-test-'));
    for(let i=0;i<60;i++){try{fs.rmSync(scratch,{recursive:true,force:true});break;}catch{await wait(100);}}
    assert.equal(fs.existsSync(scratch),false,'test temporary files removed');
  }
});
