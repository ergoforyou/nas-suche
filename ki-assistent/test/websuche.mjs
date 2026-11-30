// Internetsuche (websuche.js): DuckDuckGo-Ergebnisse lesen, Ersatz Wikipedia, Seite lesen, Rechercheauftrag erkennen.
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { searchWeb, readPage, parseDdg, wantsSearch } = require('../websuche.js');

let failed = 0;
const check = (ok, name, info = '') => {
  console.log(`${ok ? '✔' : '✘'} ${name}${ok ? '' : ` ${info}`}`);
  if (!ok) failed++;
};
const ddg = `<div class="result results_links result--ad"><a class="result__a" href="https://ad.example">Werbung</a></div>
<div class="result results_links"><h2><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fwww.hannover.de%2Fzoo&amp;rut=x">Zoo <b>Hannover</b> – Öffnungszeiten</a></h2>
<a class="result__snippet" href="#">Täglich 9 &ndash; 18 Uhr, im Winter bis 16 Uhr.</a></div>
<div class="result results_links"><a class="result__a" href="https://de.wikipedia.org/wiki/Erlebnis-Zoo_Hannover">Erlebnis-Zoo Hannover</a><div class="result__snippet">Zoologischer Garten in Hannover.</div></div>`;
const hits = parseDdg(ddg);
check(hits.length === 2 && hits[0].url === 'https://www.hannover.de/zoo' && /Zoo Hannover/.test(hits[0].titel) && /9/.test(hits[0].text), 'DuckDuckGo-Treffer gelesen (ohne Werbung, echte Adresse)', JSON.stringify(hits));
const res = (body, ok = true) => ({ ok, status: ok ? 200 : 500, text: async () => body });
const s1 = await searchWeb('Zoo Hannover Öffnungszeiten', { fetchFn: async (u) => (u.includes('duckduckgo') ? res(ddg) : res('{}')) });
check(s1.quelle === 'DuckDuckGo' && s1.treffer.length === 2, 'Suche über DuckDuckGo');
const s2 = await searchWeb('Hannover', { fetchFn: async (u) => (u.includes('duckduckgo') ? res('<html>nichts</html>') : res(JSON.stringify({ query: { search: [{ title: 'Hannover', snippet: 'Landeshauptstadt <span>Niedersachsens</span>' }] } }))) });
check(s2.quelle === 'Wikipedia' && s2.treffer[0].url.includes('wikipedia.org/wiki/Hannover') && s2.treffer[0].text === 'Landeshauptstadt Niedersachsens', 'Ersatz: Wikipedia', JSON.stringify(s2));
const page = await readPage('https://x.de', { fetchFn: async () => res('<html><head><title>Zoo – Infos</title><script>var a=1</script></head><body><nav>Menü</nav><main><h1>Öffnungszeiten</h1><p>Täglich 9–18 Uhr.</p></main><footer>Impressum</footer></body></html>') });
check(page.titel === 'Zoo – Infos' && /Öffnungszeiten/.test(page.text) && /9–18/.test(page.text) && !/Menü|Impressum|var a/.test(page.text), 'Seite lesen (ohne Menü, Skripte, Fußzeile)', JSON.stringify(page));
check(['Such mal im Internet nach dem Zoo', 'Recherchier bitte die Öffnungszeiten', 'Was kostet aktuell ein Liter Diesel?', 'Schau mal nach, wann das Spiel ist'].every(wantsSearch) && !['Wie geht es dir?', 'Erzähl mir einen Witz'].some(wantsSearch), 'Rechercheauftrag erkannt');
check(
  ['Kannst du im Internet nachschauen, wann der Weihnachtsmarkt öffnet?', 'Finde heraus, wer der neue Bürgermeister ist', 'Was ist der aktuelle Bitcoin-Kurs', 'Öffnungszeiten vom Baumarkt', 'Wer hat gestern gewonnen', 'Schau mal im Netz, was das kostet'].every(wantsSearch) &&
    !['Ich suche meinen Schlüssel', 'Wie war dein Tag?'].some(wantsSearch),
  'Rechercheauftrag: mehr Formulierungen erkannt, Alltagssätze nicht',
);

// LM Studio mit Werkzeugen: Modell ruft internet_suchen auf, bekommt das Ergebnis und antwortet damit
{
  const http = await import('node:http');
  const { chatLocal, appTools, LOCAL_TOOLS } = require('../cloud.js');
  const bodies = [];
  const srv = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      const body = JSON.parse(b);
      bodies.push(body);
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const ev = (d) => res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: d }] })}\n\n`);
      if (bodies.length === 1) {
        ev({ tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'internet_suchen', arguments: '' } }] });
        ev({ tool_calls: [{ index: 0, function: { arguments: '{"suche":"Weihnachtsmarkt Kassel"}' } }] });
      } else ev({ content: 'Der Weihnachtsmarkt öffnet am 24. November (Quelle: kassel.de).' });
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise((r) => srv.listen(0, r));
  const url = () => `http://127.0.0.1:${srv.address().port}/v1/chat/completions`;
  const ran = [];
  const tools = appTools(async (name, input) => (ran.push([name, input]), { treffer: [{ titel: 'kassel.de', text: 'ab 24.11.' }] }), { desktop: true, privat: true, only: LOCAL_TOOLS });
  const out = [];
  let heads = null;
  const spyFetch = (u, o) => ((heads = o.headers), fetch(u, o));
  await chatLocal(spyFetch, url(), { model: 'qwen3', messages: [{ role: 'user', content: 'Wann öffnet der Weihnachtsmarkt in Kassel?' }], temperature: 0.7 }, (t, p) => out.push([t, p]), undefined, { clientTools: tools });
  check(Object.keys(heads).join() === 'Content-Type', 'LM Studio: nur Content-Type als Kopf (geht auch übers Netz/VPN ohne CORS-Ärger)', JSON.stringify(heads));
  srv.close();
  const names = bodies[0].tools.map((t) => t.function.name);
  check(names.includes('internet_suchen') && names.includes('wetter') && !names.includes('handy_steuern') && names.length <= LOCAL_TOOLS.length, 'LM Studio bekommt die Auswahl an Werkzeugen', names.join(','));
  check(bodies[0].temperature === 0.7 && !bodies[0].stream_options && !bodies[0].reasoning_effort, 'LM Studio: Temperatur mit, keine Cloud-Optionen');
  check(ran[0]?.[0] === 'internet_suchen' && ran[0][1].suche === 'Weihnachtsmarkt Kassel', 'Werkzeug ausgeführt', JSON.stringify(ran));
  check(bodies[1]?.messages.some((m) => m.role === 'tool' && /kassel\.de/.test(m.content)), 'Ergebnis geht ans Modell zurück');
  check(out.some(([t, p]) => t === 'delta' && /24\. November/.test(p)) && out.at(-1)[0] === 'done' && !out.some(([t]) => t === 'usage'), 'Antwort mit dem Ergebnis, ohne Kostenzählung');
}
// Server/Modell ohne Werkzeuge: 400 → ohne Werkzeuge weiter
{
  const http = await import('node:http');
  const { chatLocal, appTools, LOCAL_TOOLS } = require('../cloud.js');
  const seen = [];
  const srv = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => (b += c));
    req.on('end', () => {
      const body = JSON.parse(b);
      seen.push(!!body.tools);
      if (body.tools) return res.writeHead(400).end('tools not supported');
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Hallo!' } }] })}\n\ndata: [DONE]\n\n`);
    });
  });
  await new Promise((r) => srv.listen(0, r));
  const out = [];
  await chatLocal(fetch, `http://127.0.0.1:${srv.address().port}/v1/chat/completions`, { model: 'x', messages: [{ role: 'user', content: 'Hi' }] }, (t, p) => out.push([t, p]), undefined, { clientTools: appTools(async () => ({}), { desktop: true, only: LOCAL_TOOLS }) });
  srv.close();
  check(seen.join() === 'true,false' && out.some(([t, p]) => t === 'delta' && p === 'Hallo!') && out.at(-1)[0] === 'done', 'Ohne Werkzeug-Unterstützung: Antwort trotzdem (ohne Werkzeuge)', JSON.stringify({ seen, out }));
}
console.log(failed ? `${failed} Prüfung(en) fehlgeschlagen` : 'Internetsuche: alles in Ordnung');
process.exit(failed ? 1 : 0);
