// Public landing page for the lightweight panel host: a small multilingual
// water-conservation site. The panel itself lives on the second page (/panel);
// the only way in from here is a discreet footer link.
const disguisePage = () => `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>Aqua Verde — Protect Our Water</title>
<meta name="description" content="Aqua Verde: a small initiative for clean water, living rivers and a greener planet.">
<style>
*{box-sizing:border-box}html{scroll-behavior:smooth}
body{margin:0;font-family:Georgia,'Times New Roman',serif;color:#12352b;background:#f4f8f2;line-height:1.65}
.hero{position:relative;overflow:hidden;min-height:88vh;display:flex;flex-direction:column;justify-content:center;padding:64px 8vw;color:#eef7ee;
background:radial-gradient(900px 500px at 85% -10%,rgba(94,234,212,.35),transparent 60%),
radial-gradient(700px 480px at -10% 110%,rgba(74,222,128,.28),transparent 55%),
linear-gradient(160deg,#06231c,#0b3d2e 55%,#0e5941)}
.hero video{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;opacity:.55}.hero::after{content:'';position:absolute;inset:0;background:linear-gradient(160deg,rgba(6,35,28,.72),rgba(11,61,46,.45))}.hero>*{position:relative;z-index:1}
.kicker{letter-spacing:.34em;text-transform:uppercase;font-size:12px;color:#9fd8b4;font-family:system-ui,sans-serif}
h1{font-size:clamp(42px,7vw,84px);line-height:1.05;margin:18px 0 10px;font-weight:500}
h1 em{color:#7ee2a8}
.lede{max-width:640px;font-size:clamp(17px,2.4vw,21px);color:#d7ecdc}
.langs{display:flex;gap:10px;flex-wrap:wrap;margin-top:34px;font-family:system-ui,sans-serif}
.langs a{color:#eafff1;text-decoration:none;border:1px solid rgba(190,242,208,.45);border-radius:999px;padding:8px 18px;font-size:14px;background:rgba(255,255,255,.06)}
.langs a:hover{background:rgba(126,226,168,.22)}
main{max-width:980px;margin:0 auto;padding:56px 22px 30px}
section{margin:0 0 54px}
h2{font-size:30px;font-weight:500;margin:0 0 6px}
h2 small{display:block;font-size:13px;letter-spacing:.28em;text-transform:uppercase;color:#4d7a63;font-family:system-ui,sans-serif;margin-bottom:8px}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:16px;margin-top:22px}
.card{background:#fff;border:1px solid #dcead9;border-radius:18px;padding:22px;box-shadow:0 10px 30px rgba(11,61,46,.07)}
.card h3{margin:0 0 8px;font-size:19px;font-weight:600}
.card p{margin:0;color:#3d5c4f;font-size:15.5px}
.drop{font-size:30px;line-height:1}
.quote{font-size:clamp(20px,3vw,27px);font-style:italic;text-align:center;color:#17573f;padding:34px 18px;border-top:1px solid #dcead9;border-bottom:1px solid #dcead9}
footer{padding:30px 8vw 42px;display:flex;justify-content:space-between;gap:14px;flex-wrap:wrap;color:#6b8a79;font-size:13.5px;font-family:system-ui,sans-serif}
footer a{color:#8aa695;text-decoration:none}
footer a:hover{color:#17573f}
</style></head><body>
<header class="hero"><video autoplay muted loop playsinline preload="metadata" onerror="this.remove()" src="https://videos.pexels.com/video-files/17039761/17039761-hd_1280_720_24fps.mp4"></video>
<div class="kicker">Aqua Verde · Est. for tomorrow</div>
<h1>Every drop<br>is a <em>promise</em>.</h1>
<p class="lede">Clean water is the quiet foundation of every forest, every field and every future. We protect springs, restore riverbanks and teach the next generation to cherish what flows.</p>
<nav class="langs"><a href="#en">English</a><a href="#de">Deutsch</a><a href="#fr">Français</a></nav>
</header>
<main>
<section id="en"><h2><small>English</small>Protect the source</h2>
<p>Rivers begin long before they are seen — in shaded springs, wet meadows and patient forests. Guarding those beginnings is the simplest, wisest work there is.</p>
<div class="cards">
<div class="card"><div class="drop">💧</div><h3>Save water daily</h3><p>Shorter showers, full loads, a repaired tap: small habits, multiplied by millions, keep reservoirs alive through dry summers.</p></div>
<div class="card"><div class="drop">🌱</div><h3>Plant the banks</h3><p>Native trees and grasses hold the soil, shade the water and give fish, frogs and dragonflies a home again.</p></div>
<div class="card"><div class="drop">♻️</div><h3>Keep it clean</h3><p>Never pour oils, paints or medicines down the drain. What enters the water returns to us — in the glass, on the table.</p></div>
</div></section>
<section id="de"><h2><small>Deutsch</small>Schützen wir unsere Quellen</h2>
<p>Wasser ist Leben. Jede Quelle, die wir bewahren, ist ein Geschenk an unsere Kinder. Sparsam im Alltag, achtsam in der Natur — so bleiben Flüsse klar und Wälder grün.</p>
<div class="cards">
<div class="card"><div class="drop">💧</div><h3>Wasser sparen</h3><p>Regenwasser für den Garten, sparsame Geräte, kein Tropfen verschwendet: So einfach beginnt Verantwortung.</p></div>
<div class="card"><div class="drop">🌳</div><h3>Ufer begrünen</h3><p>Bäume am Ufer kühlen das Wasser, filtern Schadstoffe und schenken unzähligen Arten einen Lebensraum.</p></div>
<div class="card"><div class="drop">🐟</div><h3>Lebendige Flüsse</h3><p>Ein sauberer Fluss trägt Leben in jede Richtung. Halten wir ihn frei von Plastik und Chemie.</p></div>
</div></section>
<section id="fr"><h2><small>Français</small>Protégeons nos rivières</h2>
<p>L'eau pure est un trésor fragile. Des sources de montagne aux estuaires, chaque geste compte : économiser, planter, ne jamais polluer.</p>
<div class="cards">
<div class="card"><div class="drop">💧</div><h3>Chaque goutte compte</h3><p>Fermer le robinet, récupérer l'eau de pluie, réparer les fuites — la sobriété commence à la maison.</p></div>
<div class="card"><div class="drop">🌿</div><h3>Des berges vivantes</h3><p>Les arbres et les roseaux protègent les berges, purifient l'eau et abritent oiseaux et poissons.</p></div>
<div class="card"><div class="drop">🌍</div><h3>Un avenir vert</h3><p>Protéger l'eau aujourd'hui, c'est offrir demain des forêts, des récoltes et un ciel plus pur.</p></div>
</div></section>
<p class="quote">“We do not inherit the earth from our ancestors;<br>we borrow it from our children.”</p>
</main>
<footer><span>© Aqua Verde — for clean water and living landscapes.</span><span>EN · DE · FR</span><a href="/panel" rel="nofollow">Members</a></footer>
</body></html>`;

module.exports = { disguisePage };
