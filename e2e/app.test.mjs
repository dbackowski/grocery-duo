// Browser test of the PWA: builds the server, opens the app in headless Chrome through
// the DevTools protocol (no npm packages) and uses it the way a phone would.
// Claude is never called: the server runs without a key and AI answers are stubbed in the page.
//
//   node e2e/app.test.mjs     CHROME=… picks the browser, SHOTS=dir saves screenshots
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const dir = mkdtempSync(join(tmpdir(), 'grocery-duo-'));
const bin = join(dir, 'grocery-duo');
execFileSync('go', ['build', '-o', bin, '.'], { cwd: new URL('..', import.meta.url).pathname, stdio: 'inherit' });
const chromePath = process.env.CHROME || ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find(existsSync);
if (!chromePath) throw new Error('Chrome not found: set CHROME');

// The server; killed and started again to test offline use. Same database each time.
const start = () => spawn(bin, { env: { ...process.env, PORT: '18099', DB_PATH: join(dir, 'test.db'), ANTHROPIC_API_KEY: '' }, stdio: 'ignore' });
let srv = start();
for (let i = 0; i < 80; i++) { try { await fetch('http://localhost:18099/'); break; } catch { await sleep(250); } }
const ch = spawn(chromePath, ['--headless=new', '--remote-debugging-port=19333', `--user-data-dir=${join(dir, 'chrome')}`,
  '--no-first-run', '--window-size=400,850', ...(process.env.CI ? ['--no-sandbox'] : []), 'http://localhost:18099/'], { stdio: 'ignore' });

let fail=0;
try {
  let t; for(let i=0;i<60&&!t;i++){await sleep(250);try{t=(await(await fetch('http://127.0.0.1:19333/json')).json()).find(x=>x.type==='page'&&x.url.includes('18099'))}catch{}}
  if(!t) throw new Error('no chrome page');
  const ws=new WebSocket(t.webSocketDebuggerUrl); await new Promise(r=>ws.onopen=r);
  let id=0; const w={}; ws.onmessage=e=>{const m=JSON.parse(e.data); if(m.id) w[m.id](m)};
  const send=(method,params={})=>new Promise(r=>{w[++id]=r; ws.send(JSON.stringify({id,method,params}))});
  const ev=async x=>{const r=(await send('Runtime.evaluate',{expression:`(async()=>{${x}})()`,awaitPromise:true,returnByValue:true})).result; if(r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails.exception)); return r.result.value};
  const shot=async n=>process.env.SHOTS&&writeFileSync(join(process.env.SHOTS,n+'.png'),Buffer.from((await send('Page.captureScreenshot')).result.data,'base64'));
  const check=(n,got,want)=>{const ok=JSON.stringify(got)===JSON.stringify(want); if(!ok)fail++; console.log(ok?'ok  ':'FAIL',n,ok?'':JSON.stringify(got)+' want '+JSON.stringify(want))};
  const list=()=>ev(`return itemsOf(st.list).map(i=>(i.data.checked?'x ':'- ')+i.data.name)`);
  await send('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:2,mobile:true});
  await sleep(500);
  check('dictionary: unique, normalized',await ev(`const r=await (await fetch('/app.js')).text(); const b=r.slice(r.indexOf('const COMMON'),r.indexOf('}).flatMap')); const w=[...b.matchAll(/: (['\`])([^'\`]*)\\1/g)].flatMap(m=>m[2].split(',').map(x=>x.trim())); return {n:w.length>200&&w.length===COMMON.size, dup:w.filter((x,i)=>w.indexOf(x)!==i), odd:w.filter(x=>productOf(x)!==x)}`),{n:true,dup:[],odd:[]});
  await ev(`window.common=[...COMMON]; COMMON.clear()`); // the checks below are about products it does not know
  await ev(`await enter('/api/households',{name:'Dom'}); newList('Zakupy'); addNames(['mleko 1 l','mąka','jaja 10 szt.','masło']); const j=itemsOf(st.list).find(i=>i.data.name==='jaja 10 szt.'); needItem(j.id,'jaja 10 szt.'); put('item',j.id,{...st.records[j.id].data,checked:true}); await new Promise(r=>setTimeout(r,500))`);
  check('start',await list(),['- mleko 1 l','- mąka','x jaja 10 szt.','- masło']);
  await ev(`const real=fetch; window.fetch=async(u,o)=>{ if(u!=='/api/recipe') return real(u,o);
    window.sent=JSON.parse(o.body); const id=n=>sent.existing.find(e=>e.name===n).id;
    return new Response(JSON.stringify({title:'Naleśniki',items:[
     {name:'mleko 200 ml',product:'mleko',amount:'200 ml',staple:false,existing_id:id('mleko 1 l')},
     {name:'jajka 3 szt.',product:'jajka',amount:'3 szt.',staple:false,existing_id:id('jaja 10 szt.')},
     {name:'mąka 500 g',product:'mąka',amount:'500 g',staple:false},
     {name:'masło 50 g',product:'masło',amount:'50 g',staple:false,existing_id:id('masło')},
     {name:'masło klarowane 20 g',product:'masło klarowane',amount:'20 g',staple:false,existing_id:id('masło')},
     {name:'cukier wanilinowy',product:'cukier wanilinowy',amount:'',staple:false},
     {name:'sól',product:'sól',amount:'',staple:true}]}))}; await importRecipe({url:'http://x'})`);
  check('existing sent',await ev(`return sent.existing.map(e=>e.name)`),['mleko 1 l','mąka','jaja 10 szt.','masło']);
  const pick=(n,v)=>ev(`const s=document.querySelectorAll('#confirm-items li')[${n}].querySelector('select'); s.value='${v}'; s.dispatchEvent(new Event('change',{bubbles:true})); return s.closest('li').querySelector('input').value`);
  check('merge name',await pick(0,'update'),'mleko 1,2 l');
  check('buy again name',await pick(1,'update'),'jajka 3 szt.');
  check('local match merge',await pick(2,'update'),'mąka 500 g');
  await pick(2,'add'); await pick(2,'update'); await pick(3,'skip');
  await shot('confirm');
  const ids=await ev(`return itemsOf(st.list).map(i=>i.id)`);
  await ev(`document.querySelector('#confirm button[value=add]').click(); await new Promise(r=>setTimeout(r,500))`);
  check('after recipe',await list(),['- mleko 1,2 l','- mąka 500 g','- jajka 3 szt.','- masło','- masło klarowane 20 g','- cukier wanilinowy']);
  check('same records',(await ev(`return itemsOf(st.list).map(i=>i.id)`)).slice(0,4),ids);
  const type=t=>ev(`const f=document.querySelector('#add'); f.elements.product.value='${t}'; f.requestSubmit(); await new Promise(r=>setTimeout(r,100)); return document.querySelector('#confirm').open`);
  check('typing new: no dialog',await type('chleb'),false);
  check('typing dup: dialog',await type('Chleb 2 szt.'),true);
  check('typed merge',await pick(0,'update'),'chleb 2 szt.');
  await pick(0,'add');
  await ev(`document.querySelector('#confirm button[value=add]').click(); await new Promise(r=>setTimeout(r,300))`);
  check('added separately',(await list()).slice(-2),['- chleb','- Chleb 2 szt.']);
  check('cancel leaves list',await (async()=>{const a=await list(); await type('masło 1 kg'); await pick(0,'update'); await ev(`document.querySelector('#confirm button[value=cancel]').click(); await new Promise(r=>setTimeout(r,300))`); return JSON.stringify(a)===JSON.stringify(await list())})(),true);
  const shown=()=>ev(`return [...document.querySelectorAll('#items li')].map(l=>(l.classList.contains('done')?'x ':'- ')+l.querySelector('.name').textContent)`);
  await ev(`for(const i of itemsOf(st.list)) put('item',i.id,i.data,true); addNames('zupa,łosoś,lody,śmietana,ser,Ananas,ćwikła,cebula'.split(',')); for(const i of itemsOf(st.list).filter(i=>['zupa','ser'].includes(i.data.name))) put('item',i.id,{...i.data,checked:true}); await new Promise(r=>setTimeout(r,300))`);
  check('polish order, done last',await shown(),['- Ananas','- cebula','- ćwikła','- lody','- łosoś','- śmietana','x ser','x zupa']);
  await ev(`addNames(Array.from({length:30},(_,n)=>'produkt '+String.fromCharCode(97+n%26)+n)); await new Promise(r=>setTimeout(r,2500)); scrollTo(0,0)`);
  check('old highlight gone',await ev(`render(); return document.querySelectorAll('#items li[style]').length`),0);
  const look=n=>ev(`const l=[...document.querySelectorAll('#items li')].find(l=>l.querySelector('.name').textContent==='${n}'), r=l.getBoundingClientRect(), h=document.querySelector('header').getBoundingClientRect(); return {visible:r.top>=h.bottom&&r.bottom<=innerHeight, header:h.top>=0, lit:getComputedStyle(l).animationName, others:document.querySelectorAll('#items li[style]').length, focus:document.activeElement.name}`);
  const good={visible:true,header:true,lit:'flash',others:1,focus:'product'};
  await type('szynka'); check('added low: on screen, lit',await look('szynka'),good);
  await sleep(500); check('survives sync redraw',await look('szynka'),good);
  await shot('flash');
  await sleep(2000); await type('agrest'); check('added high: on screen, lit',await look('agrest'),good);
  await sleep(2100);
  await ev(`editItem(itemsOf(st.list).find(i=>i.data.name==='agrest')); document.querySelector('#edit input').value='żurek'; document.querySelector('#edit button[value=save]').click(); await new Promise(r=>setTimeout(r,200))`);
  { const l=await look('żurek'); check('renamed: on screen, lit',[l.visible,l.lit],[true,'flash']); }
  await ev(`newList('Święta'); newList('Apteka'); newList('Łazienka')`);
  check('lists sorted, current kept',await ev(`const s=document.querySelector('#lists'); return [[...s.options].map(o=>o.text),s.selectedOptions[0].text]`),[['Apteka','Łazienka','Święta','Zakupy'],'Łazienka']);
  const view=()=>ev(`return [...document.querySelectorAll('#items li')].map(l=>l.matches('.dept')?'# '+l.textContent:(l.classList.contains('done')?'x ':'- ')+l.querySelector('.name').textContent)`);
  const wait=ms=>ev(`await new Promise(r=>setTimeout(r,${ms}))`);
  await ev(`st.list=live('list').find(l=>l.data.name==='Apteka').id; addNames(['baton','apap'])`); await wait(300);
  check('no key: plain list',await view(),['- apap','- baton']);
  check('no key: gives up',await ev(`return noAI`),true);
  await ev(`for(const i of live('item')) put('item',i.id,i.data,true); const real=fetch; window.calls=[]; window.delay=600; window.fail=false;
    const D={mleko:'nabial','masło':'nabial','jabłka':'warzywa',chleb:'pieczywo','sól':'przyprawy',baton:'inne','łosoś':'mieso',kawa:'sypkie'};
    window.fetch=async(u,o)=>{ if(u!=='/api/departments') return real(u,o); const {names}=JSON.parse(o.body); calls.push(names); await new Promise(r=>setTimeout(r,delay));
      if(fail) return new Response('x',{status:502});
      return new Response(JSON.stringify({departments:Object.fromEntries(names.filter(n=>D[n]).map(n=>[n,D[n]]))}))}; noAI=false`);
  await ev(`addNames(['mleko 1 l','baton','jabłka 2 kg','masło','sól','chleb'])`);
  await wait(250);
  await ev(`const i=itemsOf(st.list).find(i=>i.data.name==='sól'); put('item',i.id,{...i.data,checked:true})`); // ticked while Claude thinks
  await wait(1500);
  check('grouped, done last',await view(),['# 🥦 Warzywa i owoce','- jabłka 2 kg','# 🥖 Pieczywo','- chleb','# 🥛 Nabiał i jajka','- masło','- mleko 1 l','# 📦 Inne','- baton','# Kupione','x sól']);
  check('no repeated questions',await ev(`return calls.flat().sort().join()`),['baton','chleb','jabłka','masło','mleko','sól'].sort().join());
  await type('łosoś'); await wait(1000);
  check('new item lit in its department',await ev(`const l=[...document.querySelectorAll('#items li')].find(l=>l.textContent.includes('łosoś')); return [l.previousElementSibling.textContent,getComputedStyle(l).animationName]`),['🥩 Mięso, wędliny i ryby','flash']);
  let n=await ev(`return calls.length`);
  const edit=(from,name,dept)=>ev(`editItem(itemsOf(st.list).find(i=>i.data.name==='${from}')); const f=document.querySelector('#edit form'); const was=f.elements.dept.value; if('${name}')f.elements.product.value='${name}'; if('${dept}')f.elements.dept.value='${dept}'; document.querySelector('#edit button[value=save]').click(); await new Promise(r=>setTimeout(r,300)); return was`);
  check('dialog shows department',await edit('baton','','chemia'),'inne');
  await ev(`const i=itemsOf(st.list).find(i=>i.data.name==='baton'); put('item',i.id,i.data,true); addNames(['Baton 3 szt.'])`); await wait(900);
  check('manual choice remembered, no call',[await ev(`return deptOf(productOf(itemsOf(st.list).find(i=>i.data.name==='Baton 3 szt.').data.name))`),await ev(`return calls.length`)],['chemia',n]);
  await edit('chleb','kawa',''); await wait(900);
  check('rename finds its own department',await ev(`return deptOf('kawa')`),'sypkie');
  await ev(`fail=true; addNames(['cynamon'])`); await wait(1000); n=await ev(`return calls.length`); await wait(1500);
  check('failure does not loop',await ev(`return calls.length`),n);
  await ev(`fail=false; await sync()`); await wait(900); n=await ev(`return calls.length`); await ev(`await sync()`); await wait(900);
  check('unknown asked once after success',await ev(`return calls.length`),n);
  await ev(`addNames(['x'.repeat(300)+' 🥑','🥑'.repeat(80)])`); await wait(1200);
  await ev(`const i=itemsOf(st.list).find(i=>i.data.name.startsWith('🥑')); put('dept',deptId(productOf(i.data.name)),{dept:'warzywa'})`); await wait(500);
  check('long names sync',await ev(`return [online,Object.keys(st.pending).length]`),[true,0]);
  await ev(`for(const i of itemsOf(st.list).filter(i=>i.data.name.length>99)) put('item',i.id,i.data,true); document.activeElement.blur(); scrollTo(0,0)`); await wait(2300);
  await shot('depts');
  await ev(`editItem(itemsOf(st.list).find(i=>i.data.name==='łosoś'))`); await wait(200);
  await shot('edit');
  // No server at all: reopen the app from the cache, add products, then come back online.
  await ev(`document.querySelector('#edit').close(); for(const i of live('item')) put('item',i.id,i.data,true)`); await wait(500);
  srv.kill(); await sleep(300); await send('Page.reload'); await sleep(1500);
  await type('Mleko 2 l, jaja 10 szt., ziemniaki, masło orzechowe, płyn do naczyń, topinambur'); await wait(300);
  check('offline: grouped at once',await view(),['# 🥦 Warzywa i owoce','- ziemniaki','# 🥛 Nabiał i jajka','- jaja 10 szt.','- Mleko 2 l','# 🥫 Konserwy, sosy, przyprawy','- masło orzechowe','# 🧴 Chemia i higiena','- płyn do naczyń','# 📦 Inne','- topinambur']);
  check('offline: says so',await ev(`return document.querySelector('#status').textContent`),'Offline — niewysłane zmiany: 6');
  await ev(`const real=fetch; window.calls=[]; window.fetch=async(u,o)=>{ if(u!=='/api/departments') return real(u,o); calls.push(...JSON.parse(o.body).names); return new Response(JSON.stringify({departments:{topinambur:'warzywa'}}))}`);
  srv=start(); await sleep(700); await ev(`await sync()`); await wait(1000);
  check('back online: only the unknown one asked',await ev(`return calls`),['topinambur']);
  check('back online: moved',(await view()).slice(0,3),['# 🥦 Warzywa i owoce','- topinambur','- ziemniaki']);
  // suggestions
  const typing=t=>ev(`const i=document.querySelector('#add').elements.product; i.value='${t}'; i.dispatchEvent(new Event('input',{bubbles:true})); return [...document.querySelectorAll('#suggest button')].map(b=>b.textContent)`);
  await ev(`const add=n=>{for(let k=0;k<n[1];k++){const id=crypto.randomUUID(); put('item',id,{list_id:st.list,name:n[0],checked:false,added:1}); put('item',id,st.records[id].data,true)}}; [['Mleko Łaciate 1 l',5],['mleczko kokosowe',1],['żwirek dla kota',1]].forEach(add)`);
  { const g=await typing('ml'); check('suggest: history first, no amount',[g[0],g.length<=6,g.includes('mleko')],['Mleko Łaciate',true,true]); }
  check('suggest: no accents',(await typing('zwir')),['żwirek dla kota']);
  check('suggest: later word, after comma',(await typing('chleb, kota')).includes('żwirek dla kota'),true);
  check('suggest: one letter, nothing',await typing('m'),[]);
  await ev(`const add=n=>{const id=crypto.randomUUID(); put('item',id,{list_id:st.list,name:n,checked:false,added:1}); put('item',id,st.records[id].data,true)};
    ['mleko masło chleb','mleko masło chleb','Mleko 2 l i chleb','maslo, topinambur, chleb','chleb na zakwasie','ser feta','ser mozzarella','ser mozzarella'].forEach(add)`);
  { const g=await typing('ch'); check('suggest: one product each',[g.filter(n=>/mleko|masło|maslo/i.test(n)),g.includes('chleb'),g.includes('chleb na zakwasie')],[[],true,true]); }
  check('suggest: not by the first word either',(await typing('mle')).filter(n=>n.includes('chleb')),[]);
  { const h=await typing('ser'); check('suggest: a pair once it repeats',[h.includes('ser mozzarella'),h.includes('ser feta')],[true,false]); }
  check('dictionary: single products',await ev(`const known=new Set([...COMMON.keys()].map(plain)); return [...COMMON.keys()].filter(n=>partsOf(n,known)>1)`),[]);
  await typing('chleb,  zwir'); await ev(`document.querySelector('#suggest button').click()`);
  check('suggest: fills in',await ev(`return [document.querySelector('#add').elements.product.value,document.activeElement.name,document.querySelector('#suggest').hidden]`),['chleb, żwirek dla kota ','product',true]);
  await typing('mle'); await ev(`scrollTo(0,0)`); await sleep(200);
  check('suggest: nothing sticks out',await ev(`const s=document.querySelector('#suggest'); return [document.documentElement.scrollWidth,document.querySelector('#add').getBoundingClientRect().right<=390,s.getBoundingClientRect().right<=390]`),[390,true,true]);
  await shot('suggest');
  // undo
  const names=()=>ev(`return itemsOf(st.list).map(i=>(i.data.checked?'x ':'- ')+i.data.name).sort()`);
  const undoClick=()=>ev(`document.querySelector('#toast button').click(); await new Promise(r=>setTimeout(r,300))`);
  await typing(''); await ev(`for(const i of itemsOf(st.list).slice(0,3)) put('item',i.id,{...i.data,checked:true})`);
  let was=await names(); await ev(`document.querySelector('#clear').click()`); await sleep(300);
  check('clear: removed + toast',[(await names()).length,await ev(`return document.querySelector('#toast span').textContent`)],[was.length-3,'Usunięto kupione (3)']);
  await shot('undo');
  await undoClick(); check('clear: undone',[await names(),await ev(`return document.querySelector('#toast').hidden`)],[was,true]);
  await ev(`editItem(itemsOf(st.list)[4]); document.querySelector('#edit button[value=delete]').click(); await new Promise(r=>setTimeout(r,300))`);
  check('delete item',(await names()).length,was.length-1); await undoClick(); check('delete item: undone',await names(),was);
  const lid=await ev(`return st.list`);
  await ev(`window.confirm=()=>true; document.querySelector('#delete-list').click(); await new Promise(r=>setTimeout(r,300))`);
  check('delete list',await ev(`return st.list!=='${lid}'`),true); await undoClick(); check('delete list: undone and open',[await ev(`return st.list`),await names()],[lid,was]);
  // shop mode
  await ev(`window.L=[]; Object.defineProperty(navigator,'wakeLock',{configurable:true,value:{request:async()=>{ if(window.deny) throw new DOMException('x','NotAllowedError'); const l={off:false,release:async()=>{l.off=true}}; L.push(l); return l}}})`);
  const shop=()=>ev(`document.querySelector('#shop').click(); await new Promise(r=>setTimeout(r,100)); return [document.querySelector('#shop').getAttribute('aria-pressed'),L.map(l=>l.off),document.querySelector('#toast button').hidden]`);
  check('shop on',await shop(),['true',[false],true]);
  await ev(`document.dispatchEvent(new Event('visibilitychange')); await new Promise(r=>setTimeout(r,100))`);
  check('shop: retaken on return',await ev(`return L.map(l=>l.off)`),[true,false]);
  check('shop off',await shop(),['false',[true,true],true]);
  await ev(`window.deny=true`); check('shop refused',(await shop())[0],'false');
  check('shop button shown',await ev(`return !document.querySelector('#shop').hidden`),true);
  // more than 500 changes waiting
  srv.kill(); await sleep(300); await ev(`const t=Date.now(); for(let i=0;i<1203;i++){const id=crypto.randomUUID(); st.records[id]=st.pending[id]={id,kind:'item',data:{list_id:'x',name:'n'+i,checked:true,added:i},deleted:false,updated_at:t}} save(); await sync()`);
  check('1203 changes wait',await ev(`return [online,Object.keys(st.pending).length]`),[false,1203]);
  srv=start(); await sleep(700); await ev(`await sync()`); await wait(1500);
  check('sent in batches',await ev(`const r=await fetch('/api/sync',{method:'POST',body:JSON.stringify({since:0,changes:[]})}); return [online,Object.keys(st.pending).length,(await r.json()).changes.filter(c=>c.data.list_id==='x').length]`),[true,0,1203]);
  // adding up amounts
  check('totals',await ev(`return [['1 szt','1 szt'],['1','2 szt.'],['1 l','200 ml'],['500 g','0,5 kg'],['20 dag','100 g'],['1 kg','2 szklanki'],['1 łyżka','2 łyżeczki'],['1 łyżka','2 łyżki'],['2 ząbki','4 ząbki'],['1/2 szklanki','1 1/2 szklanki'],['1½ szklanki','½ szklanki'],['2-3 szt.','1 szt.'],['1 l + 200 ml','300 ml'],['1 kg + 2 szklanki','1 szklanka'],['1 puszka (400 g)','1 puszka'],['1 200 g','1 g'],['0 g','0 g'],['1 główka','1 główka'],['1 KG','1 kg'],['1 opak.','1 op.'],['1.5 l','1 l']].map(a=>total(...a))`),
    ['2 szt.','3 szt.','1,2 l','1 kg','300 g',null,null,'3 łyżki','6 ząbków','2 szklanki','2 szklanki','4 szt.','1,5 l',null,null,null,null,'2 główki','2 kg','2 opakowania','2,5 l']);
  await ev(`for(const i of live('item')) put('item',i.id,i.data,true); st.list=live('list')[0].id; ['papryka 1 szt','mąka 1 kg','mąka 2 szklanki','masło','bazylia','jajka 10 szt.','sól 1 kg','mleko 1 l'].forEach(addItem); const j=itemsOf(st.list).find(i=>i.data.name==='jajka 10 szt.'); put('item',j.id,{...j.data,checked:true}); await new Promise(r=>setTimeout(r,300));
    const x=n=>itemsOf(st.list).find(i=>i.data.name===n).id, it=(product,amount,on,staple=false)=>({name:(product+' '+amount).trim(),product,amount,staple,existing_id:on&&x(on)});
    confirmItems([it('papryka','1 szt.','papryka 1 szt'),it('mąka','1 szklanka','mąka 1 kg'),it('masło','200 g','masło'),it('bazylia','','bazylia'),it('jajka','3 szt.','jajka 10 szt.'),it('sól','5 g','sól 1 kg',true),it('mleko','2 szklanki','mleko 1 l'),it('cukier','100 g'),it('pieprz','',null,true)],'Test')`);
  check('defaults',await ev(`return [...document.querySelectorAll('#confirm-items li')].map(l=>{const s=l.querySelector('select'), i=l.querySelector('input:not([type=checkbox])'); return s?[s.selectedOptions[0].text,i.value,i.disabled,s.options.length]:[l.querySelector('[type=checkbox]').checked,i.value]})`),
    [['Zwiększ ilość','papryka 2 szt.',false,3],['Zwiększ ilość','mąka 3 szklanki',false,3],['Dopisz ilość','masło 200 g',false,3],['Pomiń','bazylia',true,2],['Kup znowu','jajka 3 szt.',false,3],['Pomiń','sól 5 g',true,3],['Dodaj osobno','mleko 2 szklanki',false,2],[true,'cukier 100 g'],[false,'pieprz']]);
  await shot('confirm2');
  await ev(`document.querySelector('#confirm button[value=add]').click()`); await sleep(500);
  check('defaults accepted',await names(),['bazylia','cukier 100 g','jajka 3 szt.','masło 200 g','mleko 1 l','mleko 2 szklanki','mąka 1 kg','mąka 3 szklanki','papryka 2 szt.','sól 1 kg'].map(n=>'- '+n).sort());
  // A new version on the server: the cached copy differs, so the app offers to reload.
  const toastNow=()=>ev(`return document.querySelector('#toast').hidden?null:[document.querySelector('#toast span').textContent,document.querySelector('#toast button').textContent]`);
  await ev(`document.querySelector('#toast').hidden=true; const c=await caches.open('grocery-duo'); await c.put('/style.css',new Response('/* old */',{headers:{'Content-Type':'text/css'}}))`);
  await send('Page.reload'); await sleep(2000);
  check('new version offered',await toastNow(),['Jest nowa wersja aplikacji','Odśwież']);
  await sleep(9000); check('offer stays',(await toastNow())?.[1],'Odśwież');
  await ev(`document.querySelector('#toast button').click()`); await sleep(2500);
  check('reloaded, nothing more to offer',[await toastNow(),await ev(`return getComputedStyle(document.body).fontFamily.includes('system-ui')`)],[null,true]);
  check('all synced',await ev(`await new Promise(r=>setTimeout(r,800)); return Object.keys(st.pending).length`),0);
  // clocks that differ between phones
  const server=()=>ev(`const r=await fetch('/api/sync',{method:'POST',body:JSON.stringify({since:0,changes:[]})}); return (await r.json()).changes.find(c=>c.id==='clock')`);
  await ev(`put('item','clock',{list_id:st.list,name:'zegar',checked:false,added:1}); await new Promise(r=>setTimeout(r,300));
    await fetch('/api/sync',{method:'POST',body:JSON.stringify({since:0,changes:[{...st.records.clock,data:{...st.records.clock.data,checked:true},updated_at:Date.now()+60000}]})}); await sync(); await new Promise(r=>setTimeout(r,300))`);
  check('other phone, clock ahead: ticked',await ev(`return st.records.clock.data.checked`),true);
  await ev(`document.querySelector('#items [data-id=clock] .name').click(); await new Promise(r=>setTimeout(r,300))`);
  check('unticking it here wins',[(await server()).data.checked,await ev(`return st.records.clock.data.checked`)],[false,false]);
  await ev(`const now=Date.now; Date.now=()=>now()+3600000; put('item','clock',{...st.records.clock.data,name:'zegarek'}); Date.now=now; await new Promise(r=>setTimeout(r,300))`);
  check('own clock ahead: takes the time from the server',await ev(`return [st.records.clock.data.name,st.records.clock.updated_at<=Date.now()+300000]`),['zegarek',true]);
  // keyboard and screen reader
  const key=async(key,code,n,text)=>{for(const type of ['keyDown','keyUp']) await send('Input.dispatchKeyEvent',{type,key,code,windowsVirtualKeyCode:n,...(type==='keyDown'&&text&&{text})}); await sleep(400)};
  const focus=()=>ev(`const a=document.activeElement; return [a.closest('li')?.dataset.id,a.type,a.checked,st.records.clock.data.checked]`);
  await ev(`document.querySelector('#items [data-id=clock] input').focus()`);
  await key(' ','Space',32,' '); check('space ticks, focus stays',await focus(),['clock','checkbox',true,true]);
  await key(' ','Space',32,' '); check('space unticks',await focus(),['clock','checkbox',false,false]);
  { const {root}=(await send('DOM.getDocument')).result, q=async s=>(await send('Accessibility.getPartialAXTree',{nodeId:(await send('DOM.querySelector',{nodeId:root.nodeId,selector:'#items [data-id=clock] '+s})).result.nodeId,fetchRelatives:false})).result.nodes[0];
    const box=await q('input'), edit=await q('button');
    check('screen reader: name and state',[box.role.value,box.name.value,box.properties.find(p=>p.name==='checked').value.value,edit.name.value],['checkbox','zegarek','false','Edytuj: zegarek']); }
  await key('Tab','Tab',9); check('tab: edit button',await ev(`return document.activeElement.className`),'edit');
  check('whole row can be tapped',await ev(`const l=document.querySelector('#items [data-id=clock]'); l.scrollIntoView({block:'center'}); const r=l.getBoundingClientRect(); return [[r.left+2,r.top+2],[r.left+150,r.bottom-3]].map(p=>!!document.elementFromPoint(...p).closest('label'))`),[true,true]);
  await shot('ticked');
  // a name too long for the server
  await ev(`addItem('ż'.repeat(5000)); await new Promise(r=>setTimeout(r,300))`);
  check('too long name: clipped and sent',await ev(`return [online,Object.keys(st.pending).length,Math.max(...live('item').map(i=>i.data.name.length))]`),[true,0,200]);
  await ev(`st.records.big=st.pending.big={id:'big',kind:'item',data:{list_id:st.list,name:'y'.repeat(5000),checked:false,added:1},deleted:false,updated_at:Date.now()}; save()`);
  await send('Page.reload'); await sleep(1500);
  check('stuck by an older version: heals',await ev(`return [online,Object.keys(st.pending).length,st.records.big.data.name.length]`),[true,0,200]);
  // logged out by the server
  const before=await names();
  await send('Network.clearBrowserCookies');
  await ev(`addItem('niewysłane'); await new Promise(r=>setTimeout(r,500))`);
  const out=()=>ev(`return [document.querySelector('#welcome').hidden,document.querySelector('#join').elements.code.value.length]`);
  check('logged out: code filled in',await out(),[false,8]);
  await send('Page.reload'); await sleep(1500); check('still there after reopening',await out(),[false,8]);
  await ev(`document.querySelector('#join').requestSubmit(); await new Promise(r=>setTimeout(r,1500))`);
  check('joined again: nothing lost',[await names(),await ev(`return [online,Object.keys(st.pending).length]`)],[[...before,'- niewysłane'].sort(),[true,0]]);
  // another household gets the old lists only if the user agrees
  const other=yes=>ev(`logout(); window.asks=0; window.confirm=()=>{asks++; return ${yes}}; const real=window.realFetch??=fetch; let sent=0;
    window.fetch=async(u,o)=>u==='/api/join'?new Response(JSON.stringify({name:'Inny',invite_code:'OTHER${yes}'})):u==='/api/sync'?(sent+=JSON.parse(o.body).changes.length,new Response(JSON.stringify({rev:0,changes:[]}))):real(u,o);
    await enter('/api/join',{code:'x'}); await new Promise(r=>setTimeout(r,500)); return [asks,sent>0,live('list').length>0]`);
  check('other household: agreed',await other(true),[1,true,true]);
  check('other household: refused',await other(false),[1,false,false]);
} catch(e){fail++;console.log('ERROR',e.message)} finally {srv.kill();ch.kill();await sleep(500);rmSync(dir,{recursive:true,force:true})}
process.exit(fail?1:0);
