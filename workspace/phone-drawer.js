/* [位置:phone-drawer.js·整个文件] [极简主题全局布局：聊天为根 + 左侧栏抽屉 + 极简设置页] [仅在非宽屏且 P.chatStyle==='min' 时激活；月夜玻璃与宽屏双栏完全不走这里] [注释时间 2026-11-19] */
(function(){
"use strict";
var P=window.PH; if(!P||!P.D) return;
var D=P.D, $=P.$, buzz=P.buzz||function(){}, toast=P.toast||function(){};
var root=document.documentElement;
if(root.classList.contains('wide')) return;

function isMin(){
  try{ return !!(P.appLayout?P.appLayout.get()==='min':(P.chatStyle&&P.chatStyle.get()==='min')); }catch(e){ return false; }
}
if(!isMin()) return;

root.classList.add('min-layout');
if(P.appear&&P.appear.syncBar) P.appear.syncBar();
if(P.appear&&P.appear.syncBar) P.appear.syncBar();
/* 极简主题除聊天页外统一加载思源宋体 */
(function(){
  if(!document.querySelector('link[href*="fonts/chat/noserif/f.css"]')){
    var l=document.createElement('link'); l.rel='stylesheet'; l.href='fonts/chat/noserif/f.css'; document.head.appendChild(l);
  }
})();

var LAST_SID_K='ph.min.last_sid';
function getLastSid(){ try{ return localStorage.getItem(LAST_SID_K)||''; }catch(e){ return ''; } }
function setLastSid(id){ try{ if(id) localStorage.setItem(LAST_SID_K,id); }catch(e){} }

var drawer=null, csWin=null, meHost=null, isOpen=false, metaFreshAt=0;

function svg(d){ return '<svg viewBox="0 0 24 24">'+d+'</svg>'; }
var IC={
  chev:svg('<path d="m9 6 6 6-6 6"/>'),
  find:svg('<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>'),
  more:svg('<circle cx="5" cy="12" r="1.5" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none"/><circle cx="19" cy="12" r="1.5" fill="currentColor" stroke="none"/>'),
  pen:svg('<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/>'),
  cam:svg('<path d="M4 8h3l2-2h6l2 2h3a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2z"/><circle cx="12" cy="13" r="3.5"/>'),
  grid:svg('<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>'),
  world:svg('<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/>'),
  book:svg('<path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H20v18H6.5A2.5 2.5 0 0 1 4 18.5z"/><path d="M4 18.5A2.5 2.5 0 0 1 6.5 16H20"/>'),
  ok:svg('<path d="M9 11l3 3L22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/>'),
  diary:svg('<path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H20v18H6.5A2.5 2.5 0 0 1 4 18.5z"/><path d="M12 14.5s-3.2-2-3.2-4.2a1.8 1.8 0 0 1 3.2-1.1 1.8 1.8 0 0 1 3.2 1.1c0 2.2-3.2 4.2-3.2 4.2z"/>'),
  proj:svg('<path d="M3.5 7.5a2 2 0 0 1 2-2h4.2l1.8 2h7a2 2 0 0 1 2 2v7.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/>'),
  arch:svg('<rect x="3" y="4" width="18" height="4" rx="1.2"/><path d="M5 8v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8M10 12h4"/>'),
  set:svg('<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>')
};

function getSign(){ try{ return localStorage.getItem('ph.me.sign')||'今天也在认真生活 ✦'; }catch(e){ return '今天也在认真生活 ✦'; } }

/* [位置:phone-drawer.js·抽屉菜单项持久化排序] [长按可排序] [2026-11-23：全部 15 个入口统一走持久化顺序 ph.min.drawer.order，前 3 项常显在顶部，其余收在「更多」里；长按 420ms 浮起可上下拖拽重排] */
var DR_ORD_K='ph.min.drawer.order';
/* [位置:phone-drawer.js·drawerCatalog] [Pocket 应用目录与英文副标] [11-28：15 个应用补齐英文副标 en，供 Pocket 抽屉手写体灰字展示与搜索过滤] [注释时间 2026-11-28] */
/* [位置:phone-drawer.js·PK_SOLAR] [Pocket 十五项应用的 Solar Broken 断线风图标] [11-28：仅放进 Pocket 抽屉每一项前面，侧栏外层图标保持原样] [注释时间 2026-11-28] */
var PK_SOLAR={
  perm:'<svg viewBox="0 0 24 24" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-linecap="round" stroke-width="1.5"><path d="M21.7029 11C21.9658 11.4639 22.0577 11.8786 21.9655 12.3049C21.7215 13.4335 20.3367 13.9537 17.5673 14.9943L15.6501 15.7146C14.9084 15.9933 14.5375 16.1326 14.2513 16.3805C14.126 16.489 14.0139 16.6119 13.9172 16.7466C13.6964 17.0543 13.5913 17.4366 13.3809 18.2012C12.9024 19.9401 12.6632 20.8096 12.0936 21.1347C11.8535 21.2717 11.5819 21.3435 11.3056 21.3431C10.6499 21.3421 10.0128 20.7044 8.7387 19.429L4.622 15.3081C3.35593 14.0408 2.7229 13.4071 2.71878 12.7552C2.717 12.4734 2.79017 12.1962 2.93078 11.9521C3.25602 11.3873 4.11914 11.1494 5.84536 10.6735C6.61125 10.4623 6.99418 10.3567 7.30199 10.1351C7.4401 10.0357 7.56573 9.91994 7.67614 9.79038C7.92221 9.50164 8.05898 9.12835 8.33252 8.38178L9.02697 6.48636C10.053 3.68593 10.566 2.28571 11.6976 2.03606C12.8291 1.78641 13.8826 2.84101 15.9897 4.9502L18.5369 7.5"/><path d="M2 21.9998L6.65323 17.3418"/></g></svg>',
  theme:'<svg viewBox="0 0 24 24" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-linecap="round" stroke-width="1.5"><path d="M2 8V6C2 4.59987 2 3.8998 2.27248 3.36502C2.51217 2.89462 2.89462 2.51217 3.36502 2.27248C3.8998 2 4.59987 2 6 2C7.40013 2 8.1002 2 8.63498 2.27248C9.10538 2.51217 9.48783 2.89462 9.72752 3.36502C10 3.8998 10 4.59987 10 6V18C10 19.4001 10 20.1002 9.72752 20.635C9.48783 21.1054 9.10538 21.4878 8.63498 21.7275C8.1002 22 7.40013 22 6 22C4.59987 22 3.8998 22 3.36502 21.7275C2.89462 21.4878 2.51217 21.1054 2.27248 20.635C2 20.1002 2 19.4001 2 18V12"/><path d="M7 19H5"/><path d="M13.3137 4.929L11.1716 7.07109C10.5935 7.64915 10.3045 7.93818 10.1522 8.30573C10 8.67327 10 9.08202 10 9.89952L10 19.5564L18.9705 10.5859C19.9606 9.59581 20.4556 9.10079 20.6411 8.52997C20.8042 8.02786 20.8042 7.48699 20.6411 6.98489C20.4556 6.41406 19.9606 5.91904 18.9705 4.929C17.9805 3.93896 17.4855 3.44394 16.9146 3.25847C16.4125 3.09532 15.8717 3.09532 15.3695 3.25847C14.7987 3.44394 14.3037 3.93896 13.3137 4.929Z"/><path d="M6 22L13 22M15.5586 14H18C19.4001 14 20.1002 14 20.635 14.2725C21.1054 14.5122 21.4878 14.8946 21.7275 15.365C22 15.8998 22 16.5999 22 18C22 19.4001 22 20.1002 21.7275 20.635C21.4878 21.1054 21.1054 21.4878 20.635 21.7275C20.1002 22 19.4001 22 18 22H17"/></g></svg>',
  diary:'<svg viewBox="0 0 24 24" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-linecap="round" stroke-width="1.5"><path d="M5 9L9 10"/><path d="M5 13L9 14"/><path d="M19 13L15 14"/><path d="M19 5.5V9.51029C19 9.78587 19 9.92366 18.9051 9.97935C18.8103 10.035 18.6806 9.97343 18.4211 9.85018L17.1789 9.26011C17.0911 9.21842 17.0472 9.19757 17 9.19757C16.9528 9.19757 16.9089 9.21842 16.8211 9.26011L15.5789 9.85018C15.3194 9.97343 15.1897 10.035 15.0949 9.97935C15 9.92366 15 9.78587 15 9.51029V6.95002"/><path stroke-linejoin="round" d="M22 10.5384V16.1436C22 17.2546 21.094 18.1535 19.9851 18.2228C19.0157 18.2835 17.8767 18.402 17 18.6334C15.9185 18.9187 14.6271 19.5365 13.6276 20.0692C12.6148 20.6091 11.3852 20.6091 10.3724 20.0692C9.37293 19.5365 8.08145 18.9187 7 18.6334C6.12329 18.402 4.98428 18.2835 4.01486 18.2228C2.90605 18.1535 2 17.2546 2 16.1436V14M22 7V4.93319C22 3.86075 21.1538 2.98041 20.082 3.01775C18.9534 3.05706 17.5469 3.17403 16.5 3.48744C15.5924 3.75916 14.5353 4.30418 13.6738 4.80275C12.6355 5.40367 11.3428 5.43624 10.2823 4.87546C9.29611 4.35401 8.04921 3.76431 7 3.48744C6.11349 3.25351 4.95877 3.1349 3.9824 3.07489C2.8863 3.00752 2 3.89963 2 4.9978V10.5707"/><path stroke-linejoin="round" d="M12 5.27454V20.4743"/></g></svg>',
  posts:'<svg viewBox="0 0 24 24" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-linecap="round" stroke-width="1.5"><circle cx="12" cy="13" r="3"/><path d="M3.0001 13L3.0001 12.9981C3.0001 10.1905 3.0001 8.78661 3.67407 7.77794C3.96591 7.34118 4.34091 6.96618 4.77767 6.67434C5.78656 6.00022 7.19103 6.00022 9.99995 6.00022H14C16.8089 6.00022 18.2133 6.00022 19.2222 6.67434C19.659 6.96618 20.034 7.34118 20.3258 7.77794C21 8.78683 21.0001 10.1911 21.0001 13C21.0001 15.8089 21.0001 17.2134 20.326 18.2223C20.0341 18.659 19.6591 19.034 19.2224 19.3259C18.2135 20 16.809 20 14.0001 20H10.0001C7.19117 20 5.78671 20 4.77782 19.3259C4.34106 19.034 3.96605 18.659 3.67422 18.2223C3.44239 17.8753 3.29028 17.4816 3.19049 17"/><path d="M18 10H17.5"/><path d="M14.5 3.5H9.5"/></g></svg>',
  album:'<svg viewBox="0 0 24 24" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-linecap="round" stroke-width="1.5"><circle cx="16" cy="8" r="2"/><path d="M5 13.307L5.81051 12.5542C6.73658 11.6941 8.18321 11.7424 9.04988 12.6623L11.6974 15.4727C12.2356 16.0439 13.1166 16.1209 13.7457 15.6516C14.6522 14.9753 15.9144 15.0522 16.7322 15.8334L19 18"/><path d="M22 12C22 16.714 22 19.0711 20.5355 20.5355C19.0711 22 16.714 22 12 22C7.28595 22 4.92893 22 3.46447 20.5355C2 19.0711 2 16.714 2 12C2 7.28595 2 4.92893 3.46447 3.46447C4.92893 2 7.28595 2 12 2C16.714 2 19.0711 2 20.5355 3.46447C21.5093 4.43821 21.8356 5.80655 21.9449 8"/></g></svg>',
  world:'<svg viewBox="0 0 24 24" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-linecap="round" stroke-width="1.5"><path d="M8 5.07026C9.17669 4.38958 10.5429 4 12 4C16.4183 4 20 7.58172 20 12C20 16.4183 16.4183 20 12 20C7.58172 20 4 16.4183 4 12C4 10.5429 4.38958 9.17669 5.07026 8"/><path stroke-linejoin="round" d="M13.8309 14.9264C8.40242 17.8185 3.18203 18.8529 2.17085 17.2367C1.63758 16.3844 2.38148 14.9651 4 13.3897M17.8486 6.19085C19.8605 5.81929 21.3391 5.98001 21.8291 6.76327C22.6266 8.03781 20.5682 10.5801 17 13.0164"/></g></svg>',
  wf:'<svg viewBox="0 0 24 24" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-linecap="round" stroke-width="1.5"><path d="M22 12C22 12 21.0071 12.8907 19.0212 13.6851L16.2127 14.8085C14.2268 15.6028 13.2339 16 12 16C10.7661 16 9.77318 15.6028 7.7873 14.8085L4.97883 13.6851C2.99294 12.8907 2 12 2 12"/><path d="M2 16C2 16 2.99294 16.8907 4.97883 17.6851L7.7873 18.8085C9.77318 19.6028 10.7661 20 12 20C12.9539 20 13.7639 19.7626 15 19.2878M19.0212 17.6851C21.0071 16.8907 22 16 22 16"/><path d="M4.97883 6.31492C2.99294 7.10927 2 7.50645 2 8C2 8.49355 2.99294 8.89073 4.97883 9.68508L7.7873 10.8085C9.77318 11.6028 10.7661 12 12 12C13.2339 12 14.2268 11.6028 16.2127 10.8085L19.0212 9.68508C21.0071 8.89073 22 8.49355 22 8C22 7.50645 21.0071 7.10927 19.0212 6.31492L16.2127 5.19153C14.2268 4.39718 13.2339 4 12 4C11.0461 4 10.2361 4.2374 9 4.71221"/></g></svg>',
  jot:'<svg viewBox="0 0 24 24" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-linecap="round" stroke-width="1.5"><path d="M2 12C2 16.714 2 19.0711 3.46447 20.5355C4.92893 22 7.28595 22 12 22C16.714 22 19.0711 22 20.5355 20.5355C22 19.0711 22 16.714 22 12V10.5M13.5 2H12C7.28595 2 4.92893 2 3.46447 3.46447C2.49073 4.43821 2.16444 5.80655 2.0551 8"/><path d="M17.5625 10.3304L20.5449 7.34795L21.1938 6.69914C22.2687 5.62415 22.2687 3.88124 21.1938 2.80624C20.1188 1.73125 18.3759 1.73125 17.3009 2.80624L16.652 3.45506M16.652 3.45506C16.652 3.45506 16.7331 4.83379 17.9497 6.05032C19.1662 7.26685 20.5449 7.34795 20.5449 7.34795M16.652 3.45506L10.6872 9.41993C10.2832 9.82394 10.0812 10.0259 9.90743 10.2487C9.70249 10.5114 9.52679 10.7957 9.38344 11.0965C9.26191 11.3515 9.17157 11.6225 8.99089 12.1646L8.41242 13.9M8.41242 13.9L8.03811 15.0229C7.9492 15.2897 8.01862 15.5837 8.21744 15.7826C8.41626 15.9814 8.71035 16.0508 8.97709 15.9619L10.1 15.5876L11.8354 15.0091C12.3775 14.8284 12.6485 14.7381 12.9035 14.6166C13.2043 14.4732 13.4886 14.2975 13.7513 14.0926C13.9741 13.9188 14.1761 13.7168 14.5801 13.3128M10.1 15.5876L8.41242 13.9"/></g></svg>',
  note:'<svg viewBox="0 0 24 24" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-linecap="round" stroke-width="1.5"><path d="M8 7H16"/><path d="M8 10.5H13"/><path d="M10 22C7.17157 22 5.75736 22 4.87868 21.1213C4 20.2426 4 18.8284 4 16V8C4 5.17157 4 3.75736 4.87868 2.87868C5.75736 2 7.17157 2 10 2H14C16.8284 2 18.2426 2 19.1213 2.87868C20 3.75736 20 5.17157 20 8M14 22C16.8284 22 18.2426 22 19.1213 21.1213C20 20.2426 20 18.8284 20 16V12"/><path d="M20 16H7.89778C6.96781 16 6.50282 16 6.12132 16.1022C5.08604 16.3796 4.2774 17.1883 4 18.2235"/><path d="M19.9239 19H8"/></g></svg>',
  cal:'<svg viewBox="0 0 24 24" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-linecap="round" stroke-width="1.5"><path d="M14 21.75H10C6.22876 21.75 4.34315 21.75 3.17157 20.5784C2 19.4069 2 17.5212 2 13.75V11.75C2 7.97876 2 6.09315 3.17157 4.92157C4.34315 3.75 6.22876 3.75 10 3.75H14C17.7712 3.75 19.6569 3.75 20.8284 4.92157C22 6.09315 22 7.97876 22 11.75V13.75C22 17.5212 22 19.4069 20.8284 20.5784C20.1752 21.2316 19.3001 21.5206 18 21.6485"/><path d="M7 3.78496V2.25"/><path d="M17 3.78496V2.25"/><path d="M21.965 8.75H16.6249H10.7499M5.87488 8.75H2.03485"/><path stroke-linejoin="round" d="M17 12.75H17.0001"/><path stroke-linejoin="round" d="M12 12.75H12.0001"/><path stroke-linejoin="round" d="M7 12.75H7.0001"/><path stroke-linejoin="round" d="M17 16.7734H17.0001"/><path stroke-linejoin="round" d="M12 16.7734H12.0001"/><path stroke-linejoin="round" d="M7 16.7734H7.0001"/></g></svg>',
  trace:'<svg viewBox="0 0 24 24" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-linecap="round" stroke-width="1.5"><path d="M2 5.25732C2 3.45835 3.567 2 5.5 2C7.433 2 9 3.45835 9 5.25732C9 7.04219 7.88292 9.12497 6.14003 9.86978C5.73374 10.0434 5.26626 10.0434 4.85997 9.86978C3.11708 9.12497 2 7.04219 2 5.25732Z"/><path d="M15 17.2573C15 15.4584 16.567 14 18.5 14C20.433 14 22 15.4584 22 17.2573C22 19.0422 20.8829 21.125 19.14 21.8698C18.7337 22.0434 18.2663 22.0434 17.86 21.8698C16.1171 21.125 15 19.0422 15 17.2573Z"/><path stroke-linejoin="round" d="M11.9997 5H16.1316C18.1325 5 18.8934 7.61309 17.2054 8.68732L13.5712 11M11.9997 19H7.86784C5.86695 19 5.10602 16.3869 6.7941 15.3127L10.4283 13M10.4997 20.5L11.9997 19L10.4997 17.5"/><path stroke-linejoin="round" d="M5.5 5.5H5.5001"/><path stroke-linejoin="round" d="M18.5088 17.5H18.5089"/></g></svg>',
  wake:'<svg viewBox="0 0 24 24" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-linecap="round" stroke-width="1.5"><path stroke-linejoin="round" d="M12 9V13L14.5 15.5"/><path stroke-linejoin="round" d="M3.5 4.5L7.50002 2"/><path stroke-linejoin="round" d="M20.5 4.5L16.5 2"/><path d="M7.5 5.20404C8.82378 4.43827 10.3607 4 12 4C16.9706 4 21 8.02944 21 13C21 17.9706 16.9706 22 12 22C7.02944 22 3 17.9706 3 13C3 11.3607 3.43827 9.82378 4.20404 8.5"/></g></svg>',
  mem:'<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-linecap="round" stroke-width="1.5" d="M22 14.3529C22 17.4717 19.4416 20 16.2857 20H11M20 10.0614C19.4623 9.60648 18.8381 9.24853 18.1551 9.01498C17.5693 8.81468 16.9404 8.70588 16.2857 8.70588C15.6178 8.70588 14.9767 8.81911 14.381 9.02721M7.11616 11.6089C6.8475 11.5567 6.56983 11.5294 6.28571 11.5294C3.91878 11.5294 2 13.4256 2 15.7647C2 18.1038 3.91878 20 6.28571 20H7M7.11616 11.6089C6.88706 10.9978 6.7619 10.3369 6.7619 9.64706C6.7619 6.52827 9.32028 4 12.4762 4C15.4159 4 17.8371 6.19371 18.1551 9.01498M7.11616 11.6089C7.68058 11.7184 8.20528 11.9374 8.66667 12.2426"/></svg>',
  star:'<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-linecap="round" stroke-width="1.5" d="M6.03954 7.77203C3.57986 8.32856 2.35002 8.60682 2.05742 9.54773C1.76482 10.4886 2.60325 11.4691 4.2801 13.4299L4.71392 13.9372C5.19043 14.4944 5.42868 14.773 5.53586 15.1177C5.64305 15.4624 5.60703 15.8341 5.53498 16.5776L5.4694 17.2544C5.21588 19.8706 5.08912 21.1787 5.85515 21.7602C6.62117 22.3417 7.77267 21.8115 10.0757 20.7512L10.6715 20.4768C11.3259 20.1755 11.6531 20.0248 12 20.0248C12.3469 20.0248 12.6741 20.1755 13.3285 20.4768L13.9243 20.7512C16.2273 21.8115 17.3788 22.3417 18.1449 21.7602C18.9109 21.1787 18.7841 19.8706 18.5306 17.2544M19.7199 13.4299C21.3968 11.4691 22.2352 10.4886 21.9426 9.54773C21.65 8.60682 20.4201 8.32856 17.9605 7.77203L17.3241 7.62805C16.6251 7.4699 16.2757 7.39083 15.9951 7.17781C15.7144 6.96479 15.5345 6.64194 15.1745 5.99625L14.8468 5.40837C13.5802 3.13612 12.9469 2 12 2C11.0531 2 10.4198 3.13613 9.15316 5.40838"/></svg>',
  todo:'<svg viewBox="0 0 24 24" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-linecap="round" stroke-width="1.5"><path stroke-linejoin="round" d="M8.5 12.5L10.5 14.5L15.5 9.5"/><path d="M22 12C22 16.714 22 19.0711 20.5355 20.5355C19.0711 22 16.714 22 12 22C7.28595 22 4.92893 22 3.46447 20.5355C2 19.0711 2 16.714 2 12C2 7.28595 2 4.92893 3.46447 3.46447C4.92893 2 7.28595 2 12 2C16.714 2 19.0711 2 20.5355 3.46447C21.5093 4.43821 21.8356 5.80655 21.9449 8"/></g></svg>'
};
var PK_EN={note:'Notes',cal:'Calendar',wake:'Wake',star:'Starred',todo:'Tasks'};
function drawerCatalog(){
  var list=[
    {id:'perm',kind:'app',name:'永久上下文',en:'Context',ic:(P.ICON&&P.ICON.perm)||''},
    {id:'theme',kind:'app',name:'主题',en:'Theme',ic:(P.ICON&&P.ICON.theme)||''},
    {id:'diary',kind:'me',name:'日记',en:'Diary',svg:IC.diary},
    {id:'posts',kind:'me',name:'朋友圈',en:'Moments',svg:IC.cam},
    {id:'album',kind:'me',name:'相册',en:'Album',svg:IC.grid},
    {id:'world',kind:'me',name:'小世界',en:'World',svg:IC.world},
    {id:'wf',kind:'me',name:'工作流',en:'Workflow',svg:IC.book},
    {id:'jot',kind:'me',name:'随手记',en:'Jot',svg:IC.ok}
  ];
  ['note','cal','wake','star','todo'].forEach(function(id){
    if(P.APPS&&P.APPS[id]){
      var a=P.APPS[id];
      list.push({id:id,kind:'app',name:a.n,en:PK_EN[id]||'',ic:(P.ICON&&P.ICON[a.i])||''});
    }
  });
  return list;
}
function drawerOrdered(){
  var cat=drawerCatalog(), map={}, out=[], seen={};
  cat.forEach(function(x){ map[x.id]=x; });
  var saved=null;
  try{ saved=JSON.parse(localStorage.getItem(DR_ORD_K)||'null'); }catch(e){}
  if(Array.isArray(saved)){
    saved.forEach(function(id){ if(map[id]&&!seen[id]){ seen[id]=1; out.push(map[id]); } });
  }
  cat.forEach(function(x){ if(!seen[x.id]){ seen[x.id]=1; out.push(x); } });
  return out;
}
function drawerSaveOrder(ids){
  try{ localStorage.setItem(DR_ORD_K,JSON.stringify(ids)); }catch(e){}
}
/* [位置:phone-drawer.js·抽屉快捷项持久化] [Pocket 拖出固定到侧栏上方并支持排序] [2026-11-28 改：新增 ph.min.drawer.pins 存侧栏上方固定的快捷应用顺序] [注释时间 2026-11-28] */
var DR_PIN_K='ph.min.drawer.pins';
function drawerPinnedIds(){
  var cat=drawerCatalog(), map={}, out=[], seen={};
  cat.forEach(function(x){ map[x.id]=x; });
  var saved=null;
  try{ saved=JSON.parse(localStorage.getItem(DR_PIN_K)||'null'); }catch(e){}
  if(Array.isArray(saved)){
    saved.forEach(function(id){ if(map[id]&&!seen[id]){ seen[id]=1; out.push(id); } });
  }
  return out;
}
function drawerSavePins(ids){
  var seen={}, clean=[];
  (ids||[]).forEach(function(id){ if(id&&!seen[id]){ seen[id]=1; clean.push(id); } });
  try{ localStorage.setItem(DR_PIN_K,JSON.stringify(clean)); }catch(e){}
}
function drawerPinnedItems(){
  var cat=drawerCatalog(), map={};
  cat.forEach(function(x){ map[x.id]=x; });
  return drawerPinnedIds().map(function(id){ return map[id]; }).filter(Boolean);
}
function drawerRowHTML(item){
  var attr=item.kind==='app'?('data-minapp="'+item.id+'"'):('data-mego="'+item.id+'"');
  var icon=PK_SOLAR[item.id]||item.svg||('<svg viewBox="0 0 24 24">'+item.ic+'</svg>');
  return '<button class="mn-me-row tap" type="button" data-drid="'+item.id+'" '+attr+'>'+icon+'<span>'+item.name+'</span><i class="mn-dr-grip" aria-hidden="true"></i></button>';
}
/* [位置:phone-drawer.js·renderDrawerMenu] [极简侧栏顶部入口：常用（Pocket）+ 项目 + 已归档 + 拖出的快捷项] [11-28：支持从 Pocket 拖出应用到侧栏上方成为快捷项并排序] [注释时间 2026-11-28] */
function renderDrawerMenu(){
  if(!drawer) return;
  var box=drawer.querySelector('.mn-me-list'); if(!box) return;
  var pins=drawerPinnedItems();
  box.innerHTML=
    '<button class="mn-me-row tap" type="button" id="mnPocketBtn">'+IC.grid+'<span>常用</span></button>'+
    '<button class="mn-me-row tap" type="button" id="mnProjBtn">'+IC.proj+'<span>项目</span></button>'+
    '<button class="mn-me-row tap" type="button" id="mnArchBtn">'+IC.arch+'<span>已归档</span></button>'+
    pins.map(drawerRowHTML).join('');
}
/* [位置:phone-drawer.js·openPocket/closePocket] [Pocket 应用浮层抽屉：纯文字目录 + 长按拖拽排序] [11-28：去掉左侧图标只留中文+PH Hand英文+右侧「打开」胶囊；保留长按 380ms 浮起拖拽排序并持久化到 ph.min.drawer.order] [注释时间 2026-11-28] */
var pkDw=null;
/* [位置:phone-drawer.js·openPocketItem] [Pocket 打开应用不强收会话抽屉] [11-28：只收起 Pocket 自身，不强制关闭底层会话抽屉，关应用后回到刚才的抽屉] [注释时间 2026-11-28] */
function openPocketItem(item,btn){
  if(!item) return;
  buzz(6);
  closePocket();
  if(item.kind==='app'){
    setTimeout(function(){ if(P.open) P.open(item.id,btn); },60);
  }else if(meHost){
    var t=meHost.querySelector('.pg [data-go="'+item.id+'"]');
    if(t) setTimeout(function(){ t.click(); },60);
  }
}
function closePocket(){
  if(!pkDw) return;
  var d=pkDw; pkDw=null;
  d.classList.remove('show');
  setTimeout(function(){ d.remove(); },320);
}
function openPocket(){
  if(pkDw) return;
  buildDrawer();
  buzz(8);
  var esc=P.esc||function(s){ return String(s).replace(/[&<>"]/g,function(c){ return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]; }); };
  pkDw=document.createElement('div');
  pkDw.className='cs-dw mn-pocket';
  pkDw.innerHTML=
    '<div class="scrim"></div>'+
    '<aside class="pane">'+
      '<div class="dh"><h2>Pocket</h2><small class="mn-pk-sub">随手取用的工具与记录</small>'+
        '<input class="fq" type="search" placeholder="Search..." enterkeyhint="search" aria-label="搜索应用">'+
      '</div>'+
      '<div class="sc dl"></div>'+
    '</aside>';
  D.appendChild(pkDw);
  var curDw=pkDw, fq=curDw.querySelector('.dh .fq'), subEl=curDw.querySelector('.mn-pk-sub'), dl=curDw.querySelector('.sc.dl');
  var all=drawerOrdered(), map={};
  all.forEach(function(x){ map[x.id]=x; });
  var pkArr='<svg class="mn-pk-arr" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h14M13 6l6 6-6 6"/></svg>';
  var armedRow=null, armTimer=0;
  function disarm(){ clearTimeout(armTimer); armTimer=0; if(armedRow){ armedRow.classList.remove('pk-armed'); armedRow=null; } }
  function armRow(row){
    clearTimeout(armTimer);
    if(armedRow&&armedRow!==row) armedRow.classList.remove('pk-armed');
    armedRow=row;
    row.classList.add('pk-armed');
    armTimer=setTimeout(disarm,2000);
  }
  /* [位置:phone-drawer.js·paintPk] [Pocket 列表渲染：隐藏已拖出到侧栏常驻的项] [拖出到常驻后 Pocket 内不再重复显示，拖回「常用」取消固定后重新显示] [注释时间 2026-12-01] */
  function paintPk(){
    disarm();
    var pinSet={}; drawerPinnedIds().forEach(function(id){ pinSet[id]=1; });
    var avail=all.filter(function(x){ return !pinSet[x.id]; });
    var q=String(fq.value||'').trim().toLowerCase();
    var hit=q?avail.filter(function(x){ return (x.name+' '+(x.en||'')+' '+x.id).toLowerCase().indexOf(q)>=0; }):avail;
    dl.innerHTML=hit.map(function(item){
      var ic=PK_SOLAR[item.id]||'';
      return '<div class="cs-it mn-pk-it" data-pkid="'+esc(item.id)+'">'+
        (ic?'<span class="mn-pk-ic">'+ic+'</span>':'')+
        '<div class="bd"><div class="t"><b>'+esc(item.name)+'</b>'+(item.en?'<span class="mn-pk-en">'+esc(item.en)+'</span>':'')+'</div></div>'+
        '<button class="mn-pk-open" data-pkopen="'+esc(item.id)+'" type="button" aria-label="打开">'+pkArr+'<span>open</span></button>'+
      '</div>';
    }).join('')||'<div class="lv-empty">'+(avail.length?'没有匹配的应用':'应用都已固定到侧栏')+'</div>';
  }
  fq.addEventListener('input',paintPk);
  paintPk();
  requestAnimationFrame(function(){ requestAnimationFrame(function(){ if(pkDw===curDw) curDw.classList.add('show'); }); });
  curDw.querySelector('.scrim').addEventListener('click',closePocket);
  var pkJust=0, pkDg=null, pkSettling=false;
  /* 触碰/悬停即刻亮起 → open，手指抬起后持续 2s 渐隐，极易触发 */
  dl.addEventListener('pointerover',function(e){
    if(pkDg&&pkDg.on||pkSettling) return;
    var rw=e.target.closest('.mn-pk-it[data-pkid]');
    if(rw) armRow(rw);
  });
  dl.addEventListener('pointerdown',function(e){
    if(pkSettling||e.target.closest('[data-pkopen]')) return;
    var rw=e.target.closest('.mn-pk-it[data-pkid]');
    if(rw) armRow(rw);
  });
  dl.addEventListener('touchstart',function(e){
    if(pkSettling||e.target.closest('[data-pkopen]')) return;
    var rw=e.target.closest('.mn-pk-it[data-pkid]');
    if(rw) armRow(rw);
  },{passive:true});
  /* [位置:phone-drawer.js·openPocket 单击直入] [口袋抽屉单击直入，保留悬停/触碰高亮效果] [11-28：去掉双击判定，单击列表行或右侧 open 均直接进入对应应用；悬停与按压的 0.5px 边框及 → open 动效保留] [注释时间 2026-11-28] */
  curDw.addEventListener('click',function(e){
    if(Date.now()-pkJust<400) return;
    var b=e.target.closest('[data-pkopen]');
    if(b){
      e.stopPropagation(); disarm();
      openPocketItem(map[b.getAttribute('data-pkopen')],b);
      return;
    }
    var rw=e.target.closest('.mn-pk-it[data-pkid]');
    if(rw){
      var id=rw.getAttribute('data-pkid');
      if(id&&map[id]){ disarm(); openPocketItem(map[id],rw); }
    }
  });
  var pane=curDw.querySelector('.pane');
  /* [位置:phone-drawer.js·openPocket 长按拖拽排序与拖出至侧栏] [支持 Pocket 内部排序及长按横向拖出收起 Pocket 并落位到会话抽屉上方] [11-28：长按 380ms 浮起，上下拖维持 Pocket 内排序；横向拖出面板边界后项缩小成紧凑浮条、Pocket 自动收起、露出下方会话抽屉上方菜单区，拖到上方松手即成为快捷项并可拖拽排序] [注释时间 2026-11-28] */
  (function(){
    function onTM(e){ if(pkDg&&pkDg.on&&e.cancelable) e.preventDefault(); }
    function onCM(e){ if(pkDg) e.preventDefault(); }
    function off(){
      document.removeEventListener('pointermove',onMove);
      document.removeEventListener('pointerup',onUp);
      document.removeEventListener('pointercancel',onCancel);
      document.removeEventListener('touchmove',onTM);
      document.removeEventListener('contextmenu',onCM);
    }
    function slotDelta(d,to){
      if(to===d.from) return 0;
      if(to>d.from) return (d.rects[to].bottom-d.rects[d.from].h)-d.rects[d.from].top;
      return d.rects[to].top-d.rects[d.from].top;
    }
    function calcTarget(d,dy){
      var mid=d.rects[d.from].top+d.rects[d.from].h/2+dy, n=0;
      for(var j=0;j<d.rects.length;j++){
        if(j===d.from) continue;
        if(d.rects[j].top+d.rects[j].h/2<mid) n++;
      }
      return n;
    }
    function applyShifts(d,to){
      var so=slotDelta(d,to);
      if(d.slotEl) d.slotEl.style.transform=so?'translateY('+so.toFixed(1)+'px)':'';
      for(var j=0;j<d.rows.length;j++){
        var r=d.rows[j]; if(r===d.row) continue;
        var sh=0;
        if(to>d.from&&j>d.from&&j<=to) sh=-d.step;
        else if(to<d.from&&j>=to&&j<d.from) sh=d.step;
        r.style.transform=sh?'translateY('+sh.toFixed(1)+'px)':'';
      }
    }
    function placePk(d){
      var rawDy=d.cy-d.y0+(dl.scrollTop-d.s0);
      var dy=rawDy;
      if(dy<d.minDy) dy=d.minDy+(dy-d.minDy)*0.2;
      else if(dy>d.maxDy) dy=d.maxDy+(dy-d.maxDy)*0.2;
      if(!d.moved&&Math.abs(dy)>1.5){ d.moved=true; d.row.classList.add('mn-dr-moving'); }
      d.row.style.transform='translateY('+dy.toFixed(1)+'px) scale(1.02)';
      var to=calcTarget(d,dy);
      if(to!==d.to){ d.to=to; buzz(5); applyShifts(d,to); }
    }
    function tick(){
      if(!pkDg||!pkDg.on||pkDg.detached) return;
      var sr=dl.getBoundingClientRect(), topZ=sr.top+46, botZ=sr.bottom-56, spd=0;
      if(pkDg.cy<topZ) spd=-Math.min(10,Math.max(2,(topZ-pkDg.cy)*0.22));
      else if(pkDg.cy>botZ) spd=Math.min(10,Math.max(2,(pkDg.cy-botZ)*0.22));
      if(spd){
        var prev=dl.scrollTop;
        dl.scrollTop+=spd;
        if(dl.scrollTop!==prev) placePk(pkDg);
      }
      pkDg.raf=requestAnimationFrame(tick);
    }
    function enterDetach(d){
      if(d.detached) return;
      d.detached=true; d.dropOk=false; d.dropIdx=0;
      if(d.raf){ cancelAnimationFrame(d.raf); d.raf=0; }
      if(d.slotEl&&d.slotEl.parentNode) d.slotEl.remove();
      d.slotEl=null;
      curDw.classList.remove('mn-pk-sorting');
      if(subEl) subEl.textContent='随手取用的工具与记录';
      (d.rows||[]).forEach(function(r){ r.classList.remove('mn-dr-lift','mn-dr-moving','mn-dr-shift','mn-dr-drop'); r.style.transform=''; });
      var id=d.row.getAttribute('data-pkid');
      d.item=map[id]||null;
      var g=document.createElement('div');
      g.className='mn-pk-ghost';
      var ic=(d.item&&PK_SOLAR[d.item.id])||(d.item&&d.item.svg)||(d.item&&d.item.ic?'<svg viewBox="0 0 24 24">'+d.item.ic+'</svg>':'');
      g.innerHTML=(ic?'<span class="mn-pk-gic">'+ic+'</span>':'')+'<span>'+esc(d.item?d.item.name:'')+'</span>';
      D.appendChild(g);
      d.ghost=g;
      var meList=drawer&&drawer.querySelector('.mn-me-list');
      if(meList){
        var ind=document.createElement('div');
        ind.className='mn-drop-ind';
        meList.appendChild(ind);
        d.ind=ind;
      }
      if(drawer){
        drawer.classList.add('mn-drop-active');
        var bt=drawer.querySelector('.mn-dr-txt'), br=drawer.querySelector('.mn-dr-bar');
        if(bt) bt.textContent='拖到上方菜单区松手 · 加入快捷项';
        if(br) br.classList.remove('in-top');
      }
      closePocket();
      requestAnimationFrame(function(){ if(d.ghost) d.ghost.classList.add('show'); });
      buzz(10);
      moveDetach(d);
    }
    function moveDetach(d){
      if(!d.ghost) return;
      var dr=D.getBoundingClientRect();
      d.ghost.style.transform='translate3d('+(d.cx-dr.left).toFixed(1)+'px,'+(d.cy-dr.top).toFixed(1)+'px,0) translate(-50%,-50%) scale(.88)';
      var mnPane=drawer&&drawer.querySelector('.mn-pane');
      var meList=drawer&&drawer.querySelector('.mn-me-list');
      if(!mnPane||!meList) return;
      var pr=mnPane.getBoundingClientRect(), lr=meList.getBoundingClientRect();
      var inside=d.cx>=pr.left-12&&d.cx<=pr.right+28&&d.cy>=lr.top-26&&d.cy<=lr.bottom+72;
      var prevOk=d.dropOk, prevIdx=d.dropIdx;
      d.dropOk=inside;
      meList.classList.toggle('mn-drop-over',inside);
      d.ghost.classList.toggle('in-drop',inside);
      var br=drawer&&drawer.querySelector('.mn-dr-bar');
      var bt=drawer&&drawer.querySelector('.mn-dr-txt');
      if(inside){
        var pinRows=Array.prototype.slice.call(meList.querySelectorAll('.mn-me-row[data-drid]'));
        var idx=pinRows.length, indY=lr.height;
        for(var j=0;j<pinRows.length;j++){
          var rr=pinRows[j].getBoundingClientRect();
          if(d.cy<rr.top+rr.height/2){ idx=j; indY=rr.top-lr.top-1; break; }
        }
        if(pinRows.length&&idx===pinRows.length){
          var lastR=pinRows[pinRows.length-1].getBoundingClientRect();
          indY=lastR.bottom-lr.top+1;
        }
        d.dropIdx=idx;
        if(d.ind){ d.ind.style.top=Math.max(0,indY).toFixed(1)+'px'; d.ind.classList.add('show'); }
        if(br) br.classList.add('in-top');
        if(bt) bt.textContent='松手加入侧栏快捷项';
      }else{
        if(d.ind) d.ind.classList.remove('show');
        if(br) br.classList.remove('in-top');
        if(bt) bt.textContent='拖到上方菜单区松手 · 加入快捷项';
      }
      if((inside&&!prevOk)||(inside&&idx!==prevIdx)) buzz(5);
    }
    function finishDetach(d,cancel){
      var meList=drawer&&drawer.querySelector('.mn-me-list');
      if(meList) meList.classList.remove('mn-drop-over');
      if(drawer) drawer.classList.remove('mn-drop-active');
      if(d.ind&&d.ind.parentNode) d.ind.remove();
      var g=d.ghost; d.ghost=null;
      if(g){
        g.classList.remove('show');
        setTimeout(function(){ if(g.parentNode) g.remove(); },200);
      }
      if(!cancel&&d.dropOk&&d.item){
        var pins=drawerPinnedIds();
        var oldIdx=pins.indexOf(d.item.id), targetIdx=d.dropIdx||0;
        if(oldIdx>=0){
          pins.splice(oldIdx,1);
          if(oldIdx<targetIdx) targetIdx--;
        }
        targetIdx=Math.max(0,Math.min(pins.length,targetIdx));
        pins.splice(targetIdx,0,d.item.id);
        drawerSavePins(pins);
        renderDrawerMenu();
        var nr=drawer&&drawer.querySelector('.mn-me-row[data-drid="'+d.item.id+'"]');
        if(nr){ nr.classList.add('mn-pin-new'); setTimeout(function(){ nr.classList.remove('mn-pin-new'); },380); }
        buzz([8,30,8]);
        toast('已加入侧栏');
      }
      pkSettling=false;
    }
    function startDrag(){
      if(!pkDg||!curDw.isConnected) return;
      disarm();
      var d=pkDg, rows=Array.prototype.slice.call(dl.querySelectorAll('.mn-pk-it[data-pkid]'));
      var from=rows.indexOf(d.row);
      if(from<0||rows.length<1){ pkDg=null; off(); return; }
      d.on=true; d.rows=rows; d.from=from; d.to=from;
      d.s0=dl.scrollTop;
      d.rects=rows.map(function(r){ var rr=r.getBoundingClientRect(); return {top:rr.top+d.s0,bottom:rr.bottom+d.s0,h:rr.height}; });
      d.step=d.rects.length>1?(d.rects[1].top-d.rects[0].top):(d.rects[0].h+2);
      d.minDy=d.rects[0].top-d.rects[from].top-12;
      d.maxDy=d.rects[d.rects.length-1].bottom-d.rects[from].bottom+12;
      var dr=dl.getBoundingClientRect();
      var slotEl=document.createElement('div');
      slotEl.className='mn-dr-slot';
      slotEl.style.top=(d.rects[from].top-d.s0-dr.top+dl.scrollTop)+'px';
      slotEl.style.height=d.rects[from].h+'px';
      slotEl.style.left='4px'; slotEl.style.right='4px';
      dl.appendChild(slotEl);
      d.slotEl=slotEl;
      curDw.classList.add('mn-pk-sorting');
      if(subEl) subEl.textContent='上下排序 · 拖出抽屉加入侧栏';
      rows.forEach(function(r){ if(r!==d.row) r.classList.add('mn-dr-shift'); });
      d.row.classList.add('mn-dr-lift');
      d.row.style.transform='translateY(0px) scale(1.02)';
      requestAnimationFrame(function(){ if(d.slotEl) d.slotEl.classList.add('show'); });
      buzz(10);
      d.raf=requestAnimationFrame(tick);
    }
    function finish(cancel){
      if(!pkDg) return;
      var d=pkDg; pkDg=null;
      clearTimeout(d.tm);
      if(d.raf) cancelAnimationFrame(d.raf);
      off();
      if(!d.on) return;
      pkJust=Date.now();
      pkSettling=true;
      if(d.detached){ finishDetach(d,cancel); return; }
      var changed=!cancel&&d.to!==d.from;
      var landDy=changed?slotDelta(d,d.to):0;
      if(d.slotEl) d.slotEl.classList.remove('show');
      curDw.classList.remove('mn-pk-sorting');
      if(subEl) subEl.textContent='随手取用的工具与记录';
      if(cancel){
        d.rows.forEach(function(r){ if(r!==d.row) r.style.transform=''; });
      }
      d.row.classList.remove('mn-dr-lift','mn-dr-moving');
      d.row.classList.add('mn-dr-drop');
      d.row.style.transform='translateY('+landDy.toFixed(1)+'px) scale(1)';
      setTimeout(function(){
        if(d.slotEl&&d.slotEl.parentNode) d.slotEl.remove();
        if(changed){
          var ids=d.rows.map(function(r){ return r.getAttribute('data-pkid'); });
          var mv=ids.splice(d.from,1)[0];
          ids.splice(d.to,0,mv);
          drawerSaveOrder(ids);
          all=drawerOrdered();
          all.forEach(function(x){ map[x.id]=x; });
          var st=dl.scrollTop;
          paintPk();
          dl.scrollTop=st;
        }else{
          d.rows.forEach(function(r){ r.classList.remove('mn-dr-shift','mn-dr-drop'); r.style.transform=''; });
        }
        pkSettling=false;
      },220);
    }
    function onMove(e){
      if(!pkDg||e.pointerId!==pkDg.pid) return;
      if(!pkDg.on){
        if(Math.abs(e.clientY-pkDg.y0)>8||Math.abs(e.clientX-pkDg.x0)>8){ clearTimeout(pkDg.tm); pkDg=null; off(); }
        return;
      }
      pkDg.cx=e.clientX;
      pkDg.cy=e.clientY;
      if(pkDg.detached){ moveDetach(pkDg); return; }
      var pr=pane?pane.getBoundingClientRect():null;
      var dx=pkDg.cx-pkDg.x0;
      if(pr&&(pkDg.cx>pr.right-20||pkDg.cx<pr.left+10||Math.abs(dx)>78)&&Math.abs(dx)>34){
        enterDetach(pkDg);
        return;
      }
      placePk(pkDg);
    }
    function onUp(e){ if(pkDg&&e.pointerId===pkDg.pid) finish(false); }
    function onCancel(e){ if(pkDg&&e.pointerId===pkDg.pid) finish(true); }
    dl.addEventListener('pointerdown',function(e){
      if(pkSettling||pkDg||String(fq.value||'').trim()) return;
      if(e.pointerType==='mouse'&&e.button!==0) return;
      if(e.target.closest('[data-pkopen]')) return;
      var row=e.target.closest('.mn-pk-it[data-pkid]'); if(!row) return;
      pkDg={row:row,pid:e.pointerId,x0:e.clientX,y0:e.clientY,cx:e.clientX,cy:e.clientY,on:false,moved:false,detached:false,raf:0,tm:setTimeout(startDrag,380)};
      document.addEventListener('pointermove',onMove);
      document.addEventListener('pointerup',onUp);
      document.addEventListener('pointercancel',onCancel);
      document.addEventListener('touchmove',onTM,{passive:false});
      document.addEventListener('contextmenu',onCM);
    });
  })();
  var sx=0, on=false;
  pane.addEventListener('pointerdown',function(e){ if(pkDg&&pkDg.on||pkSettling) return; sx=e.clientX; on=true; });
  pane.addEventListener('pointerup',function(e){ if(on&&!(pkDg&&pkDg.on)&&!pkSettling&&sx-e.clientX>60) closePocket(); on=false; });
}

function buildDrawer(){
  if(drawer) return drawer;
  drawer=document.createElement('div');
  drawer.className='mn-drawer';

  drawer.innerHTML=
    '<aside class="mn-pane" aria-label="侧栏">'+
      '<div class="mn-top">'+
        '<span class="mn-brand">Halcyon</span>'+
        '<button class="mn-ib tap" type="button" id="mnFindBtn" aria-label="搜索">'+IC.find+'</button>'+
        '<button class="mn-ib tap" type="button" id="mnMoreBtn" aria-label="更多">'+IC.more+'</button>'+
        '<div class="mn-dr-bar" aria-live="polite"><span class="mn-dr-dot"></span><span class="mn-dr-txt">拖动排序 · 前 3 项常显</span></div>'+
      '</div>'+
      '<div class="mn-scroll" id="mnScroll">'+
        '<div class="mn-me">'+
          '<div class="mn-me-list"></div>'+
        '</div>'+
        '<div class="mn-chats" id="mnChats"></div>'+
      '</div>'+
      '<div class="mn-foot">'+
        '<button class="mn-foot-av tap" type="button" id="mnSetBtn" aria-label="设置"><div class="av me" data-l="'+((P.names&&P.names.letter)?P.names.letter('me'):'用')+'"></div></button>'+
        '<button class="mn-new-pill tap" type="button" id="mnNewBtn">'+IC.pen+'<span>新聊天</span></button>'+
      '</div>'+
    '</aside>';
  D.appendChild(drawer);
  renderDrawerMenu();

  /* 挂载 chats 窗口到侧栏中间 */
  var app=P.app&&P.app('chats');
  if(app){
    csWin=document.createElement('div');
    csWin.className='win mn-cs-host';
    csWin.dataset.win='chats';
    csWin.innerHTML=app.html();
    drawer.querySelector('#mnChats').appendChild(csWin);
    try{ app.setup(csWin); }catch(err){ console.error(err); }
    /* [位置:phone-drawer.js·buildDrawer·csLs 重画回高亮] [11-20：开侧栏会静默刷新列表（见 openDrawer），render 整段重画会把 cs-sel 当前行高亮冲掉；盯着 #csLs 重画，侧栏开着就重新 syncSel] [注释时间 2026-11-20] */
    var lsEl=csWin.querySelector('#csLs');
    if(lsEl&&window.MutationObserver) new MutationObserver(function(){ if(isOpen) syncSel(); }).observe(lsEl,{childList:true});
  }

  /* 挂载隐藏的 me 容器，复用 meMount 的全部子页逻辑（朋友圈/相册/小世界/工作流/随手记/日记/名片） */
  if(P.pages&&P.pages.mountMe){
    meHost=document.createElement('div');
    meHost.className='win mn-me-host';
    meHost.style.cssText='position:absolute;inset:0;z-index:29;pointer-events:none;background:transparent';
    meHost.innerHTML='<div class="content" style="pointer-events:none"><div class="pg" style="display:none"></div></div>';
    D.appendChild(meHost);
    P.pages.mountMe(meHost,meHost.querySelector('.pg'),function(){});
    /* 监听 meHost 里子页/底板打开时放开点击，关掉时恢复穿透 */
    new MutationObserver(function(){
      var c=meHost.querySelector('.content');
      var has=!!(c&&c.querySelector('.pg-sub,.pg-sheet,.pg-cf,.dysub'));
      meHost.style.pointerEvents=has?'auto':'none';
      if(c) c.style.pointerEvents=has?'auto':'none';
    }).observe(meHost.querySelector('.content'),{childList:true});
  }

  drawer.querySelector('#mnFindBtn').addEventListener('click',function(){
    buzz(6);
    if(P.chats&&(P.chats.smartFind||P.chats.find)) (P.chats.smartFind||P.chats.find)();
  });
  drawer.querySelector('#mnMoreBtn').addEventListener('click',function(){
    buzz(6);
    if(P.chats&&P.chats.top) P.chats.top();
  });
  drawer.querySelector('#mnNewBtn').addEventListener('click',function(){
    buzz(6);
    if(P.chats&&(P.chats.smartNew||P.chats.newSess)) (P.chats.smartNew||P.chats.newSess)();
  });
  /* [位置:phone-drawer.js·buildDrawer·长按拖拽排序] [长按浮起 + 实时让位 + 落位槽 + 顶栏提示] [2026-11-26：修复 .tap.pressed 锁死 transform 与 overflow:hidden 裁剪问题，取消顶部遮挡吐司和圆角内阴影横线，改为实时平滑让位、边缘自动滚动、顶栏内联提示、前 3 项常显分界线与松手弹簧落位] */
  var drJust=0;
  (function(){
    var dg=null, settling=false;
    var box=drawer.querySelector('.mn-me-list');
    var sc=drawer.querySelector('#mnScroll');
    var bar=drawer.querySelector('.mn-dr-bar');
    var barTxt=bar&&bar.querySelector('.mn-dr-txt');
    function visibleRows(){
      return Array.prototype.slice.call(box.querySelectorAll('.mn-me-row[data-drid]')).filter(function(r){
        return r.offsetParent!==null&&r.getBoundingClientRect().height>4;
      });
    }
    function onTM(e){ if(dg&&dg.on&&e.cancelable) e.preventDefault(); }
    function onCM(e){ if(dg) e.preventDefault(); }
    function off(){
      document.removeEventListener('pointermove',onMove);
      document.removeEventListener('pointerup',onUp);
      document.removeEventListener('pointercancel',onCancel);
      document.removeEventListener('touchmove',onTM);
      document.removeEventListener('contextmenu',onCM);
    }
    function updateBar(unpin){
      if(bar) bar.classList.toggle('in-top',!!unpin);
      if(barTxt) barTxt.textContent=unpin?'松手移出快捷区':'拖动排序 · 拖到「常用」移出';
    }
    function slotDelta(d,to){
      if(to===d.from) return 0;
      if(to>d.from) return (d.rects[to].bottom-d.rects[d.from].h)-d.rects[d.from].top;
      return d.rects[to].top-d.rects[d.from].top;
    }
    function calcTarget(d,dy){
      var mid=d.rects[d.from].top+d.rects[d.from].h/2+dy, n=0;
      for(var j=0;j<d.rects.length;j++){
        if(j===d.from) continue;
        if(d.rects[j].top+d.rects[j].h/2<mid) n++;
      }
      return n;
    }
    function applyShifts(d,to){
      var so=slotDelta(d,to);
      if(d.slotEl) d.slotEl.style.transform=so?'translateY('+so.toFixed(1)+'px)':'';
      for(var j=0;j<d.rows.length;j++){
        var r=d.rows[j]; if(r===d.row) continue;
        var sh=0;
        if(to>d.from&&j>d.from&&j<=to) sh=-d.step;
        else if(to<d.from&&j>=to&&j<d.from) sh=d.step;
        r.style.transform=sh?'translateY('+sh.toFixed(1)+'px)':'';
      }
    }
    function place(d){
      var rawDy=d.cy-d.y0+(sc?(sc.scrollTop-d.s0):0);
      var dy=rawDy;
      if(dy<d.minDy) dy=d.minDy+(dy-d.minDy)*0.2;
      else if(dy>d.maxDy) dy=d.maxDy+(dy-d.maxDy)*0.2;
      if(!d.moved&&Math.abs(dy)>1.5){ d.moved=true; d.row.classList.add('mn-dr-moving'); }
      var pkBtn=box.querySelector('#mnPocketBtn');
      var hitUnpin=false;
      if(pkBtn){
        var pr=pkBtn.getBoundingClientRect();
        hitUnpin=d.cy<=pr.bottom+6;
        pkBtn.classList.toggle('mn-unpin-hit',hitUnpin);
      }
      if(hitUnpin!==d.unpin){ d.unpin=hitUnpin; buzz(5); updateBar(hitUnpin); }
      d.row.style.transform='translateY('+dy.toFixed(1)+'px) scale('+(hitUnpin?'.92':'1.02')+')';
      if(d.rows.length>1){
        var to=calcTarget(d,dy);
        if(to!==d.to){
          d.to=to;
          buzz(5);
          applyShifts(d,to);
        }
      }
    }
    function tick(){
      if(!dg||!dg.on) return;
      if(sc){
        var sr=sc.getBoundingClientRect();
        var topZ=sr.top+54, botZ=sr.bottom-96, spd=0;
        if(dg.cy<topZ) spd=-Math.min(11,Math.max(2,(topZ-dg.cy)*0.22));
        else if(dg.cy>botZ) spd=Math.min(11,Math.max(2,(dg.cy-botZ)*0.22));
        if(spd){
          var prev=sc.scrollTop;
          sc.scrollTop+=spd;
          if(sc.scrollTop!==prev) place(dg);
        }
      }
      dg.raf=requestAnimationFrame(tick);
    }
    function startDrag(){
      if(!dg||!dg.row.isConnected){ dg=null; off(); return; }
      var rows=visibleRows();
      if(rows.length<1){ dg=null; off(); return; }
      var from=rows.indexOf(dg.row);
      if(from<0){ dg=null; off(); return; }
      var listRect=box.getBoundingClientRect();
      var pkBtn=box.querySelector('#mnPocketBtn');
      var pkTop=pkBtn?pkBtn.getBoundingClientRect().top:listRect.top;
      var rects=rows.map(function(r){ var b=r.getBoundingClientRect(); return {top:b.top,bottom:b.bottom,h:b.height}; });
      var gap=rows.length>1?Math.max(0,rects[1].top-rects[0].bottom):2;
      var step=rects[from].h+gap;
      dg.on=true;
      dg.rows=rows;
      dg.rects=rects;
      dg.from=from;
      dg.to=from;
      dg.unpin=false;
      dg.s0=sc?sc.scrollTop:0;
      dg.step=step;
      dg.minDy=pkTop-rects[from].top-10;
      dg.maxDy=rects[rows.length-1].bottom-rects[from].bottom+14;
      var slotEl=document.createElement('div');
      slotEl.className='mn-dr-slot';
      slotEl.style.top=(rects[from].top-listRect.top)+'px';
      slotEl.style.height=rects[from].h+'px';
      box.appendChild(slotEl);
      dg.slotEl=slotEl;
      dg.row.classList.remove('pressed');
      drawer.classList.add('mn-dr-sorting');
      dg.row.classList.add('mn-dr-lift');
      dg.row.style.transform='translateY(0px) scale(1.02)';
      for(var i=0;i<rows.length;i++){ if(rows[i]!==dg.row) rows[i].classList.add('mn-dr-shift'); }
      updateBar(false);
      requestAnimationFrame(function(){
        if(slotEl.isConnected) slotEl.classList.add('show');
      });
      try{ dg.row.setPointerCapture(dg.pid); }catch(err){}
      buzz(14);
      dg.raf=requestAnimationFrame(tick);
    }
    function finish(canceled){
      var d=dg; if(!d) return;
      clearTimeout(d.tm);
      if(d.raf) cancelAnimationFrame(d.raf);
      dg=null; off();
      var pkBtn=box.querySelector('#mnPocketBtn');
      if(pkBtn) pkBtn.classList.remove('mn-unpin-hit');
      if(!d.on||!d.row.isConnected) return;
      drJust=Date.now();
      settling=true;
      var doUnpin=!canceled&&d.unpin;
      var to=(canceled||doUnpin)?d.from:d.to;
      if(canceled||doUnpin) applyShifts(d,d.from);
      var slot=slotDelta(d,to);
      if(d.slotEl) d.slotEl.classList.remove('show');
      drawer.classList.remove('mn-dr-sorting');
      drawer.classList.add('mn-dr-settling');
      d.row.classList.remove('mn-dr-lift','mn-dr-moving');
      d.row.classList.add('mn-dr-drop');
      d.row.style.transform=doUnpin?'translateY('+(d.minDy).toFixed(1)+'px) scale(.8)':'translateY('+slot.toFixed(1)+'px) scale(1)';
      if(doUnpin) d.row.style.opacity='0';
      setTimeout(function(){
        if(d.slotEl&&d.slotEl.parentNode) d.slotEl.parentNode.removeChild(d.slotEl);
        drawer.classList.remove('mn-dr-settling');
        for(var i=0;i<d.rows.length;i++){
          d.rows[i].classList.remove('mn-dr-shift','mn-dr-drop');
          d.rows[i].style.transform='';
          d.rows[i].style.opacity='';
        }
        if(doUnpin){
          var rid=d.row.getAttribute('data-drid');
          drawerSavePins(drawerPinnedIds().filter(function(id){ return id!==rid; }));
          renderDrawerMenu();
          buzz([6,25,6]);
          toast('已移出侧栏');
        }else if(!canceled&&to!==d.from){
          var visIds=d.rows.map(function(r){ return r.getAttribute('data-drid'); });
          var movedId=visIds.splice(d.from,1)[0];
          visIds.splice(to,0,movedId);
          drawerSavePins(visIds);
          renderDrawerMenu();
          buzz(8);
        }
        settling=false;
      },220);
    }
    function onMove(e){
      if(!dg||e.pointerId!==dg.pid) return;
      if(!dg.on){
        if(Math.abs(e.clientY-dg.y0)>8||Math.abs(e.clientX-dg.x0)>8){ clearTimeout(dg.tm); dg=null; off(); }
        return;
      }
      dg.cy=e.clientY;
      place(dg);
    }
    function onUp(e){ if(dg&&e.pointerId===dg.pid) finish(false); }
    function onCancel(e){ if(dg&&e.pointerId===dg.pid) finish(true); }
    box.addEventListener('pointerdown',function(e){
      if(settling||dg) return;
      if(e.pointerType==='mouse'&&e.button!==0) return;
      var row=e.target.closest('.mn-me-row[data-drid]'); if(!row) return;
      dg={row:row,pid:e.pointerId,x0:e.clientX,y0:e.clientY,cy:e.clientY,on:false,moved:false,unpin:false,raf:0,tm:setTimeout(startDrag,380)};
      document.addEventListener('pointermove',onMove);
      document.addEventListener('pointerup',onUp);
      document.addEventListener('pointercancel',onCancel);
      document.addEventListener('touchmove',onTM,{passive:false});
      document.addEventListener('contextmenu',onCM);
    });
  })();
  /* [位置:phone-drawer.js·buildDrawer·更多区自动收起] [滑动会话列表/点列表空白自动收起] [11-20：更多展开时，在会话列表区上下滑动、或点到列表空白处（非会话行/按钮）就收起更多区，不用专门去够「收起」] [注释时间 2026-11-20] */
  (function(){
    var tsX=0, tsY=0, armed=false;
    drawer.addEventListener('touchstart',function(e){
      if(e.touches.length!==1){ armed=false; return; }
      var t=e.touches[0];
      tsX=t.clientX; tsY=t.clientY;
      armed=!!(e.target.closest&&e.target.closest('.mn-chats'))&&drawer.classList.contains('me-open');
    },{passive:true});
    drawer.addEventListener('touchmove',function(e){
      if(!armed||e.touches.length!==1) return;
      var t=e.touches[0], dx=t.clientX-tsX, dy=t.clientY-tsY;
      if(Math.abs(dy)>12&&Math.abs(dy)>Math.abs(dx)*1.2){
        armed=false; setMoreOpen(false); buzz(5);
      }
    },{passive:true});
    drawer.addEventListener('click',function(e){
      if(!drawer.classList.contains('me-open')) return;
      var t=e.target;
      if(!t.closest||!t.closest('.mn-chats')) return;
      if(t.closest('.cs-it,.cs-mbar,.cs-hint,button,input,a,[role="button"]')) return;
      setMoreOpen(false); buzz(5);
    });
  })();
  drawer.addEventListener('click',function(e){
    if(Date.now()-drJust<450) return;
    if(e.target.closest('#mnPocketBtn')){ openPocket(); return; }
    if(e.target.closest('#mnProjBtn')){ buzz(6); if(P.chats&&P.chats.openProjects) P.chats.openProjects(); return; }
    if(e.target.closest('#mnArchBtn')){ buzz(6); if(P.chats&&P.chats.openArchView) P.chats.openArchView(); return; }
    if(e.target.closest('#mnMeMoreBtn')){ setMoreOpen(true); buzz(5); return; }
    if(e.target.closest('#mnMeFoldBtn')){ setMoreOpen(false); buzz(5); return; }
    /* [位置:phone-drawer.js·侧栏点击打开应用] [打开应用与「我的」子页不强收抽屉] [11-28：去掉 closeDrawer 与 340ms 等待，应用直接盖在抽屉之上打开，返回即回到抽屉；与 #mnSetBtn 行为一致] [注释时间 2026-11-28] */
    var ab=e.target.closest('[data-minapp]');
    if(ab){
      var aid=ab.getAttribute('data-minapp');
      buzz(6);
      if(P.open) P.open(aid,ab);
      return;
    }
    var b=e.target.closest('[data-mego]'); if(!b) return;
    var k=b.getAttribute('data-mego');
    buzz(6);
    if(meHost){
      var t=meHost.querySelector('.pg [data-go="'+k+'"]');
      if(t) t.click();
    }
  });
  drawer.querySelector('#mnSetBtn').addEventListener('click',function(){
    var btn=this;
    buzz(6);
    if(P.open) P.open('set',btn);
  });

  bindClose();

  if(P.markAv) P.markAv();
  return drawer;
}

/* 推开式：聊天层在上、侧栏在下；聊天层整层右移 = 露出侧栏（和月夜玻璃「回会话列表」同手感）。
   p=0 关、p=1 全开；拖动中 p 由手指决定，松手后由 openDrawer/closeDrawer 带过渡落位 */
function chatEl(){ return D.querySelector('.win.tk-layer'); }
function paneEl(){ return drawer&&drawer.querySelector('.mn-pane'); }
function place(p){
  var c=chatEl(), pane=paneEl(), W=pane?pane.offsetWidth:0;
  if(c){ c.style.transform=p?'translateX('+(p*W)+'px)':''; c.classList.toggle('mn-pushed',p>0); }
  if(pane) pane.style.transform='translateX('+(-(1-p)*28)+'%)';
}
var moreFoldT=0;
function openDrawer(){
  clearTimeout(moreFoldT);
  buildDrawer();
  root.classList.remove('mn-dragging');
  drawer.classList.remove('dragging');
  isOpen=true;
  drawer.classList.add('open');
  if(P.appear&&P.appear.syncBar) P.appear.syncBar();
  place(1);
  syncSel();
  /* [位置:phone-drawer.js·openDrawer·列表静默刷新] [11-20：列表的名字/状态只在 load 时才拉，聊天页起完名、锁屏期间唤醒改的名，侧栏一直显示旧的（「新会话」）；每次拉开侧栏静默刷一次名单（15 秒节流，load 只在内容有变时重画、不闪），当前行高亮被重画冲掉由 csLs 的 observer 重新点亮] [注释时间 2026-11-20] */
  var now=Date.now();
  if(now-metaFreshAt>3000){ metaFreshAt=now; if(P.chats&&P.chats.refresh){ try{ P.chats.refresh(); }catch(e){} } }
  if(P.markAv) P.markAv();
}
function syncSel(){
  if(!csWin) return;
  var id=(P.talkCtx&&P.talkCtx.id)||'';
  Array.prototype.forEach.call(csWin.querySelectorAll('#csLs .cs-it'),function(r){
    r.classList.toggle('cs-sel',!!id&&r.getAttribute('data-id')===id);
  });
}
/* [位置:phone-drawer.js·closeDrawer] [抽屉收起时自动收起「更多」列表] [11-21：侧栏关闭动画结束后若「更多」仍展开，自动折叠并复位滚动条，避免关抽屉瞬间画面跳动] [注释时间 2026-11-21] */
function closeDrawer(){
  if(!drawer) return;
  root.classList.remove('mn-dragging');
  drawer.classList.remove('dragging');
  isOpen=false;
  drawer.classList.remove('open');
  if(P.appear&&P.appear.syncBar) P.appear.syncBar();
  place(0);
  clearTimeout(moreFoldT);
  if(drawer.classList.contains('me-open')){
    moreFoldT=setTimeout(function(){ if(!isOpen) setMoreOpen(false); },340);
  }
}
/* [位置:phone-drawer.js·setMoreOpen] [更多区展开/收起状态管理] [11-20：从 buildDrawer 内提为全局，进会话时也要能顺手收起；收起时整个抽屉回顶部，展开时会话列表回顶部] [注释时间 2026-11-20] */
function setMoreOpen(on){
  if(!drawer) return;
  var mb=drawer.querySelector('#mnMeMoreBtn'), eb=drawer.querySelector('#mnMeExtra'), ms=drawer.querySelector('#mnScroll');
  if(eb) eb.classList.toggle('open',on);
  if(mb){ mb.hidden=on; mb.setAttribute('aria-expanded',on?'true':'false'); }
  drawer.classList.toggle('me-open',on);
  if(!on&&ms) ms.scrollTop=0;
  if(on){ var cs=drawer.querySelector('.mn-cs-host .cs-sc'); if(cs) cs.scrollTop=0; }
}
/* [位置:phone-drawer.js·setInGroup] [进会话组时收起顶部功能区] [11-21：进组后隐藏「永久上下文/主题/日记/更多」区，让组内会话列表直接顶到抽屉上方展开；若「更多」正展开一并收起] [注释时间 2026-11-21] */
function setInGroup(on){
  if(!drawer) return;
  if(on&&drawer.classList.contains('me-open')) setMoreOpen(false);
  drawer.classList.toggle('in-grp',!!on);
}
function setNewLabel(txt){
  if(!drawer) return;
  var sp=drawer.querySelector('#mnNewBtn span');
  if(sp) sp.textContent=txt||'新聊天';
}
/* 跟手拖动（左缘右划由 phone-swipeback.js 统一判定后调这三个） */
function dragStart(){
  buildDrawer(); drawer.classList.add('dragging'); root.classList.add('mn-dragging'); syncSel();
}
function dragTo(dx){
  var W=paneEl().offsetWidth||1; place(Math.max(0,Math.min(1,dx/W)));
}
function dragEnd(dx,v){
  var W=paneEl().offsetWidth||1;
  if(dx/W>.3||(v>.5&&dx>40)) openDrawer(); else closeDrawer();
}
/* 侧栏打开后：往左划（侧栏里或露出的那条聊天页上）跟手收回；点露出的聊天页也收回。
   侧栏里会话行自带的「左滑露出详情」在这里不要——左滑只绑一件事 */
function bindClose(){
  var sx=0, sy=0, lx=0, lt=0, v=0, on=false, lock=false;
  function inScope(t){
    if(!t||!t.closest) return false;
    if(t.closest('.ses-pop,.cs-ov,.cs-dw,.pg-sheet,.pg-sub')) return false;
    return !!t.closest('.mn-pane,.win.tk-layer');
  }
  D.addEventListener('touchstart',function(e){
    if(!isOpen||e.touches.length!==1||!inScope(e.target)||(drawer&&drawer.classList.contains('mn-dr-sorting'))){ on=false; return; }
    var t=e.touches[0]; sx=lx=t.clientX; sy=t.clientY; lt=performance.now(); v=0; on=true; lock=false;
  },{passive:true,capture:true});
  D.addEventListener('touchmove',function(e){
    if(!on||!isOpen||e.touches.length!==1) return;
    if(drawer&&drawer.classList.contains('mn-dr-sorting')){ on=false; return; }
    var t=e.touches[0], dx=t.clientX-sx, dy=t.clientY-sy;
    if(!lock){
      if(Math.abs(dy)>14&&Math.abs(dy)>Math.abs(dx)){ on=false; return; }
      if(dx>-10) return;
      lock=true; drawer.classList.add('dragging'); root.classList.add('mn-dragging');
    }
    if(e.cancelable) e.preventDefault();
    var now=performance.now(); v=(t.clientX-lx)/Math.max(1,now-lt); lx=t.clientX; lt=now;
    var W=paneEl().offsetWidth||1; place(Math.max(0,Math.min(1,1+dx/W)));
  },{passive:false,capture:true});
  function end(e){
    if(!on) return; on=false;
    if(!lock) return; lock=false;
    var x=(e.changedTouches&&e.changedTouches[0])?e.changedTouches[0].clientX:lx;
    var dx=x-sx, W=paneEl().offsetWidth||1;
    if(-dx/W>.25||(v<-.5&&dx<-40)){ buzz(8); closeDrawer(); } else openDrawer();
  }
  D.addEventListener('touchend',end,{passive:true,capture:true});
  D.addEventListener('touchcancel',function(){ if(lock){ lock=false; on=false; openDrawer(); } on=false; },{passive:true,capture:true});

  /* 会话行的横向拖动不给它：它收不到向左的 pointermove，行就不会被拽出来 */
  var px=0, py=0;
  drawer.addEventListener('pointerdown',function(e){ px=e.clientX; py=e.clientY; },true);
  drawer.addEventListener('pointermove',function(e){
    var dx=e.clientX-px, dy=e.clientY-py;
    if(dx<-6&&Math.abs(dx)>Math.abs(dy)*1.2&&e.target.closest&&e.target.closest('.mn-chats')) e.stopPropagation();
  },true);

  /* 点露出的那条聊天页 = 收回侧栏，这一下不穿透到聊天页 */
  D.addEventListener('click',function(e){
    if(!isOpen||!e.target.closest||e.target.closest('.mn-drawer')||!e.target.closest('.win.tk-layer')) return;
    e.preventDefault(); e.stopPropagation(); closeDrawer();
  },true);
}

/* 根聊天页启动：打开最近会话（或默认会话） */
function openRootChat(sid){
  buildDrawer();
  var hotSid=window.__phHotRestore&&window.__phHotRestore.sid;
  var target=sid||hotSid||getLastSid();
  if(!target){
    try{
      var c0=P.net&&P.net.peek&&P.net.peek('chats');
      if(c0&&c0.sessions&&c0.sessions.length) target=c0.sessions[0].id;
    }catch(e){}
  }
  if(!target) target='default';
  setLastSid(target);
  if(P.chats&&P.chats.switchTo){
    P.chats.switchTo(target);
  }else{
    var app=P.app&&P.app('talk');
    if(app){
      P.talkCtx={id:target,name:(P.names&&P.names.ai)?P.names.ai():'助手'};
      var t=document.createElement('div'); t.className='win tk-layer'; t.dataset.win='talk'; t.style.zIndex='20'; t.style.background='var(--tkbg,#eef4fb)'; t.innerHTML=app.html();
      D.appendChild(t); try{ app.setup(t); }catch(err){ console.error(err); }
    }
  }
}

/* 监听聊天层打开，记录最近会话 id，并把聊天顶栏返回键改成打开侧栏 */
new MutationObserver(function(muts){
  muts.forEach(function(m){
    Array.prototype.forEach.call(m.addedNodes,function(n){
      if(n.nodeType===1&&n.classList&&n.classList.contains('tk-layer')){
        if(P.talkCtx&&P.talkCtx.id) setLastSid(P.talkCtx.id);
        setMoreOpen(false);
        closeDrawer();
        var bk=n.querySelector('.tk-top .back');
        if(bk){
          bk.setAttribute('aria-label','打开侧栏');
          bk.addEventListener('click',function(e){
            e.stopImmediatePropagation();
            e.preventDefault();
            buzz(6);
            openDrawer();
          },true);
        }
      }
    });
  });
}).observe(D,{childList:true});

/* 极简设置页：直接复用配置页（AI / 模型 / 账号与数据，其中「其他」作为账号与数据里的跳转子页），顶部加个人名片卡 */
function minSetHTML(){
  var cfgHtml=(P.pages&&P.pages.cfgBodyHTML)?P.pages.cfgBodyHTML():'';
  var esc=P.esc||function(s){ return String(s).replace(/[&<>"]/g,function(c){ return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]; }); };
  var nm=(P.names&&P.names.me)?P.names.me():'用户';
  var card='<button class="me-card mn-set-card tap" type="button" id="mnSetProf"><div class="av me" data-l="'+esc(Array.from(nm)[0]||'用')+'"></div><div class="tx"><b>'+esc(nm)+'</b><small class="me-sg">'+esc(getSign())+'</small></div><svg class="ch" viewBox="0 0 24 24"><path d="m9 6 6 6-6 6"/></svg></button>';
  return P.pages.shell('设置','',card+cfgHtml);
}

function minSetSetup(win){
  var sc=win.querySelector('.pg-sc');
  if(P.pages&&P.pages.mountCfg) P.pages.mountCfg(win,sc,function(){});
  var card=win.querySelector('#mnSetProf');
  if(card){
    card.addEventListener('click',function(){
      buzz(6);
      var esc=P.esc||function(s){ return String(s).replace(/[&<>"]/g,function(c){ return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]; }); };
      var nm=(P.names&&P.names.me)?P.names.me():'用户';
      P.pages.sheet(win,'我的名片',
        '<div class="me-pf"><div class="av me" data-l="'+esc(Array.from(nm)[0]||'用')+'"></div></div>'+
        '<div class="pg-g"><div class="pg-r col"><span class="rt"><b>名字</b></span><input class="pg-in" style="margin-top:8px" value="'+esc(nm)+'"></div>'+
        '<div class="pg-r col"><span class="rt"><b>签名</b></span><input class="pg-in" style="margin-top:8px" value="'+esc(getSign())+'"></div></div>'+
        '<div class="pg-bts" style="padding:14px 0 0"><button class="pg-btn pri tap" data-ok>好</button></div>',
        function(sh,close){
          if(P.markAv) P.markAv();
          sh.querySelector('[data-ok]').addEventListener('click',function(){
            var ins=sh.querySelectorAll('input');
            var nn=(ins[0].value||'').trim()||'用户', ns=ins[1].value||'';
            try{ localStorage.setItem('ph.me.sign',ns); }catch(e){}
            if(P.names) P.names.set({me:nn});
            if(P.net&&P.net.req) P.net.req('/heartbeat/admin/chat-settings',{method:'PUT',body:{cfg_patch:{user_name:nn}}}).catch(function(){});
            card.querySelector('b').textContent=nn;
            card.querySelector('.me-sg').textContent=ns;
            var av=card.querySelector('.av'); if(av) av.setAttribute('data-l',Array.from(nn)[0]||'用');
            if(P.markAv) P.markAv();
            close(); toast('改好了'); buzz(8);
          });
        }
      );
    });
  }
  if(P.markAv) P.markAv();
}

/* 极简布局下：先挂载 P.minLayout，再触发 openRootChat（确保 buildDrawer -> chats.setup 时 P.minLayout.on 已就绪）[注释时间 2026-11-24] */
P.minLayout={
  on:true,
  openDrawer:openDrawer,
  closeDrawer:closeDrawer,
  isDrawerOpen:function(){ return isOpen; },
  dragStart:dragStart,
  dragTo:dragTo,
  dragEnd:dragEnd,
  openRootChat:openRootChat,
  setInGroup:setInGroup,
  setNewLabel:setNewLabel,
  openPocket:openPocket,
  minSetHTML:minSetHTML,
  minSetSetup:minSetSetup
};

/* 极简布局下：如果页面已经解锁（例如截图工具直接隐藏了锁屏），立即打开根聊天页；
   若锁屏还在，等它被隐藏/解锁时也自动补开（兼容外部直接改 lock.style.visibility/display 的解锁方式） */
(function(){
  function checkUnlocked(){
    if(D.querySelector('.win.tk-layer')) return true;
    var lk=document.getElementById('lock');
    if(!lk||lk.style.visibility==='hidden'||lk.style.display==='none'||getComputedStyle(lk).visibility==='hidden'||getComputedStyle(lk).display==='none'){
      openRootChat();
      return true;
    }
    return false;
  }
  if(!checkUnlocked()){
    var lk=document.getElementById('lock');
    if(lk){
      var mo=new MutationObserver(function(){ if(checkUnlocked()) mo.disconnect(); });
      mo.observe(lk,{attributes:true,attributeFilter:['style','class']});
    }
  }
})();
})();
