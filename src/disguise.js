// Public landing page: Aqua Verde water-conservation site, panel on /panel.
const disguisePage = () => `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#04231d">
<title>Aqua Verde — Protect Our Water</title>
<meta name="description" content="Aqua Verde: clean water, living rivers, a greener planet.">
<style>
*{box-sizing:border-box}html{background:#04231d;scroll-behavior:smooth}
body{margin:0;font-family:Georgia,'Times New Roman',serif;color:#eaf6ec;background:#04231d;line-height:1.65;overflow-x:clip}
.hero{position:relative;overflow:hidden;min-height:100svh;display:flex;flex-direction:column;justify-content:center;align-items:center;text-align:center;padding:72px 7vw 110px}
.hero video{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;z-index:0}
.hero::after{content:'';position:absolute;inset:0;z-index:1;background:linear-gradient(180deg,rgba(4,35,29,.62),rgba(4,35,29,.28) 45%,rgba(4,35,29,.88))}
.hero>*{position:relative;z-index:3}
.birds{position:absolute!important;inset:0;z-index:6!important;overflow:hidden;pointer-events:none}
.birds i{position:absolute;left:0;display:block;animation:fly 9s linear infinite!important;filter:drop-shadow(0 3px 8px rgba(0,0,0,.55))}
.birds i:nth-child(1){top:7%;animation-delay:-1s!important}.birds i:nth-child(2){top:16%;animation-delay:-4s!important}.birds i:nth-child(3){top:3%;animation-delay:-7s!important}
.birds svg{display:block;width:88px;height:55px;animation:bob .9s ease-in-out infinite alternate!important}
.birds i:nth-child(2) svg{width:64px;height:40px}.birds i:nth-child(3) svg{width:50px;height:31px}
.birds .wing{transform-origin:32px 21px;animation:flap .45s ease-in-out infinite alternate!important}
@keyframes fly{0%{transform:translateX(-110px)}100%{transform:translateX(calc(100vw + 40px))}}
@keyframes bob{from{transform:translateY(-4px)}to{transform:translateY(5px)}}
@keyframes flap{from{transform:rotate(0deg)}to{transform:rotate(-24deg)}}
.splash{position:absolute!important;left:0;right:0;bottom:0;height:180px;z-index:2!important;pointer-events:none;overflow:hidden}
.splash i{position:absolute;bottom:-10px;width:7px;height:12px;border-radius:50% 50% 60% 60%;background:radial-gradient(circle at 35% 30%,#fff,#7ee2d8 55%,rgba(94,234,212,.15));opacity:0;animation:rise 3.6s ease-in infinite}
.splash i:nth-child(1){left:12%}.splash i:nth-child(2){left:28%;animation-delay:.7s}.splash i:nth-child(3){left:47%;animation-delay:1.3s}.splash i:nth-child(4){left:63%;animation-delay:.4s}.splash i:nth-child(5){left:78%;animation-delay:1.8s}.splash i:nth-child(6){left:90%;animation-delay:2.4s}
@keyframes rise{0%{transform:translateY(0) scale(.6);opacity:0}25%{opacity:.95}100%{transform:translateY(-165px) scale(1.15);opacity:0}}
.kicker{letter-spacing:.34em;text-transform:uppercase;font-size:12px;color:#f0d48a;font-family:system-ui,sans-serif;text-shadow:0 2px 10px rgba(0,0,0,.7)}
h1{font-size:clamp(44px,8vw,92px);line-height:1.04;margin:18px 0 12px;font-weight:500;color:#fff8e6;text-shadow:0 4px 28px rgba(0,0,0,.65)}
h1 em{color:#7ee2a8;font-style:normal}
.lede{max-width:680px;font-size:clamp(17px,2.4vw,21px);color:#e6f5e9;text-shadow:0 2px 14px rgba(0,0,0,.8);margin:0}
.dots{display:flex;gap:14px;margin:30px 0 6px}.dots i{width:11px;height:11px;border-radius:50%;animation:pulse 1.1s ease-in-out infinite alternate}
.dots i:nth-child(1){background:#ff4d4d;box-shadow:0 0 14px #ff4d4d}.dots i:nth-child(2){background:#ff9f2e;box-shadow:0 0 14px #ff9f2e;animation-delay:.15s}.dots i:nth-child(3){background:#35d96b;box-shadow:0 0 14px #35d96b;animation-delay:.3s}.dots i:nth-child(4){background:#a855f7;box-shadow:0 0 14px #a855f7;animation-delay:.45s}
@keyframes pulse{from{transform:translateY(0) scale(1)}to{transform:translateY(-6px) scale(1.18)}}
.langs{display:flex;gap:9px;flex-wrap:wrap;justify-content:center;margin-top:26px;font-family:system-ui,sans-serif;max-width:760px}
.langs button{cursor:pointer;color:#eafff1;border:1px solid rgba(240,212,138,.55);border-radius:999px;padding:8px 16px;font-size:14px;background:rgba(4,35,29,.55)}
.langs button.on{background:#d9b45b;color:#17352b;font-weight:700}
.wave{position:absolute!important;left:0;right:0;bottom:-2px;z-index:4!important;width:100%;height:74px;pointer-events:none}
main{max-width:1020px;margin:0 auto;padding:54px 20px 30px;background:linear-gradient(180deg,#04231d,#07332a)}
h2{font-size:32px;font-weight:500;margin:0 0 8px;color:#f0d48a;text-align:center}
.sub{text-align:center;color:#cfe8d4;max-width:720px;margin:0 auto}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(250px,1fr));gap:18px;margin-top:30px}
.card{background:#0a3d31;border:1px solid rgba(240,212,138,.35);border-radius:20px;overflow:hidden;box-shadow:0 14px 34px rgba(0,0,0,.35)}
.card img{width:100%;height:170px;object-fit:cover;display:block;background:#0e5941}
.card div{padding:20px}.card h3{margin:0 0 8px;font-size:20px;color:#fff8e6}.card p{margin:0;color:#cfe8d4;font-size:15.5px}
.orgs{margin-top:44px;text-align:center}.orgs h3{color:#f0d48a;font-weight:500;letter-spacing:.18em;text-transform:uppercase;font-size:14px;font-family:system-ui,sans-serif}.badges{display:flex;gap:16px;flex-wrap:wrap;justify-content:center;margin-top:20px}.badge{width:150px;padding:20px 12px;border:1px solid rgba(240,212,138,.4);border-radius:18px;background:rgba(255,248,230,.05);color:#eaf6ec;font-family:system-ui,sans-serif;font-size:13px}.badge svg{width:72px;height:72px}.badge b{display:block;color:#fff8e6;margin-top:10px;font-size:14px}.orgnote{color:#8fb8a2;font-size:12px;font-family:system-ui,sans-serif;margin-top:14px}.quote{font-size:clamp(20px,3vw,27px);font-style:italic;text-align:center;color:#f0d48a;padding:38px 16px}
footer{padding:26px 8vw 90px;text-align:center;color:#8fb8a2;font-size:13.5px;font-family:system-ui,sans-serif}
.soundbtn{position:fixed;left:18px;bottom:18px;z-index:20;background:rgba(4,35,29,.72);color:#eafff1;border:1px solid rgba(240,212,138,.6);font-family:system-ui,sans-serif;font-weight:700;padding:11px 18px;border-radius:999px;cursor:pointer;box-shadow:0 8px 24px rgba(0,0,0,.45)}
.members{position:fixed;right:18px;bottom:18px;z-index:20;background:#d9b45b;color:#17352b;text-decoration:none;font-family:system-ui,sans-serif;font-weight:700;padding:11px 20px;border-radius:999px;box-shadow:0 8px 24px rgba(0,0,0,.45)}
/* Portrait phones: widescreen stage — 16:9 video frame centred at top,
   blurred deep-green extension below, copy gathered under the frame
   instead of stretched over a full-height vertical hero. */
@media (max-aspect-ratio:1/1){
.hero{min-height:0;justify-content:flex-start;padding:0 0 38px;background:linear-gradient(180deg,#06362b,#04231d 72%)}
.hero::before{content:'';position:absolute;inset:0;z-index:0;background:url("https://images.unsplash.com/photo-1432405972618-c60b0225b8f9?w=1080&q=70&auto=format&fit=crop") center/cover;filter:blur(30px) brightness(.5) saturate(1.1);transform:scale(1.25)}
.hero video{position:relative;inset:auto;width:100%;height:auto;aspect-ratio:16/9;object-fit:cover;z-index:1;box-shadow:0 18px 44px rgba(0,0,0,.5);border-bottom:1px solid rgba(240,212,138,.45)}
.hero::after{inset:0 0 auto 0;height:56.25vw;background:linear-gradient(180deg,rgba(4,35,29,.32),rgba(4,35,29,0) 42%,rgba(4,35,29,.5))}
.birds{height:56.25vw;bottom:auto}
.birds svg{width:64px;height:40px}.birds i:nth-child(2) svg{width:48px;height:30px}.birds i:nth-child(3) svg{width:38px;height:24px}
.splash{top:calc(56.25vw - 180px);bottom:auto}
.wave{top:calc(56.25vw - 73px);bottom:auto}
.kicker{margin-top:30px}
h1{font-size:clamp(36px,10.5vw,54px);margin:14px 0 10px;padding:0 18px}
.lede{padding:0 26px;font-size:16.5px}
.dots{margin:22px 0 2px}
.langs{margin-top:20px;padding:0 14px;gap:8px}
.langs button{padding:7px 13px;font-size:13.5px}
}
</style></head><body>
<header class="hero">
<video autoplay muted loop playsinline preload="metadata" poster="https://images.unsplash.com/photo-1432405972618-c60b0225b8f9?w=1920&q=80&auto=format&fit=crop" onerror="this.remove()" src="https://videos.pexels.com/video-files/5025941/5025941-hd_1920_1080_25fps.mp4"></video>
<div class="birds" aria-hidden="true"><i><svg viewBox="0 0 64 40"><path d="M3 25 L17 20 L15 29 Z" fill="#f7f3e8"/><ellipse cx="34" cy="23" rx="16" ry="7" transform="rotate(-8 34 23)" fill="#fff"/><circle cx="49" cy="17" r="5" fill="#fff"/><path d="M53 16 L61 18 L53 20 Z" fill="#d9a441"/><path class="wing" d="M31 21 Q23 3 7 1 Q17 13 24 23 Q28 25 31 21Z" fill="#fff" opacity=".95"/><circle cx="50.5" cy="16" r="1" fill="#123"/></svg></i><i><svg viewBox="0 0 64 40"><path d="M3 25 L17 20 L15 29 Z" fill="#f7f3e8"/><ellipse cx="34" cy="23" rx="16" ry="7" transform="rotate(-8 34 23)" fill="#fff"/><circle cx="49" cy="17" r="5" fill="#fff"/><path d="M53 16 L61 18 L53 20 Z" fill="#d9a441"/><path class="wing" d="M31 21 Q23 3 7 1 Q17 13 24 23 Q28 25 31 21Z" fill="#fff" opacity=".95"/><circle cx="50.5" cy="16" r="1" fill="#123"/></svg></i><i><svg viewBox="0 0 64 40"><path d="M3 25 L17 20 L15 29 Z" fill="#f7f3e8"/><ellipse cx="34" cy="23" rx="16" ry="7" transform="rotate(-8 34 23)" fill="#fff"/><circle cx="49" cy="17" r="5" fill="#fff"/><path d="M53 16 L61 18 L53 20 Z" fill="#d9a441"/><path class="wing" d="M31 21 Q23 3 7 1 Q17 13 24 23 Q28 25 31 21Z" fill="#fff" opacity=".95"/><circle cx="50.5" cy="16" r="1" fill="#123"/></svg></i></div>
<div class="splash" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i><i></i></div>
<div class="kicker" data-i="kicker"></div>
<h1 data-i="title"></h1>
<p class="lede" data-i="lede"></p>
<div class="dots" aria-hidden="true"><i></i><i></i><i></i><i></i></div>
<nav class="langs"><button data-l="en">English</button><button data-l="de">Deutsch</button><button data-l="fr">Français</button><button data-l="es">Español</button><button data-l="pt">Português</button><button data-l="it">Italiano</button><button data-l="ru">Русский</button><button data-l="tr">Türkçe</button><button data-l="ar">العربية</button><button data-l="ja">日本語</button><button data-l="ko">한국어</button><button data-l="zh">中文</button></nav>
<svg class="wave" viewBox="0 0 1440 90" preserveAspectRatio="none"><path d="M0 55 Q240 15 480 50 T960 50 T1440 45 V90 H0Z" fill="#04231d" opacity=".92"/></svg>
</header>
<main>
<h2 data-i="h2"></h2><p class="sub" data-i="sub"></p>
<div class="cards">
<div class="card"><img src="https://images.unsplash.com/photo-1432405972618-c60b0225b8f9?w=800&q=70&auto=format&fit=crop" alt="" loading="lazy"><div><h3 data-i="c1t"></h3><p data-i="c1"></p></div></div>
<div class="card"><img src="https://images.unsplash.com/photo-1441974231531-c6227db76b6e?w=800&q=70&auto=format&fit=crop" alt="" loading="lazy"><div><h3 data-i="c2t"></h3><p data-i="c2"></p></div></div>
<div class="card"><img src="https://images.unsplash.com/photo-1439066615861-d1af74d74000?w=800&q=70&auto=format&fit=crop" alt="" loading="lazy"><div><h3 data-i="c3t"></h3><p data-i="c3"></p></div></div>
</div>
<section class="orgs"><h3 data-i="orgt"></h3><div class="badges"><div class="badge"><svg viewBox="0 0 100 100" fill="none" stroke="#d9b45b" stroke-width="2"><circle cx="50" cy="50" r="26"/><ellipse cx="50" cy="50" rx="12" ry="26"/><path d="M24 50h52M30 34h40M30 66h40"/><path d="M18 78Q8 50 20 24M82 78Q92 50 80 24" stroke="#7ee2a8"/><path d="M20 30l-7-2 4 7M16 48l-8 0 6 5M20 66l-7 3 8 3M80 30l7-2-4 7M84 48l8 0-6 5M80 66l7 3-8 3" stroke="#7ee2a8"/></svg><b>Global Water Charter</b>Clean Water · SDG 6</div><div class="badge"><svg viewBox="0 0 100 100" fill="none" stroke="#5eead4" stroke-width="2.5"><path d="M50 12Q78 46 78 64a28 28 0 1 1-56 0Q22 46 50 12Z"/><path d="M36 66a14 14 0 0 0 12 14" stroke="#fff"/></svg><b>River Guardians</b>Source Protection</div><div class="badge"><svg viewBox="0 0 100 100" fill="none" stroke="#7ee2a8" stroke-width="2.5"><path d="M82 18Q34 22 24 66Q20 82 34 80Q76 74 82 18Z"/><path d="M28 78Q48 48 76 26"/></svg><b>Green Banks Alliance</b>Reforestation</div><div class="badge"><svg viewBox="0 0 100 100" fill="none" stroke="#7dd3fc" stroke-width="3"><path d="M8 38q14-14 28 0t28 0 28 0M8 58q14-14 28 0t28 0 28 0M8 78q14-14 28 0t28 0 28 0"/></svg><b>Living Rivers Network</b>Community Action</div></div><p class="orgnote" data-i="orgn"></p></section>
<p class="quote" data-i="quote"></p>
</main>
<footer>© Aqua Verde — for clean water and living landscapes.</footer>
<button class="soundbtn" id="soundBtn" type="button">🔇 Sound</button>
<a class="members" href="/panel" rel="nofollow">Members →</a>
<script>
var T={
en:{orgt:"In the spirit of global goals",orgn:"Independent community initiative — emblems are original artwork, not official UN insignia.",kicker:"Aqua Verde · Protect Our Water",title:"Every drop is a <em>promise</em>.",lede:"Clean water is the quiet foundation of every forest, every field and every future.",h2:"Protect the source",sub:"Rivers begin in shaded springs and patient forests. Guarding those beginnings is the wisest work there is.",c1t:"Save water daily",c1:"Small habits, multiplied by millions, keep reservoirs alive through dry summers.",c2t:"Plant the banks",c2:"Native trees hold the soil, shade the water and give wildlife a home again.",c3t:"Keep it clean",c3:"What enters the water returns to us — in the glass, on the table.",quote:"We borrow the earth from our children."},
de:{orgt:"Im Geist globaler Ziele",orgn:"Unabhängige Initiative — Embleme sind eigene Kunst, keine offiziellen UN-Zeichen.",kicker:"Aqua Verde · Wasser schützen",title:"Jeder Tropfen ist ein <em>Versprechen</em>.",lede:"Sauberes Wasser ist die stille Grundlage jedes Waldes und jeder Zukunft.",h2:"Schützen wir unsere Quellen",sub:"Flüsse beginnen in schattigen Quellen und geduldigen Wäldern.",c1t:"Wasser sparen",c1:"Kleine Gewohnheiten halten Stauseen durch trockene Sommer lebendig.",c2t:"Ufer begrünen",c2:"Bäume kühlen das Wasser und schenken Arten einen Lebensraum.",c3t:"Sauber halten",c3:"Was ins Wasser gelangt, kehrt zu uns zurück.",quote:"Wir leihen die Erde von unseren Kindern."},
fr:{orgt:"Dans l'esprit des objectifs mondiaux",orgn:"Initiative indépendante — emblèmes originaux, non officiels.",kicker:"Aqua Verde · Protéger l'eau",title:"Chaque goutte est une <em>promesse</em>.",lede:"L'eau pure est le fondement silencieux de chaque forêt et de chaque avenir.",h2:"Protégeons nos rivières",sub:"Les rivières naissent dans les sources ombragées et les forêts patientes.",c1t:"Économiser l'eau",c1:"Les petits gestes, multipliés par des millions, sauvent les réservoirs.",c2t:"Planter les berges",c2:"Les arbres protègent les berges et abritent oiseaux et poissons.",c3t:"Garder l'eau pure",c3:"Ce qui entre dans l'eau nous revient toujours.",quote:"Nous empruntons la terre à nos enfants."},
es:{orgt:"In the spirit of global goals",orgn:"Independent community initiative — original emblems, not official insignia.",kicker:"Aqua Verde · Protege el agua",title:"Cada gota es una <em>promesa</em>.",lede:"El agua limpia es la base silenciosa de cada bosque y cada futuro.",h2:"Protege la fuente",sub:"Los ríos nacen en manantiales sombreados y bosques pacientes.",c1t:"Ahorra agua",c1:"Pequeños hábitos mantienen vivos los embalses en verano.",c2t:"Planta las orillas",c2:"Los árboles dan sombra al agua y hogar a la vida silvestre.",c3t:"Mantenla limpia",c3:"Lo que entra en el agua vuelve a nosotros.",quote:"Tomamos prestada la tierra de nuestros hijos."},
pt:{orgt:"In the spirit of global goals",orgn:"Independent community initiative — original emblems, not official insignia.",kicker:"Aqua Verde · Proteja a água",title:"Cada gota é uma <em>promessa</em>.",lede:"A água limpa é a base silenciosa de cada floresta e de cada futuro.",h2:"Proteja a nascente",sub:"Os rios nascem em fontes sombreadas e florestas pacientes.",c1t:"Economize água",c1:"Pequenos hábitos mantêm os reservatórios vivos no verão.",c2t:"Plante as margens",c2:"As árvores protegem as margens e abrigam a vida selvagem.",c3t:"Mantenha limpa",c3:"O que entra na água volta para nós.",quote:"Pegamos a terra emprestada dos nossos filhos."},
it:{orgt:"In the spirit of global goals",orgn:"Independent community initiative — original emblems, not official insignia.",kicker:"Aqua Verde · Proteggi l'acqua",title:"Ogni goccia è una <em>promessa</em>.",lede:"L'acqua pulita è la base silenziosa di ogni foresta e di ogni futuro.",h2:"Proteggi la sorgente",sub:"I fiumi nascono in sorgenti ombrose e foreste pazienti.",c1t:"Risparmia acqua",c1:"Piccole abitudini mantengono vivi i bacini in estate.",c2t:"Pianta le rive",c2:"Gli alberi ombreggiano l'acqua e danno casa alla fauna.",c3t:"Tienila pulita",c3:"Ciò che entra nell'acqua ritorna a noi.",quote:"Prendiamo in prestito la terra dai nostri figli."},
ru:{orgt:"In the spirit of global goals",orgn:"Independent community initiative — original emblems, not official insignia.",kicker:"Aqua Verde · Берегите воду",title:"Каждая капля — <em>обещание</em>.",lede:"Чистая вода — тихая основа каждого леса и каждого будущего.",h2:"Берегите истоки",sub:"Реки начинаются в тенистых родниках и терпеливых лесах.",c1t:"Экономьте воду",c1:"Маленькие привычки спасают водохранилища летом.",c2t:"Сажайте берега",c2:"Деревья затеняют воду и дают дом дикой природе.",c3t:"Держите чистой",c3:"Что попадает в воду, возвращается к нам.",quote:"Мы берём землю взаймы у наших детей."},
tr:{orgt:"In the spirit of global goals",orgn:"Independent community initiative — original emblems, not official insignia.",kicker:"Aqua Verde · Suyu Koru",title:"Her damla bir <em>sözdür</em>.",lede:"Temiz su, her ormanın ve her geleceğin sessiz temelidir.",h2:"Kaynağı koru",sub:"Nehirler gölgeli pınarlarda ve sabırlı ormanlarda doğar.",c1t:"Su tasarrufu",c1:"Küçük alışkanlıklar barajları yazın canlı tutar.",c2t:"Kıyıları yeşillendir",c2:"Ağaçlar suyu gölgeler, yaban hayatına yuva olur.",c3t:"Temiz tut",c3:"Suya giren bize geri döner.",quote:"Dünyayı çocuklarımızdan ödünç alıyoruz."},
ar:{orgt:"In the spirit of global goals",orgn:"Independent community initiative — original emblems, not official insignia.",kicker:"Aqua Verde · احمِ الماء",title:"كل قطرة <em>وعد</em>.",lede:"الماء النظيف هو الأساس الصامت لكل غابة وكل مستقبل.",h2:"احمِ المصدر",sub:"تبدأ الأنهار في الينابيع المظللة والغابات الصبورة.",c1t:"وفّر الماء",c1:"العادات الصغيرة تبقي الخزانات حية في الصيف.",c2t:"ازرع الضفاف",c2:"الأشجار تظلل الماء وتمنح الحياة البرية بيتًا.",c3t:"حافظ على نقائه",c3:"ما يدخل الماء يعود إلينا.",quote:"نستعير الأرض من أطفالنا."},
ja:{orgt:"In the spirit of global goals",orgn:"Independent community initiative — original emblems, not official insignia.",kicker:"Aqua Verde · 水を守ろう",title:"一滴一滴が<em>約束</em>です。",lede:"きれいな水は、すべての森と未来の静かな土台です。",h2:"源を守ろう",sub:"川は木陰の泉と忍耐強い森から始まります。",c1t:"節水しよう",c1:"小さな習慣が夏の貯水池を守ります。",c2t:"岸辺に植えよう",c2:"木々は水を冷やし、生き物の家になります。",c3t:"きれいに保とう",c3:"水に入ったものは私たちに戻ってきます。",quote:"地球は子どもたちから借りています。"},
ko:{orgt:"In the spirit of global goals",orgn:"Independent community initiative — original emblems, not official insignia.",kicker:"Aqua Verde · 물을 지키자",title:"한 방울 한 방울이 <em>약속</em>입니다.",lede:"깨끗한 물은 모든 숲과 모든 미래의 조용한 기초입니다.",h2:"수원지를 지키자",sub:"강은 그늘진 샘과 인내하는 숲에서 시작됩니다.",c1t:"물을 아끼자",c1:"작은 습관이 여름 저수지를 살립니다.",c2t:"둑에 나무를 심자",c2:"나무는 물을 시원하게 하고 야생의 집이 됩니다.",c3t:"깨끗하게 지키자",c3:"물에 들어간 것은 우리에게 돌아옵니다.",quote:"지구는 아이들에게서 빌린 것입니다."},
zh:{orgt:"秉承全球目标精神",orgn:"独立社区倡议——图标为原创设计，非联合国官方徽章。",kicker:"Aqua Verde · 爱护水源",title:"每一滴水，都是<em>承诺</em>。",lede:"干净的水，是每一片森林、每一个未来安静的根基。",h2:"守护源头",sub:"河流始于林荫下的清泉与耐心的森林，守护源头是最明智的事。",c1t:"日常节水",c1:"小习惯乘以千万人，能让水库熬过干旱的夏天。",c2t:"绿化河岸",c2:"本土树木固土遮阴，让鱼鸟重新有家。",c3t:"保持洁净",c3:"进入水里的东西，最终会回到我们杯中。",quote:"地球是我们向孩子借来的。"}
};
function setL(l){var d=T[l]||T.en;document.querySelectorAll('[data-i]').forEach(function(e){e.innerHTML=d[e.getAttribute('data-i')]||''});document.querySelectorAll('.langs button').forEach(function(b){b.className=b.getAttribute('data-l')==l?'on':''});try{localStorage.setItem('av-lang',l)}catch(e){}document.documentElement.lang=l;document.documentElement.dir=(l=='ar'?'rtl':'ltr')}
document.querySelectorAll('.langs button').forEach(function(b){b.onclick=function(){setL(b.getAttribute('data-l'))}});

// Ambient sound: synthesized in-browser (soft water pad + gentle chimes), no audio file, no copyright.
// Autoplay policy: video stays muted-autoplay; sound starts only on user tap.
(function(){var ctx=null,on=false,nodes=[];
function start(){ctx=new (window.AudioContext||window.webkitAudioContext)();
var master=ctx.createGain();master.gain.value=0.0;master.connect(ctx.destination);
master.gain.linearRampToValueAtTime(0.35,ctx.currentTime+1.2);
// soft pad chord (C major add9) very low
[130.81,196.0,261.63,329.63,493.88].forEach(function(f,i){var o=ctx.createOscillator(),g=ctx.createGain();o.type='sine';o.frequency.value=f;g.gain.value=0.028/(i+1);var lfo=ctx.createOscillator(),lg=ctx.createGain();lfo.frequency.value=0.07+i*0.03;lg.gain.value=0.012;lfo.connect(lg);lg.connect(g.gain);o.connect(g);g.connect(master);o.start();lfo.start();nodes.push(o,lfo)});
// filtered noise = flowing water
var len=ctx.sampleRate*2,buf=ctx.createBuffer(1,len,ctx.sampleRate),d=buf.getChannelData(0),last=0;
for(var i=0;i<len;i++){var w=Math.random()*2-1;last=(last+0.02*w)/1.02;d[i]=last*3.2}
var src=ctx.createBufferSource();src.buffer=buf;src.loop=true;
var filt=ctx.createBiquadFilter();filt.type='lowpass';filt.frequency.value=520;
var ng=ctx.createGain();ng.gain.value=0.16;
var nlfo=ctx.createOscillator(),nlg=ctx.createGain();nlfo.frequency.value=0.13;nlg.gain.value=0.05;nlfo.connect(nlg);nlg.connect(ng.gain);
src.connect(filt);filt.connect(ng);ng.connect(master);src.start();nlfo.start();nodes.push(src,nlfo);
nodes.push(master);on=true}
function stop(){if(ctx){ctx.close();ctx=null}nodes=[];on=false}
var btn=document.getElementById('soundBtn');
btn.onclick=function(){if(on){stop();btn.textContent='🔇 Sound'}else{start();btn.textContent='🔊 Sound on'}};
})();
setL((function(){try{return localStorage.getItem('av-lang')||'en'}catch(e){return 'en'}})());
</script>
</body></html>`;
module.exports = { disguisePage };
