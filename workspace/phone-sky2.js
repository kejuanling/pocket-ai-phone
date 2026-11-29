/* 小手机 · 桌面氛围 v2：海一样的壁纸——底部深蓝向上渐淡、水面波纹线、顶部几颗闪烁的光点，手指点到哪里荡开涟漪；
   随天气与时间默默变化（日出 / 白天 / 日落 / 夜晚 / 雨 / 雪 / 雾 / 雷），月亮按真实日期显示月相。
   天气取自 Open-Meteo（免费免钥匙，东莞坐标）；取不到就只按时间变化。想预览：网址后加 #sky=night / rain / dawn / dusk / snow / fog / thunder，可用 + 叠加，如 #sky=night+rain */
(function(){
"use strict";
var P=window.PH; if(!P) return;
var D=P.D, reduce=P.reduce;
var LAT=23.0218, LON=113.7520, KEY='ph.sky.wx.v1', TTL=20*60*1000;
var wx={code:0,cloud:0,precip:0,sr:6.4,ss:17.9,at:0}, force={};

/* ---------- 预览参数 ---------- */
(function(){ var m=/sky=([\w+]+)/.exec(location.hash||''); if(!m) return;
  m[1].split('+').forEach(function(k){
    if(k==='night') force.t=23.5; else if(k==='dawn') force.t='sr'; else if(k==='dusk') force.t='ss'; else if(k==='day') force.t=13;
    else if(k==='rain') force.wx={rain:.8,cloud:.8}; else if(k==='drizzle') force.wx={rain:.35,cloud:.7};
    else if(k==='snow') force.wx={snow:.8,cloud:.7}; else if(k==='fog') force.wx={fog:.8,cloud:.5};
    else if(k==='thunder') force.wx={rain:1,cloud:.9,thunder:1}; else if(k==='cloud') force.wx={cloud:.7};
  }); })();

/* ---------- 天气码 → 强度 ---------- */
function classify(code,cloud){
  var o={rain:0,snow:0,fog:0,cloud:Math.max(0,Math.min(1,(cloud||0)/100)),thunder:0};
  var R={51:.3,53:.45,55:.6,56:.5,57:.6,61:.5,63:.75,65:1,66:.8,67:1,80:.5,81:.8,82:1,95:.85,96:1,99:1};
  var S={71:.4,73:.7,75:1,77:.4,85:.6,86:.9};
  if(R[code]) o.rain=R[code]; if(S[code]) o.snow=S[code];
  if(code===45||code===48) o.fog=.8;
  if(code>=95) o.thunder=1;
  if(o.rain||o.snow) o.cloud=Math.max(o.cloud,.75);
  if(code===1) o.cloud=Math.max(o.cloud,.1); if(code===2) o.cloud=Math.max(o.cloud,.4); if(code===3) o.cloud=Math.max(o.cloud,.7);
  return o;
}
function env(){ if(force.wx){ var o={rain:0,snow:0,fog:0,cloud:0,thunder:0}; for(var k in force.wx) o[k]=force.wx[k]; return o; } return classify(wx.code,wx.cloud); }

/* ---------- 取天气（本地缓存 20 分钟，失败不打扰） ---------- */
function hm(s){ var m=/T(\d+):(\d+)/.exec(s||''); return m?(+m[1]+(+m[2])/60):null; }
function loadWx(){
  try{ var c=JSON.parse(localStorage.getItem(KEY)||'null'); if(c){ wx=c; if(Date.now()-c.at<TTL) return; } }catch(e){}
  var ac=window.AbortController?new AbortController():null, to=setTimeout(function(){ if(ac) ac.abort(); },6000);
  fetch('https://api.open-meteo.com/v1/forecast?latitude='+LAT+'&longitude='+LON+'&current=weather_code,precipitation,cloud_cover&daily=sunrise,sunset&timezone=auto&forecast_days=1',{signal:ac&&ac.signal})
    .then(function(r){ return r.ok?r.json():null; }).then(function(j){
      if(!j||!j.current) return; var c=j.current, d=j.daily||{};
      wx={code:c.weather_code|0,cloud:c.cloud_cover||0,precip:c.precipitation||0,sr:hm(d.sunrise&&d.sunrise[0])||wx.sr,ss:hm(d.sunset&&d.sunset[0])||wx.ss,at:Date.now()};
      try{ localStorage.setItem(KEY,JSON.stringify(wx)); }catch(e){}
      update();
    }).catch(function(){}).then(function(){ clearTimeout(to); });
}

/* ---------- DOM ---------- */
var sky=document.createElement('div'); sky.id='sky';
sky.innerHTML='<i class="sk sk-dawn"></i><i class="sk sk-dusk"></i><i class="sk sk-night"></i><i class="sk sk-wash"></i><i class="sk sk-fog"></i>'+
  '<i class="sk-breath"></i><i class="sk-sun"><b></b></i><i class="sk-mbg"></i><i class="sk-mbg2"></i><i class="sk-mrim"></i><canvas class="sk-lune" width="640" height="640"></canvas><canvas id="skyc"></canvas><i class="sk-mfade"></i><i class="sk-flash"></i>';
var anchor=document.getElementById('grain'); D.insertBefore(sky,anchor||D.firstChild);
/* 有时候有云：几团软软的灰白云慢慢从月亮前面飘过，跟着月亮走（预览版新加） */
var LC=null, CLOUD=Math.random()<.45;
try{ var qc=new URLSearchParams(location.search).get('cloud'); if(qc!=null) CLOUD=qc==='1'; }catch(e){}
if(CLOUD){ LC=document.createElement('i'); LC.className='sk-lcloud'; LC.innerHTML='<b></b><b></b><b></b>'; sky.insertBefore(LC,sky.querySelector('#skyc'));
  var cs=document.createElement('style'); cs.textContent='.sk-lcloud{position:absolute;left:0;top:0;width:320px;height:320px;margin:-160px 0 0 -160px;opacity:0;pointer-events:none;transition:transform 30s linear,opacity 20s linear;overflow:visible}'+
    '.sk-lcloud b{position:absolute;border-radius:50%;background:radial-gradient(closest-side,rgba(214,219,234,.78),rgba(200,207,225,.46) 55%,rgba(190,198,218,0));filter:blur(5px);animation:skCloud var(--d) linear infinite;animation-delay:var(--dl)}'+
    '.sk-lcloud b:nth-child(1){width:190px;height:58px;top:128px;--d:95s;--dl:-30s}'+
    '.sk-lcloud b:nth-child(2){width:130px;height:40px;top:166px;--d:120s;--dl:-80s;opacity:.8}'+
    '.sk-lcloud b:nth-child(3){width:240px;height:66px;top:104px;--d:150s;--dl:-120s;opacity:.65}'+
    '@keyframes skCloud{0%{transform:translateX(-260px)}100%{transform:translateX(360px)}}#sky.nofx .sk-lcloud{transition:none!important}';
  document.head.appendChild(cs); }
var L={dawn:sky.querySelector('.sk-dawn'),dusk:sky.querySelector('.sk-dusk'),night:sky.querySelector('.sk-night'),wash:sky.querySelector('.sk-wash'),fog:sky.querySelector('.sk-fog'),sun:sky.querySelector('.sk-sun'),moon:sky.querySelector('.sk-lune'),flash:sky.querySelector('.sk-flash'),mbg:sky.querySelector('.sk-mbg'),mbg2:sky.querySelector('.sk-mbg2'),mrim:sky.querySelector('.sk-mrim'),mfade:sky.querySelector('.sk-mfade')};
/* [位置:phone-sky2.js·极简仰面天空] [极简主题专属仰视穹顶锁屏：接入实时天气与真实月相，白天中心晴蓝向外柔散、夜晚墨黑展开深靛星穹，氛围参数每次受控随机，前四种天气无块状云，顶部始终无缝融回状态栏原色] [2026-11-27] */
function isMin(){ return document.documentElement.classList.contains('min-layout'); }
function isMinDark(){ return document.documentElement.classList.contains('ph-dark')||D.getAttribute('data-theme')==='dark'||(P.appear&&P.appear.isDark?P.appear.isDark():cur.night>.5); }
var MIN_PAL={
  clear:  {n:['#09090b','#131a2f','#223258'],d:['#86b8ea','#bad7f3','#f3f3f1']},
  cloud:  {n:['#09090b','#141824','#232b3e'],d:['#9dbcd9','#c9dceb','#f3f3f1']},
  drizzle:{n:['#09090b','#111724','#1d283e'],d:['#94b0cd','#c2d3e3','#f3f3f1']},
  rain:   {n:['#09090b','#0f1522','#1a253b'],d:['#84a0c0','#b5c8dc','#f3f3f1']},
  thunder:{n:['#09090b','#0e121c','#192136'],d:['#788fae','#aebed0','#f3f3f1']},
  snow:   {n:['#09090b','#131b2e','#243252'],d:['#9bc0e4','#c9def2','#f3f3f1']},
  fog:    {n:['#09090b','#151822','#242a38'],d:['#aec6de','#d5e2ee','#f3f3f1']}
};
var minAtm={depth:1,fade:20,cel:.85,fx:.85,cx:50,cy:52,wind:1,mDx:-10,mDy:48}, minTgt=null, minBgSlot=0, minDriftAt=20, minDawn=0, minDusk=0, minWx='clear', minInit=false;
var minStars=[], minRains=[], minBlooms=[], minSnows=[], minFogs=[], minMeteor={on:false,x:0,y:0,vx:0,vy:0,life:0,next:3.5}, minTh={flash:0,x:0,y:0,next:4};
function mixHex(a,b,t){
  var ah=a.slice(1), bh=b.slice(1), k=Math.max(0,Math.min(1,t)), out='#';
  for(var i=0;i<6;i+=2){
    var av=parseInt(ah.slice(i,i+2),16), bv=parseInt(bh.slice(i,i+2),16);
    var v=Math.round(av+(bv-av)*k);
    out+=(v<16?'0':'')+v.toString(16);
  }
  return out;
}
function minWxKind(e){
  if(e.thunder>0) return 'thunder';
  if(e.rain>=.55) return 'rain';
  if(e.rain>0) return 'drizzle';
  if(e.snow>0) return 'snow';
  if(e.fog>=.3) return 'fog';
  if(e.cloud>=.4) return 'cloud';
  return 'clear';
}
function rollMinAtm(instant){
  var nx={
    depth:.80+Math.random()*.40,
    fade:14+Math.round(Math.random()*12),
    cel:.62+Math.random()*.38,
    fx:.62+Math.random()*.50,
    cx:42+Math.round(Math.random()*16),
    cy:45+Math.round(Math.random()*14),
    wind:Math.random()>.5?1:-1,
    mDx:-36+Math.round(Math.random()*46),
    mDy:24+Math.round(Math.random()*54)
  };
  minTgt=nx;
  if(instant||!minAtm) minAtm={depth:nx.depth,fade:nx.fade,cel:nx.cel,fx:nx.fx,cx:nx.cx,cy:nx.cy,wind:nx.wind,mDx:nx.mDx,mDy:nx.mDy};
  else minAtm.wind=nx.wind;
}
function ensureMinParts(){
  if(minInit) return; minInit=true;
  for(var i=0;i<68;i++) minStars.push({x:Math.random(),y:.10+Math.random()*.74,r:.65+Math.random()*1.45,p:Math.random()*6.28,sp:.6+Math.random()*1.4,c:Math.random()>.72?'210,226,255':'245,246,252'});
  for(var j=0;j<76;j++) minRains.push({ang:Math.random()*6.283,z:Math.random(),sp:.42+Math.random()*.56,len:.05+Math.random()*.07});
  for(var k=0;k<6;k++) minBlooms.push({x:.1+Math.random()*.8,y:.18+Math.random()*.72,life:Math.random(),sp:.22+Math.random()*.22,maxR:10+Math.random()*14});
  for(var m=0;m<56;m++) minSnows.push({ang:Math.random()*6.283,z:Math.random(),sp:.09+Math.random()*.13,wob:Math.random()*6.283,baseR:1.1+Math.random()*2.0});
  for(var f=0;f<5;f++) minFogs.push({x:Math.random(),y:.22+f*.15,rx:.42+Math.random()*.26,ry:.07+Math.random()*.05,vx:(f%2?1:-1)*(.012+Math.random()*.014)});
}
rollMinAtm(true);
var cv=document.getElementById('skyc'), g=cv.getContext('2d'), W=0,H=0,dpr=1;
function resize(){ W=D.clientWidth; H=D.clientHeight; dpr=Math.min(2,window.devicePixelRatio||1); cv.width=Math.round(W*dpr); cv.height=Math.round(H*dpr); cv.style.width=W+'px'; cv.style.height=H+'px'; g.setTransform(dpr,0,0,dpr,0,0); }
resize(); addEventListener('resize',function(){ resize(); seed(); });

/* ---------- 月相（真实日期） ---------- */
function moonPhase(d){ var syn=29.530588853, ref=Date.UTC(2000,0,6,18,14)/864e5, days=d.getTime()/864e5-ref; return ((days%syn)+syn)%syn/syn; }
var lunePhase=-1, moonX=0, moonY=0, moonA=0, mist=0;
/* 月亮（预览版 phone-sky2.js，10-20：要清晰，模糊随机）：
   每次打开随机一个「透亮度」：一半以上的时候是清清楚楚的硬边月亮，偶尔隔着薄雾、边缘化开一点；月相仍按真实日期 */
var HAZE=Math.random()<.6?Math.random()*.12:.25+Math.random()*.6, RING=Math.random()<.4;
function drawLune(){
  var p=moonPhase(new Date()); if(Math.abs(p-lunePhase)<.004) return; lunePhase=p;
  var c=L.moon, x=c.getContext('2d'), R=118; x.clearRect(0,0,640,640); x.save(); x.translate(320,320);
  var soft=.97-HAZE*.22, gr=x.createRadialGradient(-R*.18,-R*.2,0,0,0,R);   /* 盘面：亮而实，边缘只留 HAZE 决定的那一点点化开 */
  gr.addColorStop(0,'#fffaf0'); gr.addColorStop(.62,'#f5efe3'); gr.addColorStop(soft,'#ece4d4'); gr.addColorStop(1,'rgba(232,224,210,'+(HAZE>.2?0:.85)+')');
  x.fillStyle=gr; x.beginPath(); x.arc(0,0,R,0,6.283); x.fill();
  /* 一点月海的影子，看得出是月亮不是灯 */
  x.save(); x.globalCompositeOperation='source-atop';
  [[-.28,-.22,.3,.09],[.18,-.32,.2,.07],[.06,.14,.34,.08],[-.36,.3,.18,.06],[.4,.26,.15,.05]].forEach(function(m){ var cx=R*m[0], cy=R*m[1], r=R*m[2], g2=x.createRadialGradient(cx,cy,0,cx,cy,r); g2.addColorStop(0,'rgba(168,160,146,'+m[3]+')'); g2.addColorStop(.7,'rgba(168,160,146,'+(m[3]*.55).toFixed(3)+')'); g2.addColorStop(1,'rgba(168,160,146,0)'); x.fillStyle=g2; x.beginPath(); x.arc(cx,cy,r,0,6.283); x.fill(); }); x.restore();
  /* 暗面：用一个错开的圆去盖，交界永远是弯弯的弧线；画到画布外，只让模糊的影子落回来擦掉 */
  var waxing=p<.5, k=(1-Math.cos(2*Math.PI*p))/2, cres=k<.5, d=cres?R*(.15+1.32*k):R*1.62*(1-k);   /* k=亮的比例；上下弦时两边都正好亮一半，衔接不跳 */
  var sx=waxing?1:-1, ro=-.38, OFF=4000;
  /* [位置:phone-sky2.js·drawLune 内弧过渡] [月牙内弧（亮暗交界）多一层淡过渡] [11-11：交界太硬；先用更大的盖圆各半透明擦两次（亮面边缘渐淡成两级台阶），再正常擦一次；新月/满月附近 sc→0 不加，避免细月牙被吃掉、满月边缘被擦] [注释时间 2026-11-11] */
  function erase(ext,sh,col){
    x.save(); x.globalCompositeOperation='destination-out'; x.fillStyle='#000'; x.shadowColor=col; x.shadowBlur=sh; x.shadowOffsetX=-OFF;
    x.translate(OFF,0); x.rotate(ro); x.scale(sx,1); x.beginPath();
    if(cres){ x.arc(-d,0,R*1.04+ext,0,6.283); }
    else{ x.rect(-R*3,-R*3,R*6,R*6); x.arc(d,0,R*1.02-ext,0,6.283); }
    x.fill('evenodd'); x.restore();
  }
  var sc=Math.min(1,k*5,(1-k)*5);
  if(sc>.05){ erase(R*.2*sc,R*.1,'rgba(0,0,0,.22)'); erase(R*.1*sc,R*.07,'rgba(0,0,0,.3)'); }
  erase(0,R*(.035+HAZE*.3),'#000');
  /* 月晕垫在底下：一圈暖白，一圈更大更淡的冷光 */
  x.globalCompositeOperation='destination-over';
  /* 月晕：贴着月亮一圈亮的光辉，往外一圈淡一圈，像真的月亮那样一层层化开；外面偶尔一道彩色的晕环。强弱每次随机 */
  var GL=.75+Math.random()*.6;
  /* 每一圈都从 0 开始画、月亮半径以内全透明——不然暗面会被月晕填亮，看着像一个更大的白盘 */
  function ring(r0,r1,stops){ var g=x.createRadialGradient(0,0,0,0,0,r1); g.addColorStop(0,'rgba(0,0,0,0)'); g.addColorStop(Math.max(0,r0/r1-.001),'rgba(0,0,0,0)'); stops.forEach(function(t){ g.addColorStop(Math.min(1,(r0+(r1-r0)*t[0])/r1),t[1]); }); x.fillStyle=g; x.beginPath(); x.arc(0,0,r1,0,6.283); x.fill(); }
  function col(r,gb,a){ return 'rgba('+r+','+gb+','+Math.max(0,a).toFixed(3)+')'; }
  /* 贴身的光辉跟着亮的那一弯走：把画好的月亮当成形状，只取它的影子（模糊一层层加大）垫到底下 */
  var tmp=document.createElement('canvas'); tmp.width=640; tmp.height=640; tmp.getContext('2d').drawImage(c,0,0);
  [[R*.07,.42],[R*.22,.38],[R*.55,.26],[R*1.05,.16]].forEach(function(l){ x.save(); x.setTransform(1,0,0,1,0,0); x.globalCompositeOperation='destination-over';
    x.shadowColor='rgba(255,246,226,'+Math.min(1,l[1]*GL*(1-HAZE*.3)).toFixed(3)+')'; x.shadowBlur=l[0]*(1+HAZE*.6); x.shadowOffsetX=4000; x.drawImage(tmp,-4000,0); x.restore(); });
  if(RING) ring(R*1.95,R*2.55,[[0,col(210,'222,255',0)],[.35,col(214,'226,255',.07*GL)],[.55,col(246,'226,214',.06*GL)],[1,col(246,'226,214',0)]]);
  ring(R*1.5,R*2.7,[[0,col(201,'214,236',0)],[.3,col(201,'214,236',.06)],[1,col(201,'214,236',0)]]);
  x.restore();
}

/* ---------- 时间 → 各层强度 ---------- */
function ss01(a,b,x){ var t=Math.max(0,Math.min(1,(x-a)/(b-a))); return t*t*(3-2*t); }
function bell(c,w,x){ var t=Math.max(0,1-Math.abs(x-c)/w); return t*t*(3-2*t); }
var cur={night:0,rain:0,snow:0,fog:0,cloud:0,thunder:0,star:0,glint:0};
function nowH(){ if(force.t==='sr') return wx.sr+0.05; if(force.t==='ss') return wx.ss-0.05; if(typeof force.t==='number') return force.t; var d=new Date(); return d.getHours()+d.getMinutes()/60+d.getSeconds()/3600; }
function update(first){
  var t=nowH(), sr=wx.sr, ss=wx.ss, e=env();
  var night=t<12?1-ss01(sr-0.8,sr+0.4,t):ss01(ss-0.1,ss+0.9,t);
  var dawn=bell(sr+0.05,1.3,t)*(1-night*.35), dusk=bell(ss-0.05,1.6,t)*(1-night*.3);
  var clear=1-e.cloud*.75;
  cur={night:night,rain:e.rain,snow:e.snow,fog:e.fog,cloud:e.cloud,thunder:e.thunder,star:night*clear*(1-e.rain*.9)*(1-e.fog*.6),glint:(1-night)*(1-e.cloud*.7)*(1-e.rain)*(1-e.fog*.5)};
  if(first) sky.classList.add('nofx');
  L.dawn.style.opacity=(dawn*.62*(1-e.rain*.4)).toFixed(3);
  L.dusk.style.opacity=(dusk*.7*(1-e.rain*.4)).toFixed(3);
  L.night.style.opacity=(night*.97).toFixed(3);
  L.wash.style.opacity=Math.min(.85,(e.rain*.7+e.snow*.35+e.cloud*.28)*(1-night*.35)).toFixed(3);
  L.fog.style.opacity=(e.fog*.8).toFixed(3);
  /* 太阳：日出时从左侧爬起，正午在屏外上方，日落沉向右侧；有云有雨就淡下去 */
  var p=(t-(sr-0.3))/((ss+0.3)-(sr-0.3)), vis=p>0&&p<1;
  var sx=W*(.12+.76*Math.max(0,Math.min(1,p))), sy=H*(.5-.66*Math.sin(Math.PI*Math.max(0,Math.min(1,p))));
  var low=1-Math.sin(Math.PI*Math.max(0,Math.min(1,p)));            /* 越靠近地平线越明显 */
  var sunA=vis?(.25+.75*low)*(1-e.cloud*.8)*(1-e.rain)*(1-night):0;
  L.sun.style.transform='translate3d('+(sx-130).toFixed(0)+'px,'+(sy-130).toFixed(0)+'px,0)';
  L.sun.style.opacity=Math.max(0,sunA).toFixed(3);
  L.sun.className='sk-sun'+(low>.55?' warm':'');
  /* 月亮：夜里在右上缓缓移动 */
  var mp=t>=12?(t-ss)/(24-ss+sr):(t+24-ss)/(24-ss+sr);
  var mq=Math.max(0,Math.min(1,mp)); drawLune();
  var lit=(1-Math.cos(2*Math.PI*lunePhase))/2;
  moonX=W-64-W*.04*mq;   /* [位置:phone-sky2.js·月亮 X] [月亮完整显示] [11-10：原圆心离右边 24px、半径约 59px，右侧被屏幕切掉约 35px；左挪到右缘留 ~13px（11-11：再右移 8px），缓移幅度 5%→4% 保证整夜都不出屏] [注释时间 2026-11-10] */ moonA=night*Math.max(clear,.5+.4*e.fog)*(1-e.rain*.85)*(1-e.fog*.1)*(.6+.4*lit);
  moonY=H*.055+52-H*.01*Math.sin(Math.PI*mq); mist=Math.max(e.fog,Math.max(0,e.cloud-.35)*.9);
  L.moon.style.transform='translate3d('+moonX.toFixed(0)+'px,'+moonY.toFixed(0)+'px,0)';
  L.moon.style.opacity=moonA.toFixed(3);
  if(LC){ LC.style.transform=L.moon.style.transform; LC.style.opacity=moonA.toFixed(3); }
  /* 夜里桌面文字切成浅色（滞回，避免来回跳） */
  var isN=D.getAttribute('data-night')==='1';
  if(!isN&&night>.55) D.setAttribute('data-night','1'); else if(isN&&night<.42) D.removeAttribute('data-night');
  P.skyReady=true; if(P.appear) P.appear.sync(); /* 小手机外观「跟随时间」读 data-night，见 phone-set.js P.appear */
  D.setAttribute('data-wx',e.rain?'rain':e.snow?'snow':e.fog?'fog':'clear');
  if(isMin()) applyMinSky(e,dawn,dusk,!first);
  if(first) requestAnimationFrame(function(){ requestAnimationFrame(function(){ sky.classList.remove('nofx'); }); });
  seed();
}
var minLastBg='';
function applyMinSky(e,dawn,dusk,crossfade){
  ensureMinParts();
  minWx=minWxKind(e); minDawn=dawn||0; minDusk=dusk||0;
  var tg=minTgt||minAtm, dk=isMinDark(), pal=MIN_PAL[minWx]||MIN_PAL.clear, k=tg.depth;
  var newBg, newFade;
  if(dk){
    var nMid=mixHex('#09090b',pal.n[1],k), nBot=mixHex('#09090b',pal.n[2],k);
    newBg='radial-gradient(125% 86% at '+tg.cx+'% 104%,'+nBot+' 0%,'+nMid+' 54%,#09090b 94%)';
    newFade='linear-gradient(180deg,#09090b 0%,#09090b 3%,transparent '+tg.fade+'%)';
  } else {
    var dCen=mixHex('#f3f3f1',pal.d[0],k), dMid=mixHex('#f3f3f1',pal.d[1],k);
    newBg='radial-gradient(88% 58% at '+tg.cx+'% '+tg.cy+'%,'+dCen+' 0%,'+dMid+' 48%,#f3f3f1 96%)';
    newFade='linear-gradient(180deg,#f3f3f1 0%,#f3f3f1 3%,transparent '+tg.fade+'%)';
  }
  if(newBg!==minLastBg){
    minLastBg=newBg;
    if(crossfade&&L.mbg2){
      if(minBgSlot===0){ L.mbg2.style.background=newBg; void L.mbg2.offsetWidth; L.mbg2.style.opacity='1'; minBgSlot=1; }
      else { L.mbg.style.background=newBg; void L.mbg.offsetWidth; L.mbg2.style.opacity='0'; minBgSlot=0; }
    } else {
      L.mbg.style.background=newBg;
      if(L.mbg2){ L.mbg2.style.opacity='0'; }
      minBgSlot=0;
    }
  }
  L.mfade.style.background=newFade;
  if(dusk>.15){
    L.mrim.style.background=dk?'radial-gradient(115% 44% at 50% 104%,rgba(196,120,104,'+(dusk*.30).toFixed(3)+'),rgba(112,92,158,'+(dusk*.15).toFixed(3)+') 45%,transparent 74%)':'radial-gradient(115% 44% at 50% 104%,rgba(226,158,136,'+(dusk*.36).toFixed(3)+'),rgba(164,154,202,'+(dusk*.18).toFixed(3)+') 48%,transparent 74%)';
  } else if(dawn>.15){
    L.mrim.style.background=dk?'radial-gradient(110% 42% at 50% 104%,rgba(214,152,126,'+(dawn*.22).toFixed(3)+'),transparent 72%)':'radial-gradient(115% 44% at 50% 104%,rgba(246,196,162,'+(dawn*.42).toFixed(3)+'),transparent 72%)';
  } else {
    L.mrim.style.background='none';
  }
  var moonVis=minWx==='clear'?1:minWx==='cloud'?.65:minWx==='fog'?.45:minWx==='snow'?.42:.14;
  var mx=Math.max(W*.62,Math.min(W-56,W-70+tg.mDx)), my=Math.max(115,H*.20+tg.mDy);
  L.moon.style.transform='translate3d('+mx.toFixed(0)+'px,'+my.toFixed(0)+'px,0) scale(.62)';
  L.moon.style.opacity=dk?(tg.cel*moonVis).toFixed(3):'0';
}

/* ---------- 粒子：星星 / 雨 / 雪 / 涟漪 ---------- */
var stars=[], starDay=0, drops=[], flakes=[], rips=[], lastRip=0, nextFlash=0, flash=0;
function rnd(a,b){ return a+Math.random()*(b-a); }
/* [位置:phone-sky2.js·星星按日期定] [星星每天换一张图、同一天不变] [11-04「桌面的星星要有规律~每天变」：原来每次打开页面都 Math.random 重摆一遍，刷新一下满天星全挪位。现在用「年月日」做种子的伪随机数：同一天任何时候打开都是同一片星空，过了零点换一片；摆法用分格抖动（8 列×3 行各出一颗，不会扎堆也不会大片空着），再用同一个种子洗牌，保证先亮的那几颗（夜色浅时只亮前几颗）也是散开的。「大一点带光晕」的 4 颗也由种子定。跨零点：回到前台（visibilitychange）时检查日期，变了就重摆] [注释时间 2026-11-04] */
function dayKey(){ var d=new Date(); return d.getFullYear()*10000+(d.getMonth()+1)*100+d.getDate(); }
function mulberry(a){ return function(){ a|=0; a=a+0x6D2B79F5|0; var t=Math.imul(a^a>>>15,1|a); t=t+Math.imul(t^t>>>7,61|t)^t; return ((t^t>>>14)>>>0)/4294967296; }; }
function buildStars(){
  var key=dayKey(), R=mulberry(key*2654435761%4294967296^0x5bd1e995), cols=8, rows=3, out=[];
  var pc=document.querySelector('#home .pcard'), pb=pc&&H?pc.getBoundingClientRect().bottom/H:0;   /* [位置:phone-sky2.js·buildStars 上界] [星星不超过首页顶部情侣大卡] [11-10：按卡片实际下沿算比例，取不到（卡未渲染）回退 .3] [注释时间 2026-11-10] */
  var x0=.04, x1=.96, y0=.025, y1=(pb>.12&&pb<.6)?pb-.012:.3, cw=(x1-x0)/cols, rh=(y1-y0)/rows;
  for(var rr=0;rr<rows;rr++) for(var cc=0;cc<cols;cc++) out.push({x:x0+(cc+.15+R()*.7)*cw,y:y0+(rr+.15+R()*.7)*rh,r:(.7+R()*2.6)/2,ph:R()*6.28,sp:6.283/(2+R()*3),c:0});
  for(var i=out.length-1;i>0;i--){ var j=Math.floor(R()*(i+1)), t=out[i]; out[i]=out[j]; out[j]=t; }   /* 洗牌：前 N 颗也散开 */
  out.forEach(function(st,k){ st.c=k%2; });
  stars=out; starDay=key;
}
function seed(){
  if(!stars.length||starDay!==dayKey()) buildStars();
  var nd=Math.round(cur.rain*150), nf=Math.round(cur.snow*70);
  while(drops.length<nd) drops.push({x:rnd(-.1,1.1),y:rnd(0,1),l:rnd(10,22),v:rnd(620,980),a:rnd(.35,.8)});
  while(drops.length>nd) drops.pop();
  while(flakes.length<nf) flakes.push({x:rnd(0,1),y:rnd(0,1),r:rnd(1,2.8),v:rnd(18,48),ph:rnd(0,6.28)});
  while(flakes.length>nf) flakes.pop();
}
var SC=['255,255,255','240,242,255'];
/* [位置:phone-sky2.js·星星样式] [抄篝火页：纯白小圆点，直径 0.7~3.3px 随机，透明度 0.2↔1 按 2~5 秒周期缓动闪烁，无光晕无芒] [11-10：原「亮点加光晕」不好看，四角星/十字花哨；要篝火页那种干净的闪烁小白点，再大一丢丢] [注释时间 2026-11-10] */
var touchRips=[], lastTR=0, lastTX=0, lastTY=0;
function pt(e){ var r=D.getBoundingClientRect(); return {x:(e.clientX-r.left)*(W/r.width),y:(e.clientY-r.top)*(H/r.height)}; }
D.addEventListener('pointerdown',function(e){ if(reduce||D.querySelector('.win,.tl-ov')) return; var q=pt(e); lastTX=q.x; lastTY=q.y; lastTR=performance.now(); touchRips.push({x:q.x,y:q.y,t:0,d:.95,R:rnd(20,28)}); if(touchRips.length>14) touchRips.shift(); },{passive:true,capture:true});
D.addEventListener('pointermove',function(e){ return; if(reduce||!e.buttons&&e.pointerType==='mouse') return; if(D.querySelector('.win,.tl-ov')) return; var q=pt(e), now=performance.now(); if(now-lastTR<110||Math.hypot(q.x-lastTX,q.y-lastTY)<22) return; lastTR=now; lastTX=q.x; lastTY=q.y; touchRips.push({x:q.x,y:q.y,t:0,d:1.5,R:rnd(34,52)}); if(touchRips.length>14) touchRips.shift(); },{passive:true,capture:true});
var T0=performance.now(), last=0;
var SKYRUN=false;
function canSky(){ return !document.hidden && !D.classList.contains('app-open') && !(isMin()&&document.documentElement.classList.contains('ph-unlocked')); }
/* [位置:phone-sky2.js·drawMinFrame] [极简仰面天空动画帧：晴夜银河/星穹/流星、日间柔和天顶光晕、细雨大雨放射雨丝与水珠、雷雨云腹微闪、下雪迎面景深雪花、大雾轻纱；前四种天气无块状云] [2026-11-27] */
function drawMinFrame(dt,tt){
  ensureMinParts();
  /* [位置:phone-sky2.js·极简锁屏呼吸缓变] [停留锁屏时每隔 18~25 秒自动换一组新氛围目标值，双层渐变 3.2s 淡入淡出 + 画布参数平滑插值，打开首帧即新不额外等待] [2026-11-27] */
  if(tt>minDriftAt){
    minDriftAt=tt+18+Math.random()*7;
    rollMinAtm(false);
    applyMinSky(env(),minDawn,minDusk,true);
  }
  if(minTgt){
    var lp=Math.min(1,dt*.42);
    minAtm.cel+=(minTgt.cel-minAtm.cel)*lp;
    minAtm.fx+=(minTgt.fx-minAtm.fx)*lp;
    minAtm.cx+=(minTgt.cx-minAtm.cx)*lp;
    minAtm.cy+=(minTgt.cy-minAtm.cy)*lp;
  }
  var dk=isMinDark(), wk=minWx, cel=minAtm.cel, fx=minAtm.fx, wd=minAtm.wind;
  var cx=W*(minAtm.cx/100), cy=H*.30;
  if(dk){
    var starVis=wk==='clear'?1:wk==='cloud'?.42:wk==='fog'?.22:wk==='snow'?.35:.12;
    if(wk==='clear'&&cel>0){
      g.save(); g.translate(W*.5,H*.52); g.rotate(-.55);
      var mw=g.createRadialGradient(0,0,12,0,0,W*.68);
      mw.addColorStop(0,'rgba(175,196,245,'+(0.09*cel).toFixed(3)+')');
      mw.addColorStop(.5,'rgba(130,152,210,'+(0.036*cel).toFixed(3)+')');
      mw.addColorStop(1,'rgba(130,152,210,0)');
      g.scale(.36,1.5); g.fillStyle=mw; g.beginPath(); g.arc(0,0,W*.68,0,6.283); g.fill(); g.restore();
    }
    if(cel>0&&starVis>0){
      for(var i=0;i<minStars.length;i++){
        var s=minStars[i], sy=s.y*H, mask=Math.min(1,Math.max(0,(sy-H*.09)/(H*.13)));
        var tw=.35+.65*(.5+.5*Math.sin(tt*s.sp+s.p));
        g.fillStyle='rgba('+s.c+','+(tw*cel*starVis*.88*mask).toFixed(3)+')';
        g.beginPath(); g.arc(s.x*W,sy,s.r,0,6.283); g.fill();
      }
    }
    if(wk==='clear'&&cel>.2){
      if(!minMeteor.on&&tt>minMeteor.next){
        minMeteor={on:true,x:W*(.2+Math.random()*.55),y:H*(.18+Math.random()*.22),vx:155*wd,vy:102,life:1,next:tt+5.5+Math.random()*6.5};
      }
      if(minMeteor.on){
        minMeteor.x+=minMeteor.vx*dt; minMeteor.y+=minMeteor.vy*dt; minMeteor.life-=dt*1.45;
        if(minMeteor.life<=0) minMeteor.on=false;
        else {
          var tx=minMeteor.x-minMeteor.vx*.26, ty=minMeteor.y-minMeteor.vy*.26;
          var mg=g.createLinearGradient(minMeteor.x,minMeteor.y,tx,ty);
          mg.addColorStop(0,'rgba(245,248,255,'+(minMeteor.life*.75*cel).toFixed(3)+')');
          mg.addColorStop(1,'rgba(245,248,255,0)');
          g.strokeStyle=mg; g.lineWidth=1.3; g.beginPath(); g.moveTo(minMeteor.x,minMeteor.y); g.lineTo(tx,ty); g.stroke();
        }
      }
    }
  } else if(wk==='clear'&&cel>0){
    var sx=W*(minAtm.cx/100+.14), sy2=H*.36, sr2=W*.42;
    var sg=g.createRadialGradient(sx,sy2,8,sx,sy2,sr2);
    sg.addColorStop(0,'rgba(255,254,248,'+(0.52*cel).toFixed(3)+')');
    sg.addColorStop(.55,'rgba(255,250,242,'+(0.18*cel).toFixed(3)+')');
    sg.addColorStop(1,'rgba(255,250,242,0)');
    g.fillStyle=sg; g.fillRect(0,0,W,H);
  }
  if(wk==='thunder'){
    if(minTh.flash<=0&&tt>minTh.next){
      minTh={flash:.95,x:W*(.22+Math.random()*.56),y:H*(.30+Math.random()*.32),next:tt+3.8+Math.random()*5.2};
    }
    if(minTh.flash>0){
      var fl=minTh.flash, tc=dk?'195,212,255':'255,255,255';
      var tg=g.createRadialGradient(minTh.x,minTh.y,8,minTh.x,minTh.y,W*.58);
      tg.addColorStop(0,'rgba('+tc+','+(fl*(dk?.24:.44)).toFixed(3)+')');
      tg.addColorStop(.55,'rgba('+tc+','+(fl*(dk?.08:.16)).toFixed(3)+')');
      tg.addColorStop(1,'rgba('+tc+',0)');
      g.fillStyle=tg; g.fillRect(0,0,W,H);
      minTh.flash=Math.max(0,minTh.flash-dt*2.4);
    }
  }
  if(wk==='drizzle'||wk==='rain'||wk==='thunder'){
    var rc=wk==='drizzle'?Math.round(28*fx):wk==='thunder'?Math.round(74*fx):Math.round(56*fx);
    var sm=wk==='drizzle'?.62:wk==='thunder'?1.35:1, maxRad=Math.hypot(W,H)*.72;
    g.lineCap='round';
    for(var rj=0;rj<Math.min(minRains.length,rc);rj++){
      var r=minRains[rj]; r.z+=r.sp*sm*dt;
      if(r.z>1){ r.z=.04+Math.random()*.1; r.ang=Math.random()*6.283; }
      var rd1=Math.pow(r.z,1.9)*maxRad, rd2=Math.pow(Math.max(0,r.z-r.len*sm),1.9)*maxRad;
      var x1=cx+Math.cos(r.ang)*rd1, y1=cy+Math.sin(r.ang)*rd1, x2=cx+Math.cos(r.ang)*rd2, y2=cy+Math.sin(r.ang)*rd2;
      if(y1<H*.10&&y2<H*.10) continue;
      var ra=Math.sin(r.z*Math.PI)*(dk?.36:.30)*Math.min(1.1,fx);
      g.strokeStyle=(dk?'rgba(195,212,245,':'rgba(68,92,124,')+ra.toFixed(3)+')';
      g.lineWidth=.65+r.z*1.1; g.beginPath(); g.moveTo(x2,y2); g.lineTo(x1,y1); g.stroke();
    }
    var bc=wk==='drizzle'?3:6;
    for(var bi=0;bi<bc;bi++){
      var b=minBlooms[bi]; b.life+=b.sp*dt;
      if(b.life>1){ b.life=0; b.x=.12+Math.random()*.76; b.y=.18+Math.random()*.72; }
      var br=3+b.life*b.maxR, ba=(1-b.life)*.16*fx;
      g.strokeStyle=(dk?'rgba(215,228,255,':'rgba(80,105,138,')+ba.toFixed(3)+')';
      g.lineWidth=.9; g.beginPath(); g.arc(b.x*W,b.y*H,br,0,6.283); g.stroke();
    }
  }
  if(wk==='snow'){
    var sc=Math.min(minSnows.length,Math.round(48*fx)), sRad=Math.hypot(W,H)*.62;
    for(var si=0;si<sc;si++){
      var sn=minSnows[si]; sn.z+=sn.sp*dt;
      if(sn.z>1){ sn.z=.03; sn.ang=Math.random()*6.283; }
      var dst=Math.pow(sn.z,1.55)*sRad, wx2=Math.sin(tt*.9+sn.wob)*(10+sn.z*18)*wd, wy2=Math.cos(tt*.75+sn.wob)*(6+sn.z*12);
      var sx3=cx+Math.cos(sn.ang)*dst+wx2, sy3=cy+Math.sin(sn.ang)*dst+wy2;
      if(sy3<H*.10) continue;
      var rad3=sn.baseR*(.4+sn.z*2.0), sa3=Math.sin(sn.z*Math.PI)*(dk?.72:.85);
      var sgg=g.createRadialGradient(sx3,sy3,0,sx3,sy3,rad3*1.7);
      sgg.addColorStop(0,(dk?'rgba(238,244,255,':'rgba(255,255,255,')+sa3.toFixed(3)+')');
      sgg.addColorStop(1,(dk?'rgba(238,244,255,0)':'rgba(255,255,255,0)'));
      g.fillStyle=sgg; g.beginPath(); g.arc(sx3,sy3,rad3*1.7,0,6.283); g.fill();
    }
  }
  if(wk==='fog'){
    for(var fi=0;fi<minFogs.length;fi++){
      var fg=minFogs[fi]; fg.x+=fg.vx*wd*dt;
      if(fg.x>1+fg.rx) fg.x=-fg.rx; if(fg.x<-fg.rx) fg.x=1+fg.rx;
      var fx2=fg.x*W, fy2=fg.y*H, frx=fg.rx*W, fry=fg.ry*H, fc=dk?'190,202,224':'255,255,255';
      var fgg=g.createRadialGradient(fx2,fy2,6,fx2,fy2,frx);
      fgg.addColorStop(0,'rgba('+fc+','+((dk?.13:.48)*fx).toFixed(3)+')');
      fgg.addColorStop(1,'rgba('+fc+',0)');
      g.save(); g.translate(fx2,fy2); g.scale(1,fry/frx); g.translate(-fx2,-fy2);
      g.fillStyle=fgg; g.beginPath(); g.arc(fx2,fy2,frx,0,6.283); g.fill(); g.restore();
    }
  }
}
/* [位置:phone-sky2.js·天空帧循环] [app 打开/后台停帧] [2026-11-01 性能批 1：原来无论 app 开没开都一直 60fps 调度 rAF（app 里只是提前 return）；现在 app-open/后台直接不排帧。2026-11-01 二改：去掉 800ms 恢复轮询——关 app 由 closeApp 发 ph:appclose 事件恢复，回到前台由 visibilitychange 恢复，保证没有一个自己醒来的后台定时器] [注释时间 2026-11-01] */
function skyStart(){ if(SKYRUN||reduce) return; if(!canSky()) return; SKYRUN=true; last=0; requestAnimationFrame(frame); }
function frame(now){
  if(!canSky()){ SKYRUN=false; return; }
  requestAnimationFrame(frame);
  if(now-last<33) return; var dt=Math.min(.1,(now-last)/1000); last=now;
  if(D.querySelector('.tl-ov')) return;                    /* 时间线/全屏覆盖层打开时也停笔 */
  g.clearRect(0,0,W,H); var tt=(now-T0)/1000;
  if(isMin()){ drawMinFrame(dt,tt); return; }
  /* 水面波纹线（很淡，慢慢漂；2026-11-28 开启 WebGL 动态水波时让位，避免双层叠加） */
  var waterOn=!!(P.water&&P.water.active&&P.water.active());
  if(!waterOn){
  var wa=1+cur.rain*.6, wc=cur.night>.5?'176,194,255':'255,255,255', WV=[[.60,7,.0105,.34,.11],[.69,9,.0078,.27,.085],[.78,6,.0135,.42,.125],[.88,10,.0062,.22,.08]];
  g.lineWidth=1.2; g.lineCap='round';
  for(var w=0;w<WV.length;w++){ var V=WV[w], by=H*V[0]; g.beginPath();
    for(var xx=0;xx<=W+3;xx+=3){ var yy=by+Math.sin(xx*V[2]+tt*V[3])*V[1]*wa+Math.sin(xx*V[2]*2.3+tt*V[3]*.7)*V[1]*.4; xx===0?g.moveTo(xx,yy):g.lineTo(xx,yy); }
    g.strokeStyle='rgba('+wc+','+(V[4]*(cur.night>.5?.8:1)).toFixed(3)+')'; g.stroke(); }
  }
  /* 月前的雾：开启 WebGL 动态水波时由着色器流云倒影接管，避免扁平椭圆叠加 */
  var mA=mist*Math.min(1,cur.night*1.4);
  if(!waterOn&&mA>.04){ var MW=[[0,.6,1.0,.16,.95,9],[.37,1.15,.75,.12,.7,6],[.71,-.35,.85,.1,.55,7.5]];
    for(var mi=0;mi<MW.length;mi++){ var mw=MW[mi], len=W*mw[2], u=((mw[0]+tt/(mw[5]*10))%1), cx=moonX+90-u*(len+180), cy=moonY+mw[1]*40, ry=len*mw[3];
      g.save(); g.translate(cx,cy); g.scale(1,ry/(len/2)); var mg2=g.createRadialGradient(0,0,0,0,0,len/2);
      mg2.addColorStop(0,'rgba(206,208,238,'+(mA*.6*mw[4]).toFixed(3)+')'); mg2.addColorStop(.55,'rgba(196,200,234,'+(mA*.3*mw[4]).toFixed(3)+')'); mg2.addColorStop(1,'rgba(196,200,234,0)');
      g.fillStyle=mg2; g.beginPath(); g.arc(0,0,len/2,0,6.283); g.fill(); g.restore(); } }
  /* 月光倒影：开启 WebGL 动态水波时由着色器月亮像素折射接管 */
  if(!waterOn&&moonA>.05&&cur.night>.3){ g.lineCap='round';
    for(var k=0;k<26;k++){ var ky=H*(.6+k*.0135), kw=(3+k*.9)*(.5+.5*Math.sin(tt*.9+k*1.7)), kx=moonX+Math.sin(tt*.5+k*2.3)*(2+k*.4);
      g.strokeStyle='rgba(226,226,255,'+(moonA*.2*(1-k/30)*(.4+.6*Math.sin(tt*1.3+k*2.1))).toFixed(3)+')'; g.lineWidth=.8;
      g.beginPath(); g.moveTo(kx-kw,ky); g.lineTo(kx+kw,ky); g.stroke(); } }
  /* 手指点出的涟漪（开启 WebGL 动态水波时由着色器物理涟漪接管，不再叠画 2D 圆环） */
  for(var m=touchRips.length-1;m>=0;m--){ var tr=touchRips[m]; tr.t+=dt/tr.d; if(tr.t>=1){ touchRips.splice(m,1); continue; }
    if(waterOn) continue;
    var ez=1-Math.pow(1-tr.t,3), rc=cur.night>.5?'200,214,255':'255,255,255';
    for(var ri=0;ri<1;ri++){ var u=Math.max(0,Math.min(1,(tr.t-ri*.1)/(1-ri*.1))); if(u<=0) continue; var ue=1-Math.pow(1-u,3), rr=tr.R*ue*(1-ri*.22);
      g.strokeStyle='rgba('+rc+','+(Math.pow(1-u,1.6)*.3).toFixed(3)+')'; g.lineWidth=(1.9-ri*.5)*(1-u*.5); g.beginPath(); g.arc(tr.x,tr.y,rr,0,6.283); g.stroke(); }
    var gg=g.createRadialGradient(tr.x,tr.y,0,tr.x,tr.y,tr.R*ez*.8+1); gg.addColorStop(0,'rgba('+rc+','+((1-tr.t)*.07).toFixed(3)+')'); gg.addColorStop(1,'rgba('+rc+',0)'); g.fillStyle=gg; g.beginPath(); g.arc(tr.x,tr.y,tr.R*ez*.8+1,0,6.283); g.fill(); }
  /* 顶部的小光点：白天像水面反光，夜里是星星；开启 WebGL 动态水波时由着色器接管做水波折射倒影 */
  var sn=Math.round(3+6*cur.night), sa=Math.max(cur.star,cur.glint*.7);
  if(!waterOn&&sa>.03){
    for(var i=0;i<sn&&i<stars.length;i++){ var s=stars[i], tw=.5-.5*Math.cos(s.ph+tt*s.sp), a=sa*(.2+.8*tw), x=s.x*W, y=s.y*H;
      g.globalAlpha=a; g.fillStyle='rgba('+SC[s.c]+',1)'; g.beginPath(); g.arc(x,y,s.r,0,6.283); g.fill(); }
    g.globalAlpha=1;
  }
  if(drops.length){
    var dayC='108,136,186', nightC='214,226,255', k=cur.night, col=k>.5?nightC:dayC, slant=.22;
    g.lineWidth=1.1; g.lineCap='round';
    for(var j=0;j<drops.length;j++){ var d=drops[j]; d.y+=d.v*dt/H; d.x+=slant*d.v*dt/W*.5; if(d.y>1.05){ d.y=-.05; d.x=rnd(-.1,1.1); }
      var px=d.x*W, py=d.y*H; g.strokeStyle='rgba('+col+','+(d.a*(.5+.3*cur.rain)).toFixed(2)+')'; g.beginPath(); g.moveTo(px,py); g.lineTo(px-d.l*slant*.5,py-d.l); g.stroke(); }
    if(tt-lastRip>.16&&cur.rain>.15){ lastRip=tt; rips.push({x:rnd(.05,.95)*W,y:rnd(.45,.97)*H,t:0,R:rnd(10,26)}); }
    for(var r=rips.length-1;r>=0;r--){ var p=rips[r]; p.t+=dt/.95; if(p.t>=1){ rips.splice(r,1); continue; }
      g.strokeStyle='rgba('+col+','+((1-p.t)*.42).toFixed(2)+')'; g.lineWidth=1; g.beginPath(); g.ellipse(p.x,p.y,p.R*p.t,p.R*p.t*.4,0,0,6.283); g.stroke(); }
  }
  if(flakes.length){
    g.fillStyle='rgba(255,255,255,.85)';
    for(var q=0;q<flakes.length;q++){ var f=flakes[q]; f.y+=f.v*dt/H; f.x+=Math.sin(tt*.8+f.ph)*.012*dt*8; if(f.y>1.03){ f.y=-.03; f.x=rnd(0,1); }
      g.globalAlpha=.55+.4*Math.sin(f.ph+tt); g.beginPath(); g.arc(f.x*W,f.y*H,f.r,0,6.283); g.fill(); }
    g.globalAlpha=1;
  }
  if(cur.thunder){ if(!nextFlash) nextFlash=tt+rnd(6,14); if(tt>nextFlash){ nextFlash=tt+rnd(9,22); flash=1; } }
  if(flash>0){ flash=Math.max(0,flash-dt*3.2); L.flash.style.opacity=(flash>.5?flash*.5:flash*.2).toFixed(2); } else if(L.flash.style.opacity!=='0') L.flash.style.opacity='0';
}
skyStart();
document.addEventListener('visibilitychange',function(){ if(!document.hidden){ if(isMin()&&!document.documentElement.classList.contains('ph-unlocked')){ rollMinAtm(true); update(); } seed(); skyStart(); } else { SKYRUN=false; } });   /* 11-04：回前台顺手检查日期，跨零点换星空；11-27：极简锁屏回前台直接换新氛围 */
document.addEventListener('ph:appclose',skyStart);   /* 2026-11-01：关 app 恢复天空（不再轮询） */

update(true); loadWx();
/* [位置:phone-sky2.js·定时器] [后台/开 app 不空转] [hidden 时跳过天空重绘和天气拉取；2026-11-01 性能批 1 起 app 打开时也跳过（桌面不可见，回来下一拍重算就准）] [注释时间 2026-10-26；2026-11-01 加 app-open 守卫] */
setInterval(function(){ if(document.hidden||D.classList.contains('app-open')) return; update(); },15000); setInterval(function(){ if(document.hidden||D.classList.contains('app-open')) return; loadWx(); },TTL+30000);
P.sky={update:update,force:function(o){ force=o||{}; update(); },roll:function(){ rollMinAtm(false); if(isMin()) applyMinSky(env(),minDawn,minDusk,true); },state:function(){ return {wx:wx,cur:cur}; },reflect:function(){ return {moonCanvas:L.moon,moonPhase:lunePhase,moonX:moonX,moonY:moonY,moonA:moonA,W:W,H:H,stars:stars,starN:Math.round(3+6*cur.night),starA:Math.max(cur.star,cur.glint*.7),t0:T0}; }};
})();
