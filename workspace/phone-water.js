/* [位置:phone-water.js·整个文件] [桌面动态水波与焦散引擎] [2026-11-28：WebGL1 单次解析梯度实现四道正弦波水面 + 小巧轻柔点击涟漪 + 坡度折射 + 星月水面倒影折射 + 域扭曲 FBM 水映流云倒影（云少薄纱、云多棉花，带月华银边/日光透光）+ Dave_Hoskins/joltz0r 双层焦散亮网 + canvas 叶缝漏光光斑 + 贴合当前日夜/晨昏壁纸色调；仅在小手机布局且桌面/锁屏实际可见时运行，打开任何 App 或切后台立即 cancelAnimationFrame 彻底静止、零后台消耗；主题页「桌面水波」开关可随时启停] [注释时间 2026-11-28 改：加入水映流云倒影并替代旧 CSS 椭圆云] */
(function(){
"use strict";
var P=window.PH; if(!P) return;
var D=P.D, reduce=!!P.reduce;
var KEY='ph.water.v1';
var MAX_RIP=6;
var MAX_STARS=32;

function isMinLayout(){ return document.documentElement.classList.contains('min-layout'); }
function isLocked(){ return !document.documentElement.classList.contains('ph-unlocked'); }
function isSeaWall(){ var lw=document.documentElement.getAttribute('data-lockwall'); return lw?lw!=='sky':!isMinLayout(); }
function readEnabled(){
  try{
    var v=localStorage.getItem(KEY);
    return v===null?true:(v==='1');
  }catch(e){ return true; }
}
var enabled=readEnabled();

var cv=null, gl=null, prog=null, dappleTex=null, moonTex=null, moonUploadedPhase=-999;
var initTried=false, glOk=false, softGL=false;
var loc={}, W=0, H=0;
var running=false, rafId=0, lastFrame=0, simTime=0, lastNow=0;
var ripples=[]; /* {x, y, age, amp} */
var smNight=-1, smDawn=0, smDusk=0, smWash=0, smCloud=0.25;

var VS=[
  'attribute vec2 aPos;',
  'varying vec2 vUv;',
  'void main(){',
  '  vUv = aPos * 0.5 + 0.5;',
  '  gl_Position = vec4(aPos, 0.0, 1.0);',
  '}'
].join('\n');

var FS=[
  'precision mediump float;',
  'varying vec2 vUv;',
  'uniform float uTime;',
  'uniform float uAspect;',
  'uniform float uNight;',
  'uniform float uDawn;',
  'uniform float uDusk;',
  'uniform float uWash;',
  'uniform float uCloud;',
  'uniform vec4 uRip[6];',
  'uniform sampler2D uDapple;',
  'uniform sampler2D uMoonTex;',
  'uniform vec4 uMoonRect;',
  'uniform float uMoonA;',
  'uniform vec4 uStars[32];',
  '',
  '/* 轻量二维值噪声 + 4层 FBM（用于域扭曲流云倒影） */',
  'float hash21(vec2 p){',
  '  p = fract(p * vec2(123.34, 456.21));',
  '  p += dot(p, p + 45.32);',
  '  return fract(p.x * p.y);',
  '}',
  'float vnoise(vec2 p){',
  '  vec2 i = floor(p);',
  '  vec2 f = fract(p);',
  '  f = f * f * (3.0 - 2.0 * f);',
  '  float a = hash21(i);',
  '  float b = hash21(i + vec2(1.0, 0.0));',
  '  float c = hash21(i + vec2(0.0, 1.0));',
  '  float d = hash21(i + vec2(1.0, 1.0));',
  '  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);',
  '}',
  'float fbm(vec2 p){',
  '  float v = 0.0;',
  '  float a = 0.52;',
  '  mat2 rot = mat2(0.80, -0.60, 0.60, 0.80);',
  '  for(int i = 0; i < 4; i++){',
  '    v += a * vnoise(p);',
  '    p = rot * p * 2.03 + vec2(17.1, 31.7);',
  '    a *= 0.48;',
  '  }',
  '  return v;',
  '}',
  '',
  '/* 1. 四道方向/快慢不同的正弦波 + 轻巧收束的点击涟漪（单次解析计算高度与坡度） */',
  'vec3 waveHS(vec2 uv, float t){',
  '  vec2 p = vec2(uv.x * uAspect, uv.y);',
  '  float h = 0.0;',
  '  vec2 g = vec2(0.0);',
  '  float ph1 = dot(p, vec2(7.20, 3.31)) + t * 0.82;',
  '  h += sin(ph1) * 0.28; g += cos(ph1) * 0.28 * vec2(7.20 * uAspect, 3.31);',
  '  float ph2 = dot(p, vec2(-6.45, 8.11)) - t * 1.08;',
  '  h += sin(ph2) * 0.22; g += cos(ph2) * 0.22 * vec2(-6.45 * uAspect, 8.11);',
  '  float ph3 = dot(p, vec2(4.97, -12.83)) + t * 1.32;',
  '  h += sin(ph3) * 0.15; g += cos(ph3) * 0.15 * vec2(4.97 * uAspect, -12.83);',
  '  float ph4 = dot(p, vec2(-16.37, -8.74)) - t * 0.70;',
  '  h += sin(ph4) * 0.10; g += cos(ph4) * 0.10 * vec2(-16.37 * uAspect, -8.74);',
  '  for(int i = 0; i < 6; i++){',
  '    vec4 r = uRip[i];',
  '    if(r.w > 0.001){',
  '      vec2 dv = (uv - r.xy) * vec2(uAspect, 1.0);',
  '      float d = length(dv) + 0.0001;',
  '      float rad = r.z * 0.21;',
  '      float dr = d - rad;',
  '      float env = exp(-dr * dr * 540.0) * exp(-r.z * 1.95) * exp(-d * 5.2) * r.w * 1.25;',
  '      float s = sin(dr * 64.0);',
  '      float c = cos(dr * 64.0);',
  '      h += s * env;',
  '      float dhd = (64.0 * c - (1080.0 * dr + 5.2) * s) * env;',
  '      g += (dv / d) * vec2(uAspect, 1.0) * dhd;',
  '    }',
  '  }',
  '  return vec3(h, g);',
  '}',
  '',
  '/* 3. Dave_Hoskins / joltz0r Tileable Water Caustic：5次迭代 + 1/length + 8次方 */',
  'float causticLayer(vec2 uv, float t){',
  '  vec2 p = mod(uv * 6.2831853, 6.2831853) - 250.0;',
  '  vec2 i = p;',
  '  float c = 1.0;',
  '  float inten = 0.005;',
  '  for(int n = 0; n < 5; n++){',
  '    float tn = t * (1.0 - (3.5 / float(n + 1)));',
  '    i = p + vec2(cos(tn - i.x) + sin(tn + i.y), sin(tn - i.y) + cos(tn + i.x));',
  '    c += 1.0 / length(vec2(p.x / (sin(i.x + tn) / inten), p.y / (cos(i.y + tn) / inten)));',
  '  }',
  '  c /= 5.0;',
  '  c = 1.17 - pow(c, 1.4);',
  '  return clamp(pow(abs(c), 8.0), 0.0, 1.35);',
  '}',
  '',
  '/* 贴合小手机 phone-sea.css 的日间/夜间渐变底图（顶部 y=0，底部 y=1） */',
  'vec3 wallGrad(vec2 uv){',
  '  float y = clamp(uv.y, 0.0, 1.0);',
  '  vec3 d0 = vec3(0.839, 0.902, 0.969);',
  '  vec3 d1 = vec3(0.718, 0.812, 0.933);',
  '  vec3 d2 = vec3(0.573, 0.698, 0.882);',
  '  vec3 d3 = vec3(0.424, 0.565, 0.808);',
  '  vec3 dayCol = y < 0.32 ? mix(d0, d1, y / 0.32) : (y < 0.66 ? mix(d1, d2, (y - 0.32) / 0.34) : mix(d2, d3, (y - 0.66) / 0.34));',
  '  vec3 n0 = vec3(0.310, 0.353, 0.612);',
  '  vec3 n1 = vec3(0.239, 0.275, 0.533);',
  '  vec3 n2 = vec3(0.165, 0.188, 0.439);',
  '  vec3 n3 = vec3(0.102, 0.114, 0.298);',
  '  vec3 nightCol = y < 0.36 ? mix(n0, n1, y / 0.36) : (y < 0.66 ? mix(n1, n2, (y - 0.36) / 0.30) : mix(n2, n3, (y - 0.66) / 0.34));',
  '  vec2 mg = (uv - vec2(0.5, 0.58)) / vec2(0.72, 0.24);',
  '  nightCol += vec3(0.667, 0.667, 0.871) * (0.14 * exp(-dot(mg, mg) * 1.6));',
  '  vec3 col = mix(dayCol, nightCol, uNight);',
  '  if(uDawn > 0.01){',
  '    vec3 dawnC = mix(vec3(1.0, 0.925, 0.878), vec3(0.969, 0.729, 0.690), smoothstep(0.15, 1.0, y));',
  '    col = mix(col, dawnC, uDawn * 0.42 * smoothstep(0.05, 0.95, y));',
  '  }',
  '  if(uDusk > 0.01){',
  '    vec3 duskC = mix(vec3(0.588, 0.557, 0.804), vec3(0.988, 0.769, 0.573), smoothstep(0.1, 1.0, y));',
  '    col = mix(col, duskC, uDusk * 0.44);',
  '  }',
  '  if(uWash > 0.01){',
  '    vec3 washC = mix(vec3(0.486, 0.549, 0.667), vec3(0.24, 0.28, 0.40), uNight);',
  '    col = mix(col, washC, uWash * 0.32);',
  '  }',
  '  float bed = sin(uv.x * uAspect * 11.0 + sin(uv.y * 9.0)) * cos(uv.y * 13.0 - uv.x * 5.0);',
  '  col *= 1.0 + bed * mix(0.022, 0.016, uNight);',
  '  return col;',
  '}',
  '',
  'void main(){',
  '  vec2 uv = vec2(vUv.x, 1.0 - vUv.y);',
  '  float t = uTime;',
  '  vec3 hs = waveHS(uv, t);',
  '  float hC = hs.x;',
  '  vec2 slope = hs.yz;',
  '',
  '  /* 2. 折射：坡度推歪底图采样坐标 */',
  '  vec2 ruv = clamp(uv + slope * 0.0026, vec2(0.0), vec2(1.0));',
  '  vec3 base = wallGrad(ruv);',
  '',
  '  /* 5a. 深度红光吸收（轻度调和，保留原壁纸日夜色调） */',
  '  float depth = mix(0.12, 0.72, uv.y) + clamp(hC * 0.06, -0.08, 0.08);',
  '  vec3 absorb = mix(vec3(0.24, 0.10, 0.06), vec3(0.18, 0.12, 0.04), uNight);',
  '  base *= exp(-absorb * depth * 0.42);',
  '',
  '  /* 6a. 写实星星水面倒影：针尖细点 + 真实色温 + 波纹/涟漪过处微拉丝碎影（先于月亮绘制以便月盘自然遮挡背景星光） */',
  '  vec2 sRefUv = uv + slope * 0.0034;',
  '  float sMag = length(slope);',
  '  vec2 sDir = sMag > 0.02 ? normalize(vec2(slope.x * uAspect, slope.y)) : vec2(1.0, 0.0);',
  '  vec2 sPerp = vec2(-sDir.y, sDir.x);',
  '  float stretch = 1.0 + clamp((sMag - 1.2) * 0.28, 0.0, 2.4);',
  '  for(int j = 0; j < 32; j++){',
  '    vec4 st = uStars[j];',
  '    if(st.w > 0.004){',
  '      vec2 dvec = (sRefUv - st.xy) * vec2(uAspect, 1.0);',
  '      float along = dot(dvec, sDir);',
  '      float across = dot(dvec, sPerp);',
  '      float sr = max(st.z, 0.00095);',
  '      float d2 = (along / stretch) * (along / stretch) + across * across;',
  '      /* 针尖核心：紧致高斯点，无发糊圆球 */',
  '      float core = exp(-d2 / (sr * sr * 0.88));',
  '      /* 仅主星保留极微弱紧贴核心的星晕 */',
  '      float halo = exp(-sqrt(d2) / (sr * 2.1)) * 0.18 * smoothstep(0.0011, 0.0018, sr);',
  '      /* 涟漪/波峰强处短暂碎出一粒极细次生光屑 */',
  '      float splitAmt = clamp((sMag - 2.4) * 0.16, 0.0, 0.48);',
  '      float shard = 0.0;',
  '      if(splitAmt > 0.01){',
  '        vec2 shv = dvec - sDir * (sr * 3.0);',
  '        shard = exp(-dot(shv, shv) / (sr * sr * 0.95)) * splitAmt;',
  '      }',
  '      float tintK = hash21(st.xy * 137.3);',
  '      vec3 sCol = tintK < 0.30 ? vec3(0.79, 0.88, 1.0) : (tintK < 0.56 ? vec3(1.0, 0.93, 0.84) : vec3(0.97, 0.98, 1.0));',
  '      base += sCol * (core * 1.15 + halo + shard) * st.w;',
  '    }',
  '  }',
  '',
  '  /* 6b. 写实月亮水面倒影：平静处清冽显月海，波纹/涟漪经过处微微切碎拉丝 */',
  '  if(uMoonA > 0.01 && uMoonRect.z > 0.001){',
  '    vec2 mRefUv = uv + slope * 0.0032;',
  '    vec2 mUv = (mRefUv - uMoonRect.xy) / (uMoonRect.zw * 2.0) + 0.5;',
  '    if(mUv.x > 0.0 && mUv.x < 1.0 && mUv.y > 0.0 && mUv.y < 1.0){',
  '      vec4 mc = texture2D(uMoonTex, mUv);',
  '      float ripCut = clamp((sMag - 1.8) * 0.16, 0.0, 0.42);',
  '      if(ripCut > 0.01){',
  '        vec2 off = vec2(slope.x * 0.0042, 0.0);',
  '        vec4 mcL = texture2D(uMoonTex, clamp(mUv + off, vec2(0.0), vec2(1.0)));',
  '        vec4 mcR = texture2D(uMoonTex, clamp(mUv - off, vec2(0.0), vec2(1.0)));',
  '        mc = mix(mc, (mc * 0.5 + mcL * 0.25 + mcR * 0.25), ripCut);',
  '      }',
  '      float mShimmer = 0.94 + 0.06 * clamp(hC, -1.0, 1.0);',
  '      float mAlpha = clamp(mc.a * uMoonA * mShimmer, 0.0, 1.0);',
  '      base = mix(base, mc.rgb, mAlpha);',
  '    }',
  '  }',
  '',
  '  /* 6c. 水映流云倒影：域扭曲双层 FBM；云少偏横向丝缕薄纱，云多偏蓬松棉花，带月华银边/日光透光，且吃同一份水面坡度折射 */',
  '  vec2 cRefUv = uv + slope * 0.0052;',
  '  float fluff = smoothstep(0.15, 0.82, uCloud);',
  '  vec2 cScale = mix(vec2(1.15, 2.55), vec2(1.75, 1.85), fluff);',
  '  vec2 cp = vec2(cRefUv.x * uAspect, cRefUv.y) * cScale;',
  '  /* 域扭曲：让薄纱更拉丝、棉花更蓬松自然，彻底消除几何感 */',
  '  vec2 warp = vec2(fbm(cp * 0.85 + vec2(t * 0.012, 1.3)), fbm(cp * 0.85 + vec2(-t * 0.009, 5.7))) - 0.5;',
  '  float warpAmp = mix(0.95, 0.58, fluff);',
  '  float cHi = fbm(cp * 1.15 + warp * warpAmp + vec2(t * 0.014, t * 0.004));',
  '  float cLo = fbm(cp * 2.15 - warp * (warpAmp * 0.55) + vec2(t * 0.024, -t * 0.006));',
  '  float cRaw = cHi * 0.6 + cLo * 0.4;',
  '  float thrLo = mix(0.57, 0.38, fluff);',
  '  float thrHi = mix(0.86, 0.72, fluff);',
  '  float cDens = smoothstep(thrLo, thrHi, cRaw);',
  '  /* 棉花云再多叠一点轻软团块体积感 */',
  '  cDens = mix(cDens * 0.85, pow(cDens, 0.88), fluff);',
  '  /* 越靠近画面下方越融进水色，上方与中段倒影最柔美 */',
  '  float cVert = smoothstep(0.98, 0.14, uv.y) * (0.72 + 0.28 * smoothstep(0.0, 0.14, uv.y));',
  '  float cVis = cDens * cVert;',
  '  if(cVis > 0.004){',
  '    vec2 lightPos = mix(vec2(0.72, 0.14), uMoonRect.xy, uNight);',
  '    float lProx = exp(-length((cRefUv - lightPos) * vec2(uAspect, 1.0)) * 2.8);',
  '    float cEdge = smoothstep(0.04, 0.38, cDens) * (1.0 - smoothstep(0.40, 0.90, cDens));',
  '    /* 棉花厚处微暗、边缘薄处透亮（银边/金边） */',
  '    vec3 dayCore = mix(vec3(0.96, 0.98, 1.0), vec3(0.84, 0.90, 0.97), cDens * fluff * 0.55);',
  '    vec3 dayRim  = mix(vec3(1.0, 1.0, 1.0), vec3(1.0, 0.92, 0.84), max(uDawn, uDusk) * 0.75);',
  '    vec3 ngtCore = mix(vec3(0.46, 0.51, 0.76), vec3(0.32, 0.36, 0.58), cDens * fluff * 0.55);',
  '    vec3 ngtRim  = vec3(0.88, 0.91, 1.0);',
  '    vec3 clCol = mix(dayCore, ngtCore, uNight);',
  '    vec3 clRim = mix(dayRim, ngtRim, uNight);',
  '    clCol = mix(clCol, clRim, clamp(cEdge * 0.65 + lProx * (0.45 + 0.45 * cEdge), 0.0, 1.0));',
  '    float cAlpha = cVis * mix(mix(0.22, 0.36, fluff), mix(0.18, 0.30, fluff), uNight);',
  '    base = mix(base, clCol, clamp(cAlpha, 0.0, 0.46));',
  '  }',
  '',
  '  /* 3. 双层焦散亮网（一大一小、一快一慢，6:4 混，受水面坡度推动） */',
  '  vec2 cUvBase = (uv + slope * 0.0038) * vec2(uAspect, 1.0);',
  '  float cBig = causticLayer(cUvBase * 0.72 + vec2(t * 0.010, t * 0.007), t * 0.34);',
  '  float cSml = causticLayer(cUvBase * 1.18 - vec2(t * 0.015, -t * 0.011), t * 0.50 + 1.9);',
  '  float caust = cBig * 0.6 + cSml * 0.4;',
  '',
  '  /* 4. 叶缝漏光光斑 */',
  '  vec2 dUv = fract(uv * vec2(0.92, 0.92) + vec2(t * 0.007, t * 0.0045) + slope * 0.0012);',
  '  float dapple = texture2D(uDapple, dUv).r;',
  '  float mask = mix(0.16, 1.0, smoothstep(0.15, 0.88, dapple));',
  '  float vFade = smoothstep(0.02, 0.24, uv.y) * (1.0 - 0.15 * smoothstep(0.88, 1.0, uv.y));',
  '  float caustAmt = caust * mask * vFade * (1.0 - uWash * 0.35);',
  '',
  '  vec3 cDay = mix(vec3(0.95, 0.985, 1.0), vec3(1.0, 0.94, 0.88), max(uDawn, uDusk) * 0.55);',
  '  vec3 cNight = vec3(0.76, 0.82, 1.0);',
  '  vec3 cCol = mix(cDay, cNight, uNight);',
  '  base += cCol * caustAmt * mix(0.30, 0.21, uNight);',
  '',
  '  /* 5b. 水面法线微高光 */',
  '  vec3 N = normalize(vec3(-slope.x * 0.055, -slope.y * 0.055, 1.0));',
  '  vec3 Ldir = normalize(mix(vec3(0.28, -0.45, 0.85), vec3(0.42, -0.52, 0.74), uNight));',
  '  float spec = pow(max(0.0, dot(N, Ldir)), 26.0);',
  '  base += cCol * spec * mix(0.22, 0.16, uNight) * (0.45 + 0.55 * mask);',
  '',
  '  /* 顶部极柔的天空/叶影倒映过渡 */',
  '  float topRef = smoothstep(0.38, 0.0, uv.y) * (1.0 - dapple * 0.5);',
  '  vec3 topTint = mix(vec3(0.88, 0.94, 0.99), vec3(0.30, 0.34, 0.58), uNight);',
  '  base = mix(base, topTint, topRef * 0.10);',
  '',
  '  gl_FragColor = vec4(clamp(base, 0.0, 1.0), 1.0);',
  '}'
].join('\n');

/* [位置:phone-water.js·makeDappleCanvas] [离屏叶缝漏光光斑纹理] [用 256x256 离屏 canvas 画柔和软光斑，边缘用叶形压出自然缺口，平铺无硬缝] [注释时间 2026-11-28] */
function makeDappleCanvas(){
  var c=document.createElement('canvas');
  c.width=256; c.height=256;
  var x=c.getContext('2d');
  x.fillStyle='#000';
  x.fillRect(0,0,256,256);
  var spots=[
    [52,62,64,.95],[168,48,56,.85],[128,144,72,.92],
    [36,196,58,.88],[214,188,62,.90],[182,116,44,.75],
    [88,224,48,.78],[228,84,42,.70]
  ];
  function wrapDraw(fn){
    for(var ox=-256;ox<=256;ox+=256)
      for(var oy=-256;oy<=256;oy+=256) fn(ox,oy);
  }
  x.globalCompositeOperation='lighter';
  spots.forEach(function(s){
    wrapDraw(function(ox,oy){
      var cx=s[0]+ox, cy=s[1]+oy, r=s[2];
      var g=x.createRadialGradient(cx,cy,r*.08,cx,cy,r);
      g.addColorStop(0,'rgba(255,255,255,'+s[3]+')');
      g.addColorStop(.52,'rgba(255,255,255,'+(s[3]*.52).toFixed(3)+')');
      g.addColorStop(1,'rgba(255,255,255,0)');
      x.fillStyle=g;
      x.beginPath(); x.arc(cx,cy,r,0,6.283); x.fill();
    });
  });
  x.globalCompositeOperation='source-over';
  var bites=[
    [82,42,34,14,.42],[148,74,38,15,-.55],[92,126,32,13,.82],
    [164,162,40,16,-.32],[58,176,34,14,.64],[206,154,36,15,-.72],
    [122,208,38,14,.25],[26,110,30,13,-.48],[224,226,34,14,.52]
  ];
  bites.forEach(function(b){
    wrapDraw(function(ox,oy){
      x.save();
      x.translate(b[0]+ox,b[1]+oy);
      x.rotate(b[4]);
      x.scale(1,b[3]/b[2]);
      var g=x.createRadialGradient(0,0,b[2]*.1,0,0,b[2]);
      g.addColorStop(0,'rgba(0,0,0,0.88)');
      g.addColorStop(.62,'rgba(0,0,0,0.48)');
      g.addColorStop(1,'rgba(0,0,0,0)');
      x.fillStyle=g;
      x.beginPath(); x.arc(0,0,b[2],0,6.283); x.fill();
      x.restore();
    });
  });
  return c;
}

function compile(type,src){
  var sh=gl.createShader(type);
  gl.shaderSource(sh,src);
  gl.compileShader(sh);
  if(!gl.getShaderParameter(sh,gl.COMPILE_STATUS)){
    try{ console.warn('[phone-water] shader compile:',gl.getShaderInfoLog(sh)); }catch(e){}
    gl.deleteShader(sh);
    return null;
  }
  return sh;
}

/* [位置:phone-water.js·initGL] [WebGL1 懒加载初始化] [仅在开关开启且非极简布局时初始化一次；若浏览器不支持 WebGL 则静默降级回原静态水纹与 2D 波纹线] [注释时间 2026-11-28] */
function initGL(){
  if(initTried) return glOk;
  initTried=true;
  var sky=document.getElementById('sky');
  if(!sky) return false;
  cv=document.createElement('canvas');
  cv.id='waterc';
  var sun=sky.querySelector('.sk-sun');
  sky.insertBefore(cv,sun||sky.firstChild);
  try{
    gl=cv.getContext('webgl',{alpha:false,antialias:false,depth:false,stencil:false,preserveDrawingBuffer:false,powerPreference:'low-power'})||
       cv.getContext('experimental-webgl',{alpha:false,antialias:false,depth:false,stencil:false});
  }catch(e){ gl=null; }
  if(!gl){
    cv.remove(); cv=null;
    return false;
  }
  try{
    var ext=gl.getExtension('WEBGL_debug_renderer_info');
    var ren=ext?String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)||''):String(gl.getParameter(gl.RENDERER)||'');
    softGL=/swiftshader|llvmpipe|software/i.test(ren);
  }catch(e){ softGL=false; }
  var vs=compile(gl.VERTEX_SHADER,VS);
  var fs=compile(gl.FRAGMENT_SHADER,FS);
  if(!vs||!fs){ cv.remove(); cv=null; gl=null; return false; }
  prog=gl.createProgram();
  gl.attachShader(prog,vs); gl.attachShader(prog,fs);
  gl.linkProgram(prog);
  if(!gl.getProgramParameter(prog,gl.LINK_STATUS)){
    cv.remove(); cv=null; gl=null; return false;
  }
  gl.useProgram(prog);
  var buf=gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER,buf);
  gl.bufferData(gl.ARRAY_BUFFER,new Float32Array([-1,-1, 1,-1, -1,1, -1,1, 1,-1, 1,1]),gl.STATIC_DRAW);
  var aPos=gl.getAttribLocation(prog,'aPos');
  gl.enableVertexAttribArray(aPos);
  gl.vertexAttribPointer(aPos,2,gl.FLOAT,false,0,0);

  loc={
    uTime:gl.getUniformLocation(prog,'uTime'),
    uAspect:gl.getUniformLocation(prog,'uAspect'),
    uNight:gl.getUniformLocation(prog,'uNight'),
    uDawn:gl.getUniformLocation(prog,'uDawn'),
    uDusk:gl.getUniformLocation(prog,'uDusk'),
    uWash:gl.getUniformLocation(prog,'uWash'),
    uCloud:gl.getUniformLocation(prog,'uCloud'),
    uRip:gl.getUniformLocation(prog,'uRip[0]'),
    uDapple:gl.getUniformLocation(prog,'uDapple'),
    uMoonTex:gl.getUniformLocation(prog,'uMoonTex'),
    uMoonRect:gl.getUniformLocation(prog,'uMoonRect'),
    uMoonA:gl.getUniformLocation(prog,'uMoonA'),
    uStars:gl.getUniformLocation(prog,'uStars[0]')
  };

  dappleTex=gl.createTexture();
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D,dappleTex);
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,gl.REPEAT);
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,gl.REPEAT);
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.LINEAR);
  gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,gl.RGBA,gl.UNSIGNED_BYTE,makeDappleCanvas());
  gl.uniform1i(loc.uDapple,0);

  moonTex=gl.createTexture();
  gl.activeTexture(gl.TEXTURE1);
  gl.bindTexture(gl.TEXTURE_2D,moonTex);
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.LINEAR);
  gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,1,1,0,gl.RGBA,gl.UNSIGNED_BYTE,new Uint8Array([0,0,0,0]));
  gl.uniform1i(loc.uMoonTex,1);

  glOk=true;
  resize();
  return true;
}

function resize(){
  if(!cv||!gl) return;
  W=D.clientWidth||window.innerWidth||390;
  H=D.clientHeight||window.innerHeight||844;
  var scale=softGL?0.65:Math.min(1.5,Math.max(1.0,(window.devicePixelRatio||1)*0.75));
  var rw=Math.max(1,Math.round(W*scale)), rh=Math.max(1,Math.round(H*scale));
  if(cv.width!==rw||cv.height!==rh){
    cv.width=rw; cv.height=rh;
  }
  gl.viewport(0,0,rw,rh);
}

/* [位置:phone-water.js·readMood] [读取当前壁纸日夜、晨昏与实时云量] [跟随主题页「外观（跟随时间/白天/夜晚）」及 phone-sky2.js 实时天色与 Open-Meteo 云量] [注释时间 2026-11-28] */
function readMood(){
  var apMode=P.appear&&P.appear.get?P.appear.get():'auto';
  var isDarkAttr=D.getAttribute('data-theme')==='dark'||D.getAttribute('data-night')==='1';
  var skySt=P.sky&&P.sky.state?P.sky.state():null;
  var cur=(skySt&&skySt.cur)||{night:isDarkAttr?1:0,rain:0,snow:0,cloud:0,fog:0};
  var night=apMode==='night'?1:(apMode==='day'?0:cur.night);
  var dawn=0, dusk=0;
  var skyEl=document.getElementById('sky');
  if(skyEl&&apMode==='auto'){
    var dw=skyEl.querySelector('.sk-dawn'), ds=skyEl.querySelector('.sk-dusk');
    if(dw) dawn=parseFloat(dw.style.opacity||'0')||0;
    if(ds) dusk=parseFloat(ds.style.opacity||'0')||0;
  }
  var wash=Math.min(1,(cur.rain||0)*.7+(cur.snow||0)*.35+(cur.cloud||0)*.28+(cur.fog||0)*.5);
  var cloud=Math.max(0,Math.min(1,cur.cloud||0));
  return {night:night,dawn:dawn,dusk:dusk,wash:wash,cloud:cloud,apMode:apMode};
}

/* [位置:phone-water.js·canRun] [严格可见性判定] [仅当开关开启且当前壁纸为海面水波时生效；锁屏态直接放行，解锁后仅小手机桌面无窗口遮挡时运行，极简解锁或开 App 立刻停帧] [注释时间 2026-11-28；2026-12-01 解绑布局与壁纸] */
function canRun(){
  if(!enabled||reduce||!isSeaWall()) return false;
  if(document.hidden) return false;
  if(D.querySelector('.tl-ov')) return false;
  if(isLocked()) return true;
  if(isMinLayout()) return false;
  if(D.classList.contains('app-open')) return false;
  if(D.querySelector('.win')) return false;
  return true;
}

function syncVisualClass(){
  var on=enabled&&glOk&&isSeaWall()&&(isLocked()||!isMinLayout());
  D.classList.toggle('water-on',on);
  if(cv) cv.style.display=on?'block':'none';
}

var ripBuf=new Float32Array(MAX_RIP*4);
var starBuf=new Float32Array(MAX_STARS*4);
function drawFrame(dt){
  if(!glOk||!gl) return;
  simTime+=dt;
  var md=readMood();
  if(smNight<0){ smNight=md.night; smDawn=md.dawn; smDusk=md.dusk; smWash=md.wash; smCloud=md.cloud; }
  else{
    var k=Math.min(1,dt*3.5);
    smNight+=(md.night-smNight)*k;
    smDawn+=(md.dawn-smDawn)*k;
    smDusk+=(md.dusk-smDusk)*k;
    smWash+=(md.wash-smWash)*k;
    smCloud+=(md.cloud-smCloud)*k;
  }
  for(var i=ripples.length-1;i>=0;i--){
    ripples[i].age+=dt;
    if(ripples[i].age>2.0) ripples.splice(i,1);
  }
  for(var j=0;j<MAX_RIP;j++){
    var base=j*4;
    if(j<ripples.length){
      ripBuf[base]=ripples[j].x;
      ripBuf[base+1]=ripples[j].y;
      ripBuf[base+2]=ripples[j].age;
      ripBuf[base+3]=ripples[j].amp;
    }else{
      ripBuf[base]=0; ripBuf[base+1]=0; ripBuf[base+2]=0; ripBuf[base+3]=0;
    }
  }

  /* 同步月亮画布纹理（仅在月相变化时上传一次）与星星倒影坐标 */
  var ref=P.sky&&P.sky.reflect?P.sky.reflect():null;
  var mA=0, mx=0.8, my=0.12, mhw=0.4, mhh=0.19;
  if(ref&&ref.moonCanvas&&W>0&&H>0){
    if(ref.moonPhase!==moonUploadedPhase){
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D,moonTex);
      gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,gl.RGBA,gl.UNSIGNED_BYTE,ref.moonCanvas);
      moonUploadedPhase=ref.moonPhase;
    }
    mx=ref.moonX/W; my=ref.moonY/H;
    mhw=134/W; mhh=134/H;
    mA=md.apMode==='day'?0:(md.apMode==='night'?Math.max(ref.moonA,0.85):ref.moonA);
  }
  var sCount=0;
  var starBaseA=ref?(md.apMode==='day'?ref.starA*0.45:(md.apMode==='night'?Math.max(ref.starA,0.86):ref.starA)):0;
  if(ref&&ref.stars&&ref.stars.length&&starBaseA>0.02&&H>0){
    var tt=(performance.now()-ref.t0)/1000;
    var sn=Math.min(MAX_STARS,md.apMode==='night'?ref.stars.length:(ref.starN||0));
    for(var si=0;si<sn&&si<ref.stars.length;si++){
      var s=ref.stars[si], tw=1-(s.twAmp||0.16)*(0.5-0.5*(0.65*Math.sin(s.ph+tt*s.sp)+0.35*Math.sin((s.ph2||0)+tt*(s.sp2||2.2))));
      var sa=starBaseA*(s.mag||0.5)*tw;
      var sb=sCount*4;
      starBuf[sb]=s.x;
      starBuf[sb+1]=s.y;
      starBuf[sb+2]=(s.r||0.9)/H;
      starBuf[sb+3]=sa;
      sCount++;
    }
  }
  for(var sk=sCount;sk<MAX_STARS;sk++){
    var kb=sk*4;
    starBuf[kb]=0; starBuf[kb+1]=0; starBuf[kb+2]=0; starBuf[kb+3]=0;
  }

  gl.useProgram(prog);
  gl.uniform1f(loc.uTime,simTime);
  gl.uniform1f(loc.uAspect,H>0?(W/H):0.46);
  gl.uniform1f(loc.uNight,smNight);
  gl.uniform1f(loc.uDawn,smDawn);
  gl.uniform1f(loc.uDusk,smDusk);
  gl.uniform1f(loc.uWash,smWash);
  gl.uniform1f(loc.uCloud,smCloud);
  gl.uniform4fv(loc.uRip,ripBuf);
  gl.uniform4f(loc.uMoonRect,mx,my,mhw,mhh);
  gl.uniform1f(loc.uMoonA,mA);
  gl.uniform4fv(loc.uStars,starBuf);
  gl.drawArrays(gl.TRIANGLES,0,6);
}

function tick(now){
  if(!canRun()){ stop(); return; }
  rafId=requestAnimationFrame(tick);
  var minGap=softGL?66:33;
  if(lastFrame&&now-lastFrame<minGap) return;
  var dt=lastNow?Math.min(0.08,(now-lastNow)/1000):0.016;
  lastFrame=now; lastNow=now;
  drawFrame(dt);
}

function start(){
  if(running||!canRun()) return;
  if(!initGL()){ syncVisualClass(); return; }
  syncVisualClass();
  resize();
  running=true;
  lastFrame=0; lastNow=0;
  drawFrame(0.016);
  rafId=requestAnimationFrame(tick);
}

function stop(){
  running=false;
  if(rafId){ cancelAnimationFrame(rafId); rafId=0; }
}

function syncRun(){
  if(canRun()){ start(); }
  else{ stop(); syncVisualClass(); }
}

/* [位置:phone-water.js·点击涟漪监听] [桌面/锁屏点击产生轻巧扩散水波] [仅在水波运行且无弹窗遮挡时记录落点，推入衰减队列] [注释时间 2026-11-28] */
D.addEventListener('pointerdown',function(e){
  if(!running||!canRun()) return;
  var r=D.getBoundingClientRect();
  if(!r.width||!r.height) return;
  var x=(e.clientX-r.left)/r.width;
  var y=(e.clientY-r.top)/r.height;
  ripples.push({x:x,y:y,age:0,amp:1.0});
  if(ripples.length>MAX_RIP) ripples.shift();
},{passive:true,capture:true});

window.addEventListener('resize',function(){ if(glOk){ resize(); if(running) drawFrame(0); } });
document.addEventListener('visibilitychange',syncRun);
window.addEventListener('pagehide',stop);
window.addEventListener('pageshow',syncRun);
document.addEventListener('ph:appopen',syncRun);
document.addEventListener('ph:appclose',syncRun);
document.addEventListener('ph:relock',syncRun);
document.addEventListener('ph:unlock',syncRun);

/* 监听主题日夜与 app-open 类变化（确保切换外观或弹层瞬间响应） */
try{
  new MutationObserver(function(){
    if(canRun()){
      if(!running) start();
      else drawFrame(0);
    }else if(running){
      stop();
    }
  }).observe(D,{attributes:true,attributeFilter:['class','data-theme','data-night'],childList:true});
}catch(e){}

P.water={
  get:function(){ return enabled; },
  active:function(){ return !!(enabled&&glOk&&isSeaWall()&&(isLocked()||!isMinLayout())); },
  running:function(){ return running; },
  sync:syncRun,
  set:function(on){
    enabled=!!on;
    try{ localStorage.setItem(KEY,enabled?'1':'0'); }catch(e){}
    if(!enabled){
      ripples.length=0;
      stop();
      syncVisualClass();
    }else{
      initGL();
      syncVisualClass();
      syncRun();
    }
  },
  ripple:function(nx,ny,amp){
    if(!glOk||!enabled) return;
    ripples.push({x:nx,y:ny,age:0,amp:amp||1});
    if(ripples.length>MAX_RIP) ripples.shift();
  }
};

/* 首次启动 */
if(enabled&&isSeaWall()&&(isLocked()||!isMinLayout())){
  if(initGL()){ syncVisualClass(); syncRun(); }
}else{
  syncVisualClass();
}
})();
