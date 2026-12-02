/* 小手机 · 设置的公共部分：P.settings（本机设置，别的页读）+ P.confirm（公共确认弹窗）+ 启动时应用主题色。
   2026-10-21：原来这里还注册了一份 'set' 设置页，但 phone-pages.js 里重写的 'set' 页（接后端）后加载、把它覆盖了，旧页面整份是死代码，已删；
   设置页现在只在 phone-pages.js 的 setHTML/setSetup。旧页面备份在 data/backups/mcp-session-20261021/phone-set.js.before-clean */
(function(){
"use strict";
var P=window.PH, D=P.D, $=P.$, esc=P.esc, buzz=P.buzz, toast=P.toast, anim=P.anim;
var KEY='ph.set.v1';
var DEF={vib:true,calm:false,theme:0,dayGap:60,nightGap:120,dayFrom:7,dayTo:23,weather:true,city:'',push:'bark',pushOn:true,dnd:true,imgKeep:2,sound:false};
var THEMES=[['冰蓝','#7d9ccf','#a9bfe6'],['雾紫','#9d8fd3','#c5bbe8'],['薄荷','#6fb3a8','#a6d6cd'],['蜜桃','#e096a9','#f1bfcb']];
var S=(function(){ var o=Object.assign({},DEF); try{ var j=JSON.parse(localStorage.getItem(KEY)||'null'); if(j) Object.assign(o,j); }catch(e){} return o; })();
function applyTheme(){ var t=THEMES[S.theme]||THEMES[0]; document.documentElement.style.setProperty('--acc',t[1]); document.documentElement.style.setProperty('--acc2',t[2]); }
applyTheme();
P.settings=S;
/* [位置:phone-set.js·P.chatStyle] [聊天主题注册表] [2026-10-31：入口=设置 → 主题 →「聊天主题」卡（月夜玻璃=bubble、极简=min），原「聊天样式」弹层入口随聊天外观页撤掉；聊天页打开时读一次；存本机 ph.chattheme.v1·style 段（2026-11-14 收拢，原 ph_chat_style 读时迁移）；以后别的聊天主题往 LIST 里加一项、在 phone-talk.js 里按 id 接上即可] [注释时间 2026-10-31 改] */
var CS_KEY='ph_chat_style';   /* [2026-11-14 收拢] 只剩旧键名常量给 get 的未迁移兜底用；读写主路走 P.chatTheme（ph.chattheme.v1·style 段） */
/* [位置:phone-set.js·P.appLayout] [App 整体布局注册表：小手机布局 vs 极简布局] [2026-11-23：把「整体布局」和「默认聊天风格」彻底拆开，互不干扰；老数据未存 layout 时按旧 style==='min' 无感兼容] [注释时间 2026-11-23] */
P.appLayout={LIST:[{id:'phone',name:'小手机布局',desc:'锁屏 · 桌面图标 · 玻璃卡片'},{id:'min',name:'极简布局',desc:'侧栏抽屉 · 纯净纸面外壳'}],
  get:function(){ var v=''; try{ var o=P.chatTheme.read(); if(o&&o.layout) v=String(o.layout); else { var st=(o?String(o.style||''):(localStorage.getItem(CS_KEY)||'')); v=(st==='min'?'min':'phone'); } }catch(e){} return v==='min'?'min':'phone'; },
  set:function(id,silent){ var v=(id==='min'?'min':'phone'); try{ P.chatTheme.save({layout:v}); }catch(e){} if(!silent&&P.themeSync) P.themeSync.touch(); },
  nameOf:function(id){ var v=id||P.appLayout.get(); return v==='min'?'极简布局':'小手机布局'; }};
/* [位置:phone-set.js·P.lockWall] [锁屏/桌面壁纸注册表：海面水波 vs 仰面天空] [2026-12-01：与整体布局彻底解绑，放进主题页自由选择；存本机 ph.lockwall.v1，未手动选过时按当前整体布局无感兼容（小手机→sea、极简→sky）；同步写 html[data-lockwall] 供 CSS/phone-sky2/phone-water 消费] [注释时间 2026-12-01] */
var LW_KEY='ph.lockwall.v1';
P.lockWall={
  LIST:[
    {id:'sea',name:'海面水波',desc:'动态水波 · 焦散光网 · 星月倒影'},
    {id:'sky',name:'仰面天空',desc:'仰视穹顶 · 银河流星 · 氛围缓变'}
  ],
  get:function(){
    var v='';
    try{ v=localStorage.getItem(LW_KEY)||''; }catch(e){}
    if(v==='sea'||v==='sky') return v;
    return (P.appLayout&&P.appLayout.get()==='min')?'sky':'sea';
  },
  apply:function(){
    var v=P.lockWall.get();
    document.documentElement.setAttribute('data-lockwall',v);
    if(P.appear&&P.appear.syncBar) P.appear.syncBar();
    if(P.sky&&P.sky.update) P.sky.update(true);
    if(P.water&&P.water.sync) P.water.sync();
  },
  set:function(id){
    var v=(id==='sky'?'sky':'sea');
    try{ localStorage.setItem(LW_KEY,v); }catch(e){}
    P.lockWall.apply();
  },
  nameOf:function(id){
    var v=id||P.lockWall.get();
    return v==='sky'?'仰面天空':'海面水波';
  }
};
P.lockWall.apply();
P.chatStyle={LIST:[{id:'bubble',name:'气泡',desc:'默认 · 蓝色气泡，头像和名字在气泡上方'},{id:'min',name:'极简',desc:'暖白 · Claude 风：无气泡，思考与工具穿插，逐字打字机'}],
  get:function(){ var v='bubble'; try{ var o=P.chatTheme.read(); v=(o?String(o.style||''):(localStorage.getItem(CS_KEY)||''))||'bubble'; }catch(e){} return P.chatStyle.LIST.some(function(x){ return x.id===v; })?v:'bubble'; },   /* [2026-11-14 收拢] 读统一存储 style 段（未迁移时兜底旧键），空值回 bubble，LIST 校验不变 */
  set:function(id,silent){ try{ P.chatTheme.save({style:id}); }catch(e){} if(!silent&&P.themeSync) P.themeSync.touch(); },   /* [2026-11-05 主题页自动保存：改了停手约 1 秒上云；silent=云端拉下来写本机时不回传] [2026-11-14 收拢] 写统一存储 style 段 */
  nameOf:function(id){ var x=P.chatStyle.LIST.filter(function(y){ return y.id===(id||P.chatStyle.get()); })[0]; return x?x.name:'气泡'; }};

/* [位置:phone-set.js·P.chatFont] [聊天页字体] [设置 → 主题 →「字体与字号」（2026-10-31：从聊天外观页挪进主题页）：中文字体、英文字体各选一个，只作用在聊天页（两种聊天主题通用）；存本机 ph.chattheme.v1·cn/en 段（2026-11-14 收拢，原 ph_chat_font_cn / ph_chat_font_en 读时迁移）；字体文件在 fonts/chat/，选了哪个才加载哪个（unicode-range 分块，用到哪些字才下哪些块，30 天缓存）；apply 把整套字体栈写到根节点 --cfont（聊天页正文/输入框/菜单）和 --cchain（思考行、工具行：英文固定 Inter），样式在 phone-talk.css 文末；别的页面以后要用这几款字体直接 font-family:var(--cfont) 即可] [注释时间 2026-10-22] */
(function(){
  /* [2026-11-14 第 24 条 b 收拢] 中英字体读写主路走 P.chatTheme（ph.chattheme.v1·cn/en 段），旧键 ph_chat_font_cn/en 读时迁移、首次保存成功后清除 */
  var SERIF='"PHSong","LXGW ZhiSong CL","Songti SC","Noto Serif CJK SC",serif', SANS='-apple-system,"Noto Sans CJK SC",sans-serif';
  var CN=[
    {id:'wenjin',name:'文津宋体',desc:'宋体 · 清秀，笔画细',fam:'"CF WenJin"',css:'fonts/chat/wenjin/f.css',tail:SERIF},
    {id:'zhisong',name:'霞鹜致宋',desc:'原来在用的 · 柔和文艺',fam:'"PHSong","LXGW ZhiSong CL"',tail:'"Songti SC","Noto Serif CJK SC",serif'},
    {id:'noserif',name:'思源宋体',desc:'宋体 · 稳，像书',fam:'"CF Noto Serif"',css:'fonts/chat/noserif/f.css',tail:SERIF},
    {id:'zhuque',name:'朱雀仿宋',desc:'仿宋 · 秀气',fam:'"CF Zhuque"',css:'fonts/chat/zhuque/f.css',tail:SERIF},
    {id:'pingfang',name:'苹方',desc:'苹果黑体 · 手机自带',fam:'"PingFang SC","Heiti SC"',tail:SANS},
    {id:'pingfang-light',name:'苹方 · 细体',desc:'苹果细黑体 · 轻盈清爽',fam:'"PingFang SC","Heiti SC"',tail:SANS,w:300},
    {id:'misans',name:'MiSans',desc:'黑体 · 清爽',fam:'"CF MiSans"',css:'fonts/chat/misans/f.css',tail:'"PingFang SC",'+SANS}];
  var EN=[
    {id:'none',name:'不指定',desc:'英文跟着中文字体走',fam:''},
    {id:'phhand',name:'PH Hand',desc:'Pocket 同款优雅英文手写体',fam:'"PH Hand"'},
    {id:'dancing',name:'Dancing Script',desc:'柔和连笔英文手写体',fam:'"PHTime"'},
    {id:'spectral',name:'Spectral',desc:'细、优雅',fam:'"CF Spectral"'},
    {id:'crimson',name:'Crimson Pro',desc:'偏小、秀气',fam:'"CF Crimson"'},
    {id:'newsreader',name:'Newsreader',desc:'最像 Claude 的回复字',fam:'"CF Newsreader"'}];
  var EN_CSS='fonts/chat/en/f.css', LP={};
  function pick(L,id){ for(var i=0;i<L.length;i++) if(L[i].id===id) return L[i]; return L[0]; }
  function raw(k){ try{ var o=P.chatTheme.read(); if(o) return String(o[k==='cn'?'cn':'en']||''); return localStorage.getItem(k==='cn'?'ph_chat_font_cn':'ph_chat_font_en'); }catch(e){ return null; } }   /* [2026-11-14 收拢] 读统一存储 cn/en 段（未迁移时兜底旧键），空值=未指定、由 pick 回缺省 */
  function link(href){ if(LP[href]) return LP[href];
    return LP[href]=new Promise(function(res){ var l=document.createElement('link'); l.rel='stylesheet'; l.href=href; l.onload=l.onerror=function(){ res(); }; document.head.appendChild(l); }); }
  P.chatFont={CN:CN,EN:EN,
    get:function(k){ return pick(k==='cn'?CN:EN,raw(k)).id; },
    item:function(k,id){ return pick(k==='cn'?CN:EN,id||P.chatFont.get(k)); },
    nameOf:function(k){ return P.chatFont.item(k).name; },
    /* 弹层里每个选项用自己的字体显示：双引号换成单引号才能放进 style 属性 */
    famAttr:function(k,id){ var x=P.chatFont.item(k,id), f=x.fam?x.fam+',':''; return (f+(k==='cn'?x.tail:'serif')).replace(/"/g,"'"); },
    preload:function(k){ var L=k==='cn'?CN:EN; link(EN_CSS); L.forEach(function(x){ if(x.css) link(x.css); }); },
    set:function(k,id,silent){ try{ P.chatTheme.save(k==='cn'?{cn:id}:{en:id}); }catch(e){} P.chatFont.apply(); if(!silent&&P.themeSync) P.themeSync.touch(); },   /* [2026-11-05 同 chatStyle.set：自动保存并上云，silent=云端写回不回传] [2026-11-14 收拢] 写统一存储 cn/en 段 */
    apply:function(){ var cn=P.chatFont.item('cn'), en=P.chatFont.item('en'); link(EN_CSS); if(cn.css) link(cn.css);
      var s=document.documentElement.style;
      s.setProperty('--cfont',(en.fam?en.fam+',':'')+cn.fam+','+cn.tail);
      s.setProperty('--cchain','"CF Inter",'+cn.fam+','+cn.tail);
      s.setProperty('--cweight',String(cn.w||400)); }};
  P.chatFont.apply();

  /* [位置:phone-set.js·P.globalFont] [全局界面字体：大标题 / 正文与列表项 / 副标题与提示字 / 英文与数字] [2026-11-28：与聊天页字体（P.chatFont）彻底拆开；四档各自独立存本机 ph.gfont.v1，空值=跟随默认，不覆盖聊天页正文与 Pocket 手写体] [注释时间 2026-11-28] */
  var GF_KEY='ph.gfont.v1';
  var GF_CN=[
    {id:'default',name:'跟随默认',desc:'保持界面原本默认字体',fam:'',tail:''},
    {id:'pingfang-ultralight',name:'苹方 · 纤细',desc:'苹果纤细黑体 · 轻盈克制',fam:'"PingFang SC","Heiti SC"',tail:SANS,w:200}
  ].concat(CN);
  var GF_EN=[
    {id:'default',name:'跟随默认',desc:'跟随中文或系统默认数字字体',fam:''},
    {id:'inter',name:'Inter',desc:'现代无衬线 · 清晰利落',fam:'"CF Inter"'}
  ].concat(EN.filter(function(x){ return x.id!=='none'; }));
  var GF_SLOTS=[
    {key:'title',name:'大标题',desc:'页面顶栏、弹窗标题、大号主标题',kind:'cn',samp:'主题与外观'},
    {key:'body',name:'正文与列表项',desc:'设置行主文字、按钮、输入框',kind:'cn',samp:'这是一段常规界面文字与列表项'},
    {key:'sub',name:'副标题与提示字',desc:'说明小灰字、分组小标、时间与占位提示',kind:'cn',samp:'动态水波 · 23:40 · 随手取用的工具与记录'},
    {key:'en',name:'英文与数字',desc:'界面英文标签、日期数字与计数',kind:'en',samp:'together since 2026.07.02 · 177'}
  ];
  var GF_WEIGHTS=[
    {id:'',name:'默认'},
    {id:'200',name:'纤细'},
    {id:'300',name:'细体'},
    {id:'400',name:'常规'},
    {id:'500',name:'中等'},
    {id:'600',name:'半粗'}
  ];
  var GF_WS_MAP={
    'default':['','200','300','400','500','600'],
    'pingfang':['','200','300','400','500','600'],
    'pingfang-light':['','200','300','400','500','600'],
    'pingfang-ultralight':['','200','300','400','500','600'],
    'inter':['','400','600'],
    'spectral':['','400','600'],
    'crimson':['','400','600'],
    'newsreader':['','400','500'],
    'phhand':['','400'],
    'dancing':['','400']
  };
  function gfAllowedWeights(id){ return GF_WS_MAP[id]||['','400']; }
  function gfRead(){
    var o={title:'default',body:'default',sub:'default',en:'default',w:{title:'',body:'',sub:'',en:''}};
    try{
      var j=JSON.parse(localStorage.getItem(GF_KEY)||'null');
      if(j&&typeof j==='object'){
        GF_SLOTS.forEach(function(sl){
          if(j[sl.key]) o[sl.key]=String(j[sl.key]);
          if(j.w&&j.w[sl.key]) o.w[sl.key]=String(j.w[sl.key]);
        });
      }
    }catch(e){}
    return o;
  }
  function gfSave(o){ try{ localStorage.setItem(GF_KEY,JSON.stringify(o)); }catch(e){} }
  function gfList(kind){ return kind==='en'?GF_EN:GF_CN; }
  function gfItem(kind,id){ return pick(gfList(kind),id||'default'); }
  function gfWeightName(val){
    for(var i=0;i<GF_WEIGHTS.length;i++) if(GF_WEIGHTS[i].id===String(val||'')) return GF_WEIGHTS[i].name;
    return '默认';
  }
  P.globalFont={
    SLOTS:GF_SLOTS, CN:GF_CN, EN:GF_EN, WEIGHTS:GF_WEIGHTS,
    getAll:gfRead,
    get:function(key){ return gfRead()[key]||'default'; },
    getWeight:function(key){ return (gfRead().w&&gfRead().w[key])||''; },
    allowedWeights:function(key,id){
      var fid=id||P.globalFont.get(key);
      return gfAllowedWeights(fid);
    },
    weightName:gfWeightName,
    item:function(kind,id){ return gfItem(kind,id); },
    nameOf:function(key){
      var sl=GF_SLOTS.filter(function(x){ return x.key===key; })[0];
      if(!sl) return '跟随默认';
      var st=gfRead(), nm=gfItem(sl.kind,st[key]).name, w=st.w&&st.w[key];
      return w?(nm+' · '+gfWeightName(w)):nm;
    },
    famAttr:function(kind,id){
      var x=gfItem(kind,id);
      if(x.id==='default') return 'var(--sans)';
      var f=x.fam?x.fam+',':'';
      return (f+(kind==='cn'?x.tail:'-apple-system,sans-serif')).replace(/"/g,"'");
    },
    preload:function(kind){ var L=gfList(kind); link(EN_CSS); L.forEach(function(x){ if(x.css) link(x.css); }); },
    summary:function(){
      var st=gfRead(), cnt=0, last='';
      GF_SLOTS.forEach(function(sl){
        var hasF=st[sl.key]&&st[sl.key]!=='default', hasW=!!(st.w&&st.w[sl.key]);
        if(hasF||hasW){ cnt++; last=P.globalFont.nameOf(sl.key); }
      });
      if(!cnt) return '默认';
      if(cnt===1) return last;
      return '已自定 '+cnt+' 项';
    },
    set:function(key,id){
      var st=gfRead(), nid=id||'default';
      st[key]=nid;
      if(st.w&&st.w[key]&&gfAllowedWeights(nid).indexOf(st.w[key])<0) st.w[key]='';
      gfSave(st); P.globalFont.apply();
    },
    setWeight:function(key,w){
      var st=gfRead(), nw=String(w||'');
      if(nw&&gfAllowedWeights(st[key]||'default').indexOf(nw)<0) return;
      if(!st.w) st.w={}; st.w[key]=nw; gfSave(st); P.globalFont.apply();
    },
    reset:function(){
      gfSave({title:'default',body:'default',sub:'default',en:'default',w:{title:'',body:'',sub:'',en:''}}); P.globalFont.apply();
    },
    apply:function(){
      var st=gfRead(), r=document.documentElement, s=r.style;
      var enIt=gfItem('en',st.en), enFam=(enIt.id!=='default'&&enIt.fam)?enIt.fam:'';
      if(enFam){ link(EN_CSS); s.setProperty('--gf-en',enFam+',var(--sans)'); s.setProperty('--hnum',enFam+',var(--sans)'); r.setAttribute('data-gf-en','1'); }
      else { s.removeProperty('--gf-en'); s.removeProperty('--hnum'); r.removeAttribute('data-gf-en'); }
      var enW=(st.w&&st.w.en)||'';
      if(enW){ s.setProperty('--gf-en-w',enW); r.setAttribute('data-gf-en-w','1'); }
      else { s.removeProperty('--gf-en-w'); r.removeAttribute('data-gf-en-w'); }
      ['title','body','sub'].forEach(function(k){
        var it=gfItem('cn',st[k]), customW=(st.w&&st.w[k])||'';
        if(it.id!=='default'&&it.fam){
          if(it.css) link(it.css);
          s.setProperty('--gf-'+k,(enFam?enFam+',':'')+it.fam+','+it.tail);
          r.setAttribute('data-gf-'+k,'1');
        }else{
          s.removeProperty('--gf-'+k);
          r.removeAttribute('data-gf-'+k);
        }
        var effW=customW||(it.w?String(it.w):'');
        if(effW){ s.setProperty('--gf-'+k+'-w',effW); r.setAttribute('data-gf-'+k+'-w','1'); }
        else { s.removeProperty('--gf-'+k+'-w'); r.removeAttribute('data-gf-'+k+'-w'); }
      });
    }
  };
  P.globalFont.apply();
})();

/* ---- 公共：确认弹窗 ---- */
P.confirm=function(win,o,ok){
  var el=document.createElement('div'); el.className='st-alert';
  /* [位置:phone-set.js·P.confirm 按钮顺序] [取消在左、执行在右（不再按危险分位）] [11-13 定「危险在左、取消在右」；11-14 00:45 修：原实现不分危险一律把主按钮放左，非危险确认（重启/启动这类）与打开它的按钮位置相反，容易误点取消且无提示；改成按 o.danger 分位，与 phone-pages.js·confirmBox 同一规则] [注释时间 2026-11-13；2026-11-14 改；2026-11-16 再改：同 phone-pages.js·confirmBox，执行键一律在右，o.danger 只决定颜色] */
  var bOk='<button class="go tap'+(o.danger?' danger':'')+'">'+esc(o.ok||'好')+'</button>', bNo='<button class="no tap">取消</button>';
  el.innerHTML='<div class="scrim"></div><div class="box glass"><b>'+esc(o.title)+'</b><p>'+esc(o.msg||'')+'</p><div class="bt">'+(bNo+bOk)+'</div></div>';
  win.appendChild(el); requestAnimationFrame(function(){ requestAnimationFrame(function(){ el.classList.add('show'); }); });
  function close(){ el.classList.remove('show'); setTimeout(function(){ el.remove(); },320); }
  el.querySelector('.scrim').addEventListener('click',close); el.querySelector('.no').addEventListener('click',close);
  el.querySelector('.go').addEventListener('click',function(){ close(); buzz(10); ok&&ok(); });
  buzz(6);
};
/* [位置:phone-set.js·P.appear] [外观：跟随时间 / 一直白天 / 一直夜晚] [主题页选，存本机 ph_appear；「跟随时间」读天空层的 data-night（按日出日落算），天空层还没算出来之前按 19:00~06:00 兜底；夜里 #device 加 data-theme="dark"，颜色全在 phone-dark.css；切换时 #device 临时带 ap-fade 做 0.45 秒颜色过渡] [注释时间 2026-10-22] */
var AP_KEY='ph_appear', apMode=(function(){ var v=''; try{ v=localStorage.getItem(AP_KEY)||''; }catch(e){} return v==='day'||v==='night'?v:'auto'; })(), apDark=null, apTimer=0;
function apWant(){ if(apMode==='night') return true; if(apMode==='day') return false; if(D.hasAttribute('data-night')) return true; if(P.skyReady) return false; var h=new Date().getHours(); return h>=19||h<6; }
/* [位置:phone-set.js·apSyncBar] [状态栏 theme-color 同步] [2026-11-27：状态栏只跟随全局主题（极简布局夜间 #09090b / 日间 #f3f3f1，气泡小手机布局夜间 #0f121b / 日间 #e6eef8），不再受局部聊天样式或抽屉开关干扰，并用重建 meta 节点强制 iOS Safari/PWA 重绘] */
var _lastBarC='';
function apSyncBar(){ var d=!!apDark, root=document.documentElement; root.classList.toggle('ph-dark',d);
  var isMinLay=root.classList.contains('min-layout')||(!root.classList.contains('wide')&&(P.appLayout?P.appLayout.get()==='min':(P.chatStyle&&P.chatStyle.get()==='min')));
  var isLocked=!root.classList.contains('ph-unlocked')&&!root.classList.contains('wide');
  var useSkyBar=isLocked?(P.lockWall?P.lockWall.get()==='sky':root.getAttribute('data-lockwall')==='sky'):isMinLay;
  var c=d?(useSkyBar?'#09090b':'#0f121b'):(useSkyBar?'#f3f3f1':'#e6eef8');
  if(c!==_lastBarC){
    _lastBarC=c;
    var oldM=document.querySelector('meta[name="theme-color"]');
    var nm=document.createElement('meta'); nm.name='theme-color'; nm.content=c;
    if(oldM&&oldM.parentNode){ oldM.parentNode.replaceChild(nm,oldM); } else if(document.head){ document.head.appendChild(nm); }
  }
  root.style.backgroundColor=c;
  if(document.body) document.body.style.backgroundColor=c; }
function apSync(){ var d=apWant(); if(d===apDark){ apSyncBar(); return; } var first=apDark===null; apDark=d;
  if(!first){ D.classList.add('ap-fade'); clearTimeout(apTimer); apTimer=setTimeout(function(){ D.classList.remove('ap-fade'); },480); }
  if(d) D.setAttribute('data-theme','dark'); else D.removeAttribute('data-theme');
  apSyncBar();
  if(P.sky&&P.sky.update) P.sky.update();
  if(P.bubble&&P.bubble.refresh) P.bubble.refresh(); }
P.appear={LIST:[['auto','跟随时间'],['day','白天'],['night','夜晚']],get:function(){ return apMode; },isDark:function(){ return !!apDark; },sync:apSync,syncBar:apSyncBar,
  set:function(m){ apMode=m==='day'||m==='night'?m:'auto'; try{ localStorage.setItem(AP_KEY,apMode); }catch(e){} apSync(); }};
apSync();
if(S.calm) D.classList.add('calm');
})();
