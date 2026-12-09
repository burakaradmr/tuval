'use strict';
// Codex denetimi S9 bulgu 8: "Değişiklikleri kaydet ve incele" ile ayni dugmeye hizli ikinci tiklama,
// kaydedilen metni incelemeden onay vermemeli. Eski aciklama:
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

const SID='TEST-ONLY-s9-kilit';
const SUMMARY='TEST ONLY portfolyo — test sürücüsü';
const proto={
  css:'*{box-sizing:border-box}body{margin:0;background:#faf6ef;color:#1f1b16;font:17px/1.6 system-ui,sans-serif}.nav{display:flex;justify-content:space-between;padding:22px 48px}.hero{padding:80px 48px}.hero h1{font:400 52px/1.1 Georgia,serif;margin:0 0 20px}.cta{display:inline-block;background:#c2410c;color:#fff;padding:14px 26px;border-radius:999px}.footer{background:#1f1b16;color:#fff;padding:40px 48px}',
  pages:[{id:'ana-sayfa',title:'Ana Sayfa',path:'/index.html',html:'<header class="nav" data-tuval="navbar"><b>TEST ONLY</b><span>Anasayfa</span></header><section class="hero" data-tuval="hero"><h1>TEST ONLY başlık</h1><a class="cta">Teklif al</a></section><footer class="footer" data-tuval="footer">© TEST ONLY</footer>'}]};
const items=[
  {id:'navbar',kind:'component',title:'Üst gezinme',text:'Logo ve bağlantılar.'},
  {id:'hero',kind:'component',title:'Karşılama',text:'Başlık ve çağrı düğmesi.'},
  {id:'footer',kind:'component',title:'Alt bilgi',text:'Koyu zemin.'},
];

test('Codex S9-8: kaydet-ve-incele sonrasi hizli ikinci tiklama onay vermez; kisa sure sonra acik tiklama onaylar (gercek Chromium)', {skip:!browser,timeout:240000}, async t=>{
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

    await api('/api/plan',{session_id:SID,summary:SUMMARY,cwd:proje,items});
    await until(`!!currentSession() && currentSession().decisions.length===3 && !$('actionbar').hidden`);
    await ev(`window.__req=[];(()=>{const f=window.fetch;window.fetch=function(u,o){if(/\\/approve$/.test(String(u)))__req.push(String(u));return f.apply(this,arguments)}})();true`);
    // Karari duzenle (kaydetmeden): birincil dugme "Değişiklikleri kaydet ve incele" olur.
    const dec=await ev(`currentSession().decisions.find(x=>x.targetId==='hero').id`);
    await ev(`(()=>{const d=currentSession().decisions.find(x=>x.targetId==='hero');edits.set(d.id,{text:'TEST ONLY: yeni metin',baseVersion:d.version,dirty:true});renderAll();return true})()`);
    await until(`/kaydet/i.test($('approve').textContent) && !$('approve').disabled`);
    const pt=await ev(`(()=>{const e=$('approve');e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
    await mouse(pt);
    // Kayit biter bitmez (cift tiklamanin ikinci tiklamasi gibi) ayni noktaya tekrar tikla.
    await until(`!busy && !edits.get(${JSON.stringify(dec)})`,10000);
    // En kotu durum: dugme yer degistirse bile ikinci tiklama onu bulur (hizli ardisik tiklama/klavye).
    const pt2=await ev(`(()=>{const e=$('approve');const r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
    await mouse(pt2);
    await wait(600);
    assert.equal(await ev(`__req.length`),0,'kayittan hemen sonraki tiklama onay istegi gondermemeli');
    assert.equal(await ev(`currentSession().approvedRevision`),null);
    // Inceleme suresinden sonra acik tiklama onaylar.
    await until(`!$('approve').disabled && /Onayla/.test($('approve').textContent)`,8000);
    await mouse(await ev(`(()=>{const e=$('approve');e.scrollIntoView({block:'center'});const r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`));
    await until(`currentSession().approvedRevision===currentSession().revision`,10000);
    assert.equal(await ev(`__req.length`),1);
    assert.deepEqual(errors,[]);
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
