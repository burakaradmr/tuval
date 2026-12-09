'use strict';
// Tasarım görünümü: gerçek tarayıcıda arayüz + gerçek tarayıcıda (betik/dış ağ kapalı) çizilen prototip sayfaları.
// Yalnız TEST ONLY oturumları; hiçbir onay gönderilmez.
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

// Üç sayfalı TEST ONLY portfolyo: gezinme ve alt bilgi her sayfada aynı data-tuval ile (ortak parça).
const css='*{box-sizing:border-box}body{margin:0;background:#faf6ef;color:#1f1b16;font:17px/1.6 system-ui,sans-serif}.nav{display:flex;justify-content:space-between;padding:22px 48px;border-bottom:1px solid #e4dccf}.hero{padding:96px 48px;font:400 56px/1.1 Georgia,serif}form{margin:48px;padding:32px;background:#fff;border:1px solid #e4dccf;border-radius:18px;display:grid;gap:12px}input{padding:12px;border:1px solid #e4dccf;border-radius:10px}.grid{display:grid;grid-template-columns:repeat(3,1fr);gap:24px;padding:48px}.card{height:220px;border-radius:18px;background:linear-gradient(135deg,#c0532d,#e9a679)}.footer{background:#1f1b16;color:#fff;padding:40px 48px}@media(max-width:700px){.nav{padding:16px 20px}.hero{padding:40px 20px;font-size:36px}.grid{grid-template-columns:1fr;padding:20px}form{margin:20px}}';
const nav='<header class="nav" data-tuval="navbar"><b>TEST ONLY · Elif.</b><span>Ana Sayfa · Projeler · İletişim</span></header>';
const footer='<footer class="footer" data-tuval="footer">© 2026 TEST ONLY</footer>';
const prototype={css,pages:[
  {id:'ana-sayfa',title:'Ana Sayfa',html:nav+'<section class="hero" data-tuval="hero">İnsanların kullandığı ürünler tasarlıyorum.</section>'+footer},
  {id:'projeler',title:'Projeler',html:nav+'<section class="grid" data-tuval="projeler"><div class="card"></div><div class="card"></div><div class="card"></div></section>'+footer},
  {id:'iletisim',title:'İletişim',html:nav+'<form data-tuval="iletisim-formu"><input placeholder="Adın"><input placeholder="E-posta"><button type="button">Gönder</button></form>'+footer},
]};
const items=[
  {id:'navbar',kind:'component',title:'Üst gezinme',text:'Logo ve üç bağlantı.'},
  {id:'footer',kind:'component',title:'Alt bilgi',text:'Koyu zemin.'},
  {id:'hero',kind:'component',title:'Karşılama',text:'Büyük serif başlık.'},
  {id:'projeler',kind:'component',title:'Proje kartları',text:'Üç kart.'},
  {id:'iletisim-formu',kind:'component',title:'İletişim formu',text:'Ad, e-posta, gönder.'},
];

test('Tasarım görünümü: sayfa sekmeleri, kutuya tıklayınca karar seçimi, ortak parça sayfa sayısı (gerçek Chromium)', {skip:!browser,timeout:150000}, async t=>{
  const scratch=fs.mkdtempSync(path.join(os.tmpdir(),'tuval-ui-tasarim-'));
  const app=createApp({dataDir:path.join(scratch,'data'),token:'TEST-ONLY-agent',uiToken:'TEST-ONLY-ui'});
  let chrome,ws;const pending=new Map();let seq=0;const errors=[];
  try {
    const port=await app.listen(0);const base='http://127.0.0.1:'+port;
    async function api(url,body,method='POST',token='TEST-ONLY-agent'){
      const r=await fetch(base+url,{method,headers:{'x-tuval-token':token,'content-type':'application/json'},body:body?JSON.stringify(body):undefined});
      assert.equal(r.ok,true,await r.clone().text());return r.json();
    }
    await api('/api/plan',{session_id:'TEST-ONLY-tasarim',summary:'TEST VERİSİ — tasarım prototipi, gerçek kullanıcı onayı değildir',items,prototype});
    await api('/api/plan',{session_id:'TEST-ONLY-prototipsiz',summary:'TEST VERİSİ — prototipsiz',items:[{id:'kart',kind:'component',title:'Kart',text:'Kart'}]});
    chrome=spawn(browser,['--headless=new','--disable-gpu','--no-sandbox','--password-store=basic','--no-first-run','--no-default-browser-check','--remote-debugging-port=0','--user-data-dir='+path.join(scratch,'ui-browser'),'about:blank'],{stdio:'ignore',windowsHide:true,detached:process.platform!=='win32'});
    let debugPort;
    for(let i=0;i<100&&!debugPort;i++){try{debugPort=fs.readFileSync(path.join(scratch,'ui-browser','DevToolsActivePort'),'utf8').split('\n')[0];}catch{await wait(100);}}
    assert(debugPort,'browser debugging port unavailable');
    const target=await (await fetch('http://127.0.0.1:'+debugPort+'/json/new?about:blank',{method:'PUT'})).json();
    ws=new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve,reject)=>{ws.addEventListener('open',resolve,{once:true});ws.addEventListener('error',reject,{once:true});});
    ws.addEventListener('message',e=>{const m=JSON.parse(e.data);if(m.id){const p=pending.get(m.id);if(p){pending.delete(m.id);m.error?p.reject(new Error(m.error.message)):p.resolve(m.result);}}
      if(m.method==='Runtime.exceptionThrown')errors.push(m.params.exceptionDetails.exception?.description||m.params.exceptionDetails.text);
      // Sahnelenmiş (staged) arayüzü bu tarayıcıya sun; tüm API'leri gerçek servis karşılar.
      if(m.method==='Fetch.requestPaused')send('Fetch.fulfillRequest',{requestId:m.params.requestId,responseCode:200,responseHeaders:[{name:'content-type',value:'text/html; charset=utf-8'}],body:Buffer.from(fs.readFileSync(uiPath,'utf8').replaceAll('__TOKEN__','cookie-auth')).toString('base64')}).catch(e=>errors.push(e.message));
    });
    const send=(method,params={})=>new Promise((resolve,reject)=>{const id=++seq;const timeout=setTimeout(()=>{pending.delete(id);reject(Error('CDP timeout: '+method))},10000);pending.set(id,{resolve:r=>{clearTimeout(timeout);resolve(r)},reject:e=>{clearTimeout(timeout);reject(e)}});ws.send(JSON.stringify({id,method,params}));});
    async function ev(expression){const r=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)throw new Error(r.exceptionDetails.exception?.description||r.exceptionDetails.text);return r.result.value;}
    async function until(expr,ms=30000){const end=Date.now()+ms;for(;;){if(await ev(expr))return;if(Date.now()>end)throw new Error('Timeout '+expr);await wait(80);}}
    // Gerçek fare tıklaması: noktadaki en üstteki öğe hedef kutu olmalı (yığın sırası doğrulanır).
    async function click(selector){
      const pt=await ev(`(()=>{const e=document.querySelector(${JSON.stringify(selector)});if(!e)throw Error('Missing '+${JSON.stringify(selector)});const sc=e.closest('.design-scroll');if(sc){sc.scrollTop=Math.max(0,e.offsetTop-20);}e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect();const x=r.x+Math.min(r.width/2,40),y=r.y+Math.min(r.height/2,20);const top=document.elementFromPoint(x,y);if(top!==e&&!e.contains(top))throw Error('Covered '+${JSON.stringify(selector)}+' by '+(top&&top.outerHTML.slice(0,80)));return {x,y};})()`);
      await send('Input.dispatchMouseEvent',{type:'mousePressed',...pt,button:'left',clickCount:1});
      await send('Input.dispatchMouseEvent',{type:'mouseReleased',...pt,button:'left',clickCount:1});
    }
    const imageReady=`!$('design-stage').hidden && !$('design-stage').classList.contains('is-loading') && $('design-image').complete && $('design-image').naturalWidth>0`;
    await send('Runtime.enable');await send('Page.enable');
    await send('Fetch.enable',{patterns:[{urlPattern:base+'/',resourceType:'Document',requestStage:'Request'}]});
    await send('Emulation.setDeviceMetricsOverride',{width:1440,height:900,deviceScaleFactor:1,mobile:false});
    await send('Page.navigate',{url:app.getSetupUrl()});
    await until(`typeof state!=='undefined' && !!state && state.sessions.length===2`);
    await ev(`selectSession('TEST-ONLY-tasarim')`);
    // Prototip varsa varsayılan görünüm Tasarım; sekme ilk sırada ve basılı.
    await until(`view==='design' && !$('design-view').hidden`);
    assert.deepEqual(await ev(`[...document.querySelectorAll('.view-tabs button')].filter(b=>!b.hidden).map(b=>b.textContent)`),['Tasarım','Taslak','Uygulama','İlişkiler']);
    assert.equal(await ev(`$('view-design').getAttribute('aria-pressed')`),'true');
    assert.deepEqual(await ev(`[...document.querySelectorAll('#design-pages button')].map(b=>[b.textContent,b.getAttribute('aria-pressed')])`),[['Ana Sayfa','true'],['Projeler','false'],['İletişim','false']]);
    // Gerçek tarayıcı çizimi gelir: PNG + data-tuval kutuları.
    await until(imageReady+` && $('design-status').textContent.includes('henüz kod yazılmadı') && $('design-status').textContent.includes('gerçek tarayıcıda çizildi')`,60000);
    assert.match(await ev(`$('design-image').getAttribute('src')`),/\/api\/sessions\/TEST-ONLY-tasarim\/prototype\/ana-sayfa\.png\?vp=1440x900&t=/);
    assert.equal(await ev(`$('design-image').naturalWidth`),1440);
    // Prototip HTML'i arayüz kökeninde asla çalışmaz: iframe/srcdoc yok, yalnız PNG.
    assert.equal(await ev(`document.querySelectorAll('iframe,object,embed,[srcdoc]').length`),0);
    assert.deepEqual(await ev(`[...document.querySelectorAll('#design-overlays .design-box')].map(b=>b.dataset.target).sort()`),['footer','hero','navbar']);
    // Kutuya tıkla -> sağdaki karar paneli o parçaya geçer; ortak parça 3 sayfada.
    await click('#design-overlays .design-box[data-target="navbar"]');
    await until(`selectedTarget==='navbar'`);
    assert.equal(await ev(`$('behavior-title').textContent`),'Üst gezinme');
    assert.equal(await ev(`document.querySelector('.design-box[data-target="navbar"]').getAttribute('aria-pressed')`),'true');
    // Stüdyo: ortak parça bilgisi sahnenin üstünde kart değil; kutu etiketinde ve sağ panelde (parça detayı).
    await until(`$('decision-pages').textContent.includes('3 sayfada')`);
    assert.match(await ev(`$('decision-pages').textContent`),/Ortak parça\s*Bu parça 3 sayfada:/);
    assert.deepEqual(await ev(`[...document.querySelectorAll('#decision-pages .ds-pages button')].map(b=>b.textContent)`),['Ana Sayfa','Projeler','İletişim']);
    assert.equal(await ev(`$('design-shared').hidden`),true,'parça bu sayfadayken sahnenin üstünde ek kart yok');
    assert.match(await ev(`document.querySelector('.design-box[data-target="navbar"]>span').textContent`),/Ortak: 3 sayfa/);
    assert.equal(await ev(`[...document.querySelectorAll('#design-pages .pg-dot')].length`),3,'seçili parçanın bulunduğu her sayfa sekmesi işaretli');
    // Sayfa sekmesi değişimi: İletişim.
    await click('#design-pages button[data-page="iletisim"]');
    await until(`protoEntry('TEST-ONLY-tasarim').page==='iletisim' && `+imageReady);
    assert.equal(await ev(`document.querySelector('#design-pages button[data-page="iletisim"]').getAttribute('aria-pressed')`),'true');
    assert.equal(await ev(`document.querySelector('#design-pages button[data-page="ana-sayfa"]').getAttribute('aria-pressed')`),'false');
    assert.match(await ev(`$('design-image').getAttribute('src')`),/\/prototype\/iletisim\.png\?vp=1440x900/);
    assert.deepEqual(await ev(`[...document.querySelectorAll('#design-overlays .design-box')].map(b=>b.dataset.target).sort()`),['footer','iletisim-formu','navbar']);
    await click('#design-overlays .design-box[data-target="iletisim-formu"]');
    await until(`selectedTarget==='iletisim-formu'`);
    assert.equal(await ev(`$('behavior-title').textContent`),'İletişim formu');
    await until(`/yalnız 1 sayfada:\\s*İletişim/.test($('decision-pages').textContent)`);
    assert.equal(await ev(`$('decision-pages').textContent.includes('Ortak parça')`),false);
    // Soldan başka sayfadaki parça seçilirse: "bu sayfada yok" + o sayfaya geçiş.
    await click('.tree-button[data-target="hero"]');
    await until(`selectedTarget==='hero'`);
    assert.match(await ev(`$('design-shared').textContent`),/“Karşılama” bu sayfada \(İletişim\) yok/);
    await click('#design-shared .ds-pages button[data-page="ana-sayfa"]');
    await until(`protoEntry('TEST-ONLY-tasarim').page==='ana-sayfa' && `+imageReady);
    assert.equal(await ev(`document.querySelector('.design-box[data-target="hero"]').classList.contains('is-selected')`),true);
    // Kullanıcının değiştirdiği karar tasarımda farklı işaretli (yalnız kayıt; onay yok).
    await click('#design-overlays .design-box[data-target="hero"]');
    await ev(`$('decision-text').value='TEST ONLY: başlık daha kısa olsun';$('decision-text').dispatchEvent(new Event('input'))`);
    await click('#save');await until('!busy');
    await until(`document.querySelector('.design-box[data-target="hero"]')?.classList.contains('is-changed')`);
    assert.equal(await ev(`document.querySelector('.design-box[data-target="navbar"]').classList.contains('is-changed')`),false);
    // Klavye: kutu odaklanabilir, Enter ile seçilir.
    await ev(`document.querySelector('.design-box[data-target="footer"]').focus()`);
    await send('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter',text:'\r',windowsVirtualKeyCode:13});
    await send('Input.dispatchKeyEvent',{type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
    await until(`selectedTarget==='footer'`);
    assert.equal(await ev(`document.activeElement?.dataset?.target`),'footer','yeniden çizimden sonra odak aynı kutuda');
    // Taslak görünümü bozulmadı; kullanıcı tercihi korunur, Tasarım'a geri dönülür.
    await click('#view-draft');
    await until(`view==='draft' && !$('wire-canvas').hidden && $('design-view').hidden`);
    await click('#view-design');
    await until(`view==='design' && !$('design-view').hidden`);
    // Prototipsiz oturumda Tasarım sekmesi gizli.
    await ev(`selectSession('TEST-ONLY-prototipsiz')`);
    await until(`$('view-design').hidden && view!=='design'`);
    await ev(`selectSession('TEST-ONLY-tasarim')`);
    await until(`view==='design'`);
    // Mobil: 390px arayüzde Mobil cihaz; taşma yok, telefon çerçevesi.
    await send('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true});
    await click('#design-devices button[title^="Mobil"]');
    await until(`protoEntry('TEST-ONLY-tasarim').vpKey==='390x844' && !!protoMeta(currentSession()) && `+imageReady,60000);
    assert.match(await ev(`$('design-image').getAttribute('src')`),/vp=390x844/);
    assert.equal(await ev(`$('design-device').classList.contains('is-phone')`),true);
    assert.equal(await ev(`document.documentElement.scrollWidth<=innerWidth`),true,'390px: yatay taşma yok');
    await until(`$('decision-pages').textContent.includes('Bu parça 3 sayfada')`,30000);
    const shotPath=path.join(scratch,'tasarim-390.png');
    fs.writeFileSync(shotPath,Buffer.from((await send('Page.captureScreenshot',{format:'png'})).data,'base64'));
    // Hiçbir koşulda otomatik onay yok.
    const st=await api('/api/state',null,'GET','TEST-ONLY-ui');
    assert.equal(st.events.filter(e=>/approv/.test(e.type)).length,0);
    assert.deepEqual(errors,[]);
    t.diagnostic('PASS design default view, page tabs, real capture PNG+boxes, click->decision, shared 3 pages, missing-on-page jump, changed mark, keyboard, draft intact, no-prototype hidden, 390px phone; no approval');
  } finally {
    try{ws&&ws.close();}catch{}
    // Linux/macOS'ta tarayici yolu bir sarmalayici olabilir (/usr/bin/microsoft-edge): yalniz sarmalayiciyi oldurmek
    // asil tarayiciyi profil klasorune yazarken birakiyor, klasor silinemiyordu (CI: ENOTEMPTY). Surec grubu oldurulur.
    try{chrome&&chrome.kill();}catch{}
    if(chrome&&process.platform!=='win32'){try{process.kill(-chrome.pid,'SIGKILL');}catch{}}
    await app.close();
    await wait(200);
    for(let i=0;i<60;i++){try{fs.rmSync(scratch,{recursive:true,force:true});break;}catch(e){if(i===59)throw e;await wait(100);}}
  }
});
