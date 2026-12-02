// Hauptprozess: Fenster, app://-Protokoll, Modell-Speicher, Verbindung zu LM Studio, Speicherung der Personas.
const {
  app,
  BrowserWindow,
  ipcMain,
  protocol,
  net,
  session,
  shell,
  screen,
  Menu,
  globalShortcut,
  safeStorage,
  dialog,
  clipboard,
  Notification,
} = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');
const os = require('node:os');
const { weather } = require('./wetter.js');
const { news } = require('./nachrichten.js');
const { traffic } = require('./verkehr.js');
const { friendlyCloudError, chatAnthropic, chatOpenAI, chatLocal, transcribeOpenAI, appTools, mergeTools, LOCAL_TOOLS, LOCAL_GOOGLE_TOOLS } = require('./cloud.js');

const DIST = path.join(__dirname, 'dist');
const SMOKE = process.argv.includes('--smoke-test');

// Zwei getrennte Ausgaben, die nebeneinander installiert werden können:
//  - "lokal": ohne jede Cloud-Funktion
//  - "cloud": zusätzlich Claude, ChatGPT und OpenAI-Stimme
// Jede Ausgabe hat ihren eigenen Datenordner (Personas, Bilder, Videos, Gedächtnis).
const EDITION = process.env.KI_EDITION || require('./package.json').edition || 'cloud';
// Beta-Linie (nur Cloud): eigener Name und damit eigener Datenordner – läuft neben der normalen Ausgabe
const BETA = require('./package.json').kanal === 'beta';
const APP_NAME = (EDITION === 'lokal' ? 'KI-Assistent' : 'KI-Assistent Cloud') + (BETA ? ' Beta' : '');
app.setName(APP_NAME);
// Video-Freisteller (Start mit --freisteller): eigener Datenordner – läuft neben der App, ohne sich mit ihr zu stören
const FREISTELLER = process.argv.includes('--freisteller');
app.setPath('userData', path.join(app.getPath('appData'), APP_NAME + (FREISTELLER ? ' Freisteller' : '')));
ipcMain.on('app:edition', (e) => (e.returnValue = EDITION));
// aus der App heraus den Freisteller öffnen (eigener Prozess)
ipcMain.handle('freisteller:open', () => {
  const { spawn } = require('child_process');
  const args = app.isPackaged ? ['--freisteller'] : [app.getAppPath(), '--freisteller'];
  spawn(process.execPath, args, { detached: true, stdio: 'ignore' }).unref();
});

// ---------------------------------------------------------------- Bereiche: Dienstlich / Privat
// Jeder Bereich hat eigene Personas, Chats, Gedächtnis, Schlüssel und Google-Verbindung. Dienstlich liegt wie
// bisher direkt im Datenordner, Privat in einem eigenen Unterordner. Medien (Videos) teilen sich beide.
const areaFile = () => path.join(app.getPath('userData'), 'bereich.json');
let AREA = 'dienstlich';
try {
  if (JSON.parse(fs.readFileSync(areaFile(), 'utf8')).bereich === 'privat') AREA = 'privat';
} catch {}
const areaDir = () => (AREA === 'privat' ? path.join(app.getPath('userData'), 'privat') : app.getPath('userData'));
ipcMain.on('area:get', (e) => (e.returnValue = AREA));
const areaDirOf = (name) => (name === 'privat' ? path.join(app.getPath('userData'), 'privat') : app.getPath('userData'));
// Daten des anderen Bereichs lesen (für das Mitnehmen der Personas beim Wechsel)
ipcMain.handle('area:load', (_e, name) => {
  try {
    return JSON.parse(fs.readFileSync(path.join(areaDirOf(name), 'daten.json'), 'utf8'));
  } catch {
    return null;
  }
});
ipcMain.handle('area:set', (_e, name, patch) => {
  const next = name === 'privat' ? 'privat' : 'dienstlich';
  if (patch && next !== AREA) {
    // Personas in den Zielbereich schreiben (Gedächtnis und Chats dort bleiben, wie sie sind)
    const file = path.join(areaDirOf(next), 'daten.json');
    let cur = {};
    try {
      cur = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {}
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file + '.tmp', JSON.stringify({ ...cur, ...patch }, null, 2));
    fs.renameSync(file + '.tmp', file);
  }
  if (next !== AREA) shareKeys(areaDir(), areaDirOf(next));
  fs.writeFileSync(areaFile(), JSON.stringify({ bereich: next }));
  // sauberer Neustart: alle Daten, Schlüssel und Verbindungen des anderen Bereichs laden
  setTimeout(() => {
    app.relaunch();
    app.exit(0);
  }, 150);
  return next;
});
// Claude- und OpenAI-Schlüssel beim Wechsel mitnehmen, wenn der andere Bereich noch keine hat (einmal eingeben reicht).
// Bewusst unterschiedliche Schlüssel bleiben; die Google-Verbindung bleibt je Bereich getrennt.
function shareKeys(fromDir, toDir) {
  try {
    const read = (d) => {
      try {
        return JSON.parse(fs.readFileSync(path.join(d, 'schluessel.json'), 'utf8'));
      } catch {
        return {};
      }
    };
    const from = read(fromDir);
    const to = read(toDir);
    let changed = false;
    for (const k of ['anthropic', 'openai']) {
      if (from[k] && !to[k]) {
        to[k] = from[k];
        changed = true;
      }
    }
    if (!changed) return;
    fs.mkdirSync(toDir, { recursive: true });
    fs.writeFileSync(path.join(toDir, 'schluessel.json'), JSON.stringify(to));
  } catch (e) {
    console.warn('Schlüssel nicht übernommen', e);
  }
}
// API-Schlüssel (Claude/OpenAI) aus Dienstlich übernehmen – ohne Google-Verbindung
ipcMain.handle('area:copyKeys', () => {
  if (AREA !== 'privat') return false;
  let from = {};
  try {
    from = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'schluessel.json'), 'utf8'));
  } catch {}
  const to = readKeyFile();
  for (const k of ['anthropic', 'openai']) if (from[k]) to[k] = from[k];
  if (from.enc != null) to.enc = from.enc;
  fs.mkdirSync(path.dirname(keyFile()), { recursive: true });
  fs.writeFileSync(keyFile(), JSON.stringify(to));
  return true;
});

// ---------------------------------------------------------------- Büro: markierten Text holen, einfügen, Präsentation erkennen
// Unter Windows ein dauerhaft laufender PowerShell-Helfer (Win32-Aufrufe, ohne zusätzliche Programme):
// Vordergrundfenster merken/zurückholen, Strg+C bzw. Strg+V senden, „Bitte nicht stören“-Zustand abfragen.
const HELPER_PS = `
$ErrorActionPreference = 'SilentlyContinue'
Add-Type @"
using System; using System.Runtime.InteropServices;
public static class KIHelfer {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("shell32.dll")] public static extern int SHQueryUserNotificationState(out int s);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  public static void Loslassen() { foreach (byte b in new byte[] { 0x10, 0x11, 0x12, 0x5B, 0x5C }) keybd_event(b, 0, 2, UIntPtr.Zero); }
  public static void Strg(byte k) { keybd_event(0x11, 0, 0, UIntPtr.Zero); keybd_event(k, 0, 0, UIntPtr.Zero); keybd_event(k, 0, 2, UIntPtr.Zero); keybd_event(0x11, 0, 2, UIntPtr.Zero); }
}
"@
while ($true) {
  $l = [Console]::In.ReadLine(); if ($l -eq $null) { break }
  $p = $l.Split(' ')
  switch ($p[0]) {
    'FG' { [Console]::Out.WriteLine('OK ' + [KIHelfer]::GetForegroundWindow().ToInt64()) }
    'SETFG' { [KIHelfer]::SetForegroundWindow([IntPtr][Int64]$p[1]) | Out-Null; [Console]::Out.WriteLine('OK') }
    'COPY' { [KIHelfer]::Loslassen(); Start-Sleep -Milliseconds 80; [KIHelfer]::Strg(0x43); [Console]::Out.WriteLine('OK') }
    'PASTE' { [KIHelfer]::Loslassen(); Start-Sleep -Milliseconds 40; [KIHelfer]::Strg(0x56); [Console]::Out.WriteLine('OK') }
    'CLAUDE' { $h = 0; foreach ($pr in (Get-Process -Name 'claude' -ErrorAction SilentlyContinue)) { if ($pr.MainWindowHandle -ne 0 -and $pr.MainWindowTitle) { $h = $pr.MainWindowHandle.ToInt64(); break } }; [Console]::Out.WriteLine('OK ' + $h) }
    'FOCUS' { $h = [IntPtr][Int64]$p[1]; if ([KIHelfer]::IsIconic($h)) { [KIHelfer]::ShowWindow($h, 9) | Out-Null }; [KIHelfer]::keybd_event(0x12, 0, 0, [UIntPtr]::Zero); [KIHelfer]::keybd_event(0x12, 0, 2, [UIntPtr]::Zero); [KIHelfer]::SetForegroundWindow($h) | Out-Null; Start-Sleep -Milliseconds 300; [Console]::Out.WriteLine('OK ' + [KIHelfer]::GetForegroundWindow().ToInt64()) }
    'ENTER' { [KIHelfer]::Loslassen(); Start-Sleep -Milliseconds 40; [KIHelfer]::keybd_event(0x0D, 0, 0, [UIntPtr]::Zero); [KIHelfer]::keybd_event(0x0D, 0, 2, [UIntPtr]::Zero); [Console]::Out.WriteLine('OK') }
    'STATE' { $s = 0; [KIHelfer]::SHQueryUserNotificationState([ref]$s) | Out-Null; [Console]::Out.WriteLine('OK ' + $s) }
    default { [Console]::Out.WriteLine('OK') }
  }
}`;
let helper = null;
let helperReady = false;
let helperQueue = [];
let helperBuf = '';
function helperCmd(cmd) {
  if (process.platform !== 'win32') return Promise.resolve(null);
  if (!helper) {
    const { spawn } = require('node:child_process');
    // als Datei starten (stdin bleibt frei für die Befehle)
    const script = path.join(app.getPath('userData'), 'ki-helfer.ps1');
    fs.mkdirSync(path.dirname(script), { recursive: true });
    fs.writeFileSync(script, '\ufeff' + HELPER_PS.replace(/\r?\n/g, '\r\n'));
    helper = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script], { windowsHide: true });
    helper.stdout.on('data', (d) => {
      helperBuf += d.toString();
      let nl;
      while ((nl = helperBuf.indexOf('\n')) >= 0) {
        const line = helperBuf.slice(0, nl).trim();
        helperBuf = helperBuf.slice(nl + 1);
        if (line.startsWith('OK')) {
          helperReady = true;
          helperQueue.shift()?.(line.slice(2).trim());
        }
      }
    });
    helper.on('exit', () => {
      helper = null;
      helperReady = false;
      helperQueue.splice(0).forEach((r) => r(null));
    });
  }
  // erster Aufruf: PowerShell übersetzt den Helfer erst (Add-Type) – das kann auf langsamen Rechnern dauern
  const first = !helperReady;
  return new Promise((resolve) => {
    // Platzhalter in der Warteschlange: kommt die Antwort zu spät, wird sie hier „verbraucht“ – sonst landete sie
    // beim nächsten Befehl, und alle folgenden Antworten wären um eins verschoben
    let done = false;
    const timer = setTimeout(() => {
      done = true;
      resolve(null);
    }, first ? 60000 : 10000);
    helperQueue.push((v) => {
      clearTimeout(timer);
      if (!done) resolve(v);
    });
    helper.stdin.write(cmd + '\r\n');
  });
}
app.on('will-quit', () => helper?.kill());
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** Markierten Text der aktiven App holen (Strg+C), Zwischenablage danach wiederherstellen. */
async function grabSelection() {
  const hwnd = await helperCmd('FG');
  const before = clipboard.readText();
  let text = '';
  if (hwnd) {
    clipboard.writeText('');
    await helperCmd('COPY');
    for (let i = 0; i < 12 && !text; i++) {
      await wait(60);
      text = clipboard.readText();
    }
    clipboard.writeText(before);
  }
  // ohne Markierung (oder nicht Windows): Inhalt der Zwischenablage verwenden
  return { text: text || before, fromClipboard: !text, hwnd };
}

/** Text in die vorher aktive App einfügen (über die Zwischenablage, danach wiederhergestellt). */
async function pasteInto({ text, hwnd, restore = true }) {
  const before = clipboard.readText();
  clipboard.writeText(text);
  if (process.platform !== 'win32' || !hwnd) return { pasted: false };
  await helperCmd(`SETFG ${hwnd}`);
  await wait(150);
  await helperCmd('PASTE');
  if (restore) setTimeout(() => clipboard.writeText(before), 700);
  return { pasted: true };
}
ipcMain.handle('office:paste', (_e, opts) => pasteInto(opts));

// ---------------------------------------------------------------- An Claude übergeben
// Diktierte Aufgabe in die Claude-App auf dem Rechner (Chat oder Cowork) einfügen und auf Wunsch abschicken – die Arbeit
// macht dann Claude. Eingefügt wird nur, wenn das Claude-Fenster wirklich vorne ist (sonst landet nichts in einer
// fremden App); der Text bleibt zusätzlich in der Zwischenablage. Ohne Claude-App: claude.ai im Browser.
function claudeExe() {
  const base = process.env.LOCALAPPDATA || '';
  return [path.join(base, 'AnthropicClaude', 'claude.exe'), path.join(base, 'Programs', 'Claude', 'Claude.exe')].find((p) => base && fs.existsSync(p));
}
async function claudeWindow() {
  return Number(await helperCmd('CLAUDE')) || 0;
}
// Wetter (Open-Meteo, ohne Schlüssel): nur Ortsname/Koordinaten gehen hinaus – in der lokalen Ausgabe gesperrt
ipcMain.handle('weather:get', async (_e, opts = {}) => {
  if (EDITION === 'lokal') throw new Error('Diese Ausgabe arbeitet ausschließlich lokal.');
  return weather(opts, { fetchFn: (u) => net.fetch(u, { signal: AbortSignal.timeout(15000) }) });
});
// Internetsuche für alle KI-Anbieter (nicht nur Claude): nur der Suchbegriff bzw. die Adresse geht hinaus
const websuche = require('./websuche.js');
const webFetch = (u, o = {}) => net.fetch(u, { ...o, signal: AbortSignal.timeout(15000) });
ipcMain.handle('web:search', async (_e, q) => {
  if (EDITION === 'lokal') throw new Error('Diese Ausgabe arbeitet ausschließlich lokal.');
  return websuche.searchWeb(q, { fetchFn: webFetch });
});
ipcMain.handle('web:read', async (_e, url) => {
  if (EDITION === 'lokal') throw new Error('Diese Ausgabe arbeitet ausschließlich lokal.');
  return websuche.readPage(url, { fetchFn: webFetch });
});
ipcMain.handle('news:get', async (_e, opts = {}) => {
  if (EDITION === 'lokal') throw new Error('Diese Ausgabe arbeitet ausschließlich lokal.');
  return news(opts, { fetchFn: (u) => net.fetch(u, { signal: AbortSignal.timeout(15000), headers: { 'User-Agent': 'Mozilla/5.0 KI-Assistent' } }) });
});
ipcMain.handle('traffic:get', async (_e, opts = {}) => {
  if (EDITION === 'lokal') throw new Error('Diese Ausgabe arbeitet ausschließlich lokal.');
  return traffic(opts, { fetchFn: (u) => net.fetch(u, { signal: AbortSignal.timeout(15000) }) });
});
ipcMain.handle('claude:handoff', async (_e, { text, send } = {}) => {
  if (EDITION === 'lokal') throw new Error('Diese Ausgabe arbeitet ausschließlich lokal.');
  text = String(text ?? '').trim();
  if (!text) return { ok: false, reason: 'leer' };
  clipboard.writeText(text);
  const browser = () => {
    shell.openExternal('https://claude.ai/new?q=' + encodeURIComponent(text.slice(0, 6000)));
    return { ok: true, via: 'browser' };
  };
  if (process.platform !== 'win32') return browser();
  let hwnd = await claudeWindow();
  if (!hwnd) {
    // läuft nicht oder nur im Infobereich: starten bzw. Fenster öffnen lassen
    const exe = claudeExe();
    if (!exe) return browser();
    require('node:child_process').spawn(exe, [], { detached: true, stdio: 'ignore' }).unref();
    for (let i = 0; i < 40 && !hwnd; i++) {
      await wait(500);
      hwnd = await claudeWindow();
    }
    if (!hwnd) return browser();
    await wait(2500); // Oberfläche fertig laden lassen
  }
  const fg = Number(await helperCmd(`FOCUS ${hwnd}`));
  if (fg !== hwnd) return { ok: false, reason: 'fokus' };
  await wait(150);
  await helperCmd('PASTE');
  if (send) {
    await wait(400);
    // nur abschicken, wenn Claude noch vorne ist
    if (Number(await helperCmd('FG')) !== hwnd) return { ok: true, via: 'app', sent: false };
    await helperCmd('ENTER');
  }
  return { ok: true, via: 'app', sent: !!send };
});
ipcMain.handle('office:copy', (_e, text) => clipboard.writeText(String(text ?? '')));
ipcMain.handle('office:foreground', () => helperCmd('FG'));
// Windows-Zustand: 1 normal, 2 Vollbild-App, 3 Vollbild-Spiel/Video, 4 Präsentationsmodus, 5 Stille Stunden
ipcMain.handle('office:state', async () => Number(await helperCmd('STATE')) || 0);
ipcMain.handle('office:notify', (_e, { title, body, silent }) => {
  if (!Notification.isSupported()) return false;
  const n = new Notification({ title, body, silent: !!silent });
  n.on('click', () => {
    if (win && !win.isDestroyed()) {
      win.show();
      win.focus();
    }
  });
  n.show();
  return true;
});
ipcMain.handle('office:avatarVisible', (_e, on) => {
  if (avatarWin && !avatarWin.isDestroyed()) on ? avatarWin.showInactive() : avatarWin.hide();
});

// ---------------------------------------------------------------- Abgleich mit dem Handy im WLAN (je Bereich)
// Kleiner Server im eigenen Netz, nur solange das Abgleich-Fenster offen ist (höchstens 10 Minuten), geschützt mit
// einem zufälligen Code. Personas (mit Avatar, Posen, Schnellbefehlen) gehen direkt hin und her – ohne Cloud.
let syncServer = null;
let syncCode = '';
let syncTimer = null;
const syncWaiters = new Map();
ipcMain.on('sync:res', (_e, { rid, ok, result, error }) => {
  syncWaiters.get(rid)?.(ok ? { result } : { error });
  syncWaiters.delete(rid);
});
function askRenderer(op, data) {
  return new Promise((resolve, reject) => {
    const rid = Math.random().toString(36).slice(2);
    const t = setTimeout(() => {
      syncWaiters.delete(rid);
      reject(new Error('Zeitüberschreitung'));
    }, 120000);
    syncWaiters.set(rid, (r) => {
      clearTimeout(t);
      r.error ? reject(new Error(r.error)) : resolve(r.result);
    });
    win.webContents.send('sync:req', { rid, op, data });
  });
}
// Adressen im Heimnetz, beste zuerst: echte WLAN-/LAN-Adapter vor virtuellen (Hyper-V/WSL, Docker, VPN …),
// sonst landet z. B. die 172.x-Adresse von WSL im QR-Code und das Handy erreicht den PC nicht
const VIRTUAL_NIC = /vEthernet|Hyper-V|WSL|VirtualBox|VMware|Docker|Loopback|Tailscale|ZeroTier|TAP|TUN|VPN|Bluetooth|Npcap/i;
function lanAddresses() {
  const rank = (name, ip) =>
    (VIRTUAL_NIC.test(name) ? 10 : 0) +
    (/^192\.168\./.test(ip) ? 0 : /^10\./.test(ip) ? 1 : /^172\.(1[6-9]|2\d|3[01])\./.test(ip) ? 2 : /^169\.254\./.test(ip) ? 8 : 4) +
    (/WLAN|Wi-?Fi|Wireless|Ethernet|LAN/i.test(name) ? 0 : 0.5);
  const all = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const i of list ?? []) if (i.family === 'IPv4' && !i.internal) all.push({ ip: i.address, r: rank(name, i.address) });
  }
  all.sort((a, b) => a.r - b.r);
  return all.length ? [...new Set(all.map((a) => a.ip))] : ['127.0.0.1'];
}
function stopSync() {
  clearTimeout(syncTimer);
  syncServer?.close();
  syncServer = null;
  syncCode = '';
}
ipcMain.handle('sync:stop', () => stopSync());
async function readBody(req, max) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > max) throw new Error('zu groß');
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}
// Anfragen des Handys (gleich für den kurzen Abgleich mit Code und den dauerhaften mit Kopplungsschlüssel)
function syncHandler(authOk, ownUrls = () => []) {
  return async (req, res) => {
    const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'x-ki-code, x-ki-token, content-type', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' };
    if (req.method === 'OPTIONS') return res.writeHead(204, cors).end();
    if (!authOk(req)) return res.writeHead(403, cors).end('Code falsch');
    const json = (x) => res.writeHead(200, { ...cors, 'Content-Type': 'application/json' }).end(JSON.stringify(x));
    try {
      const url = new URL(req.url, 'http://x');
      if (req.method === 'GET' && url.pathname === '/info') return json({ name: APP_NAME, area: AREA, urls: ownUrls(), kopplung: !!autoServer });
      // Koppeln ohne Kamera: wer Adresse und Code eingetippt hat, bekommt den Kopplungsschlüssel für den automatischen Abgleich
      if (req.method === 'GET' && url.pathname === '/kopplung') return json(autoServer ? { urls: autoUrls(), token: autoToken } : {});
      if (req.method === 'GET' && url.pathname === '/personas') return json(await askRenderer('list'));
      if (req.method === 'GET' && url.pathname === '/persona') {
        const b64 = await askRenderer('export', url.searchParams.get('id'));
        return res.writeHead(200, { ...cors, 'Content-Type': 'application/zip' }).end(Buffer.from(b64, 'base64'));
      }
      // gespeichertes Wissen: holen (alle Einträge) und senden (zusammenführen, nichts wird gelöscht)
      if (req.method === 'GET' && url.pathname === '/wissen') return json(await askRenderer('wissenList'));
      if (req.method === 'POST' && url.pathname === '/wissen') return json(await askRenderer('wissenMerge', JSON.parse((await readBody(req, 50 * 1024 * 1024)).toString('utf8'))));
      if (req.method === 'POST' && url.pathname === '/persona') return json({ name: await askRenderer('import', (await readBody(req, 500 * 1024 * 1024)).toString('base64')) });
      // automatischer Abgleich: Stand des Handys zusammenführen, zusammengeführten Stand zurück
      if (req.method === 'POST' && url.pathname === '/abgleich') {
        const r = await askRenderer('abgleich', JSON.parse((await readBody(req, 200 * 1024 * 1024)).toString('utf8')));
        return json({ ...r, urls: ownUrls() });
      }
      // geänderte Figur vom Handy
      if (req.method === 'POST' && url.pathname === '/figur') {
        const b64 = (await readBody(req, 500 * 1024 * 1024)).toString('base64');
        return json(await askRenderer('figur', { id: url.searchParams.get('id'), stamp: Number(url.searchParams.get('stamp')) || 0, b64 }));
      }
      res.writeHead(404, cors).end();
    } catch (e) {
      res.writeHead(/beschäftigt/.test(e.message) ? 503 : 500, cors).end(String(e.message));
    }
  };
}
ipcMain.handle('sync:start', async () => {
  stopSync();
  const http = require('node:http');
  syncCode = String(Math.floor(100000 + Math.random() * 900000));
  syncServer = http.createServer(syncHandler((req) => !!syncCode && req.headers['x-ki-code'] === syncCode));
  await new Promise((ok, fail) => syncServer.listen(0, '0.0.0.0', ok).on('error', fail));
  syncTimer = setTimeout(stopSync, 10 * 60e3);
  const port = syncServer.address().port;
  const urls = lanAddresses().map((ip) => `http://${ip}:${port}`);
  return { url: urls[0], urls, code: syncCode };
});

// Automatischer Abgleich: dauerhaft lauschen (fester Port je Bereich), solange er eingeschaltet ist. Zugang nur mit dem
// Kopplungsschlüssel, den das Handy einmal per QR-Code bekommt.
const AUTO_PORT = AREA === 'privat' ? 47821 : 47820;
let autoServer = null;
let autoToken = '';
const autoUrls = () => lanAddresses().map((ip) => `http://${ip}:${AUTO_PORT}`);
ipcMain.handle('sync:serve', async (_e, token) => {
  if (!token || String(token).length < 16) throw new Error('Kopplungsschlüssel fehlt');
  autoToken = String(token);
  if (!autoServer) {
    const http = require('node:http');
    const srv = http.createServer(syncHandler((req) => !!autoToken && req.headers['x-ki-token'] === autoToken, autoUrls));
    await new Promise((ok, fail) => srv.listen(AUTO_PORT, '0.0.0.0', ok).on('error', fail)).catch((e) => {
      throw new Error(e.code === 'EADDRINUSE' ? `Port ${AUTO_PORT} ist schon belegt (läuft der KI-Assistent zweimal?)` : e.message);
    });
    autoServer = srv;
  }
  return { urls: autoUrls() };
});
ipcMain.handle('sync:unserve', () => {
  autoServer?.close();
  autoServer = null;
  autoToken = '';
});

// ---------------------------------------------------------------- Synology NAS (WebDAV, vorerst nur Privat)
// Anfragen laufen hier im Hauptprozess (die NAS erlaubt keine Browser-Zugriffe aus der Oberfläche heraus); das
// Passwort liegt verschlüsselt bei den Schlüsseln und geht nie an die Oberfläche.
const nasAllowed = () => {
  if (AREA !== 'privat') throw new Error('Die NAS gibt es vorerst nur im Bereich Privat.');
};
ipcMain.handle('nas:setPassword', (_e, pw) => {
  nasAllowed();
  writeKey('nas', pw);
  return true;
});
ipcMain.handle('nas:hasPassword', () => AREA === 'privat' && !!readKeyFile().nas);
const qcLib = require('./synology.js');
// Netzzugriff für QuickConnect (File-Station-Schnittstelle); liefert auch die Adresse nach Weiterleitungen
const quickConnect = qcLib.createQuickConnect({
  request: async (method, url, headers, body) => {
    const r = await fetch(url, { method, headers, body: body ? Buffer.from(body) : undefined, signal: AbortSignal.timeout(180000) });
    return { status: r.status, url: r.url, body: new Uint8Array(await r.arrayBuffer()) };
  },
});
// Fortschritt der Verbindung (welcher Weg gerade probiert wird) an die Oberfläche
quickConnect.onStep = (t) => {
  try {
    win?.webContents.send('nas:step', t);
  } catch {}
};
const nasCrypt = require('./nascrypt.js');
// Am PC kann das Ziel auch ein lokaler Ordner sein (Synology-Client/Netzlaufwerk) – siehe naslocal.js
const { isLocalNas, localNasReq } = require('./naslocal.js');
async function remoteNasReq(base, user, method, rel, body, headers) {
  if (qcLib.parseQuickConnect(base)) {
    try {
      return await quickConnect.req({ address: base, user, password: getKey('nas') ?? '', method, path: rel, body, headers });
    } catch (e) {
      if (/^NAS|QuickConnect|Ordner|Die NAS|Bitte|nur Dateien/.test(e.message)) throw e;
      throw new Error(`QuickConnect nicht erreichbar (${e.cause?.code ?? e.message})`);
    }
  }
  const root = new URL(String(base).endsWith('/') ? base : `${base}/`);
  if (!/^https?:$/.test(root.protocol)) throw new Error('Adresse muss mit http:// oder https:// beginnen – oder ein Ordner auf dem PC sein (z. B. D:\\SynologyDrive\\ki-assistent)');
  const url = new URL(String(rel).replace(/^\/+/, ''), root);
  const auth = `Basic ${Buffer.from(`${user ?? ''}:${getKey('nas') ?? ''}`).toString('base64')}`;
  let r;
  try {
    r = await fetch(url, { method, headers: { Authorization: auth, ...headers }, body: body ? Buffer.from(body) : undefined, signal: AbortSignal.timeout(180000) });
  } catch (e) {
    throw new Error(/certificate|self.signed|CERT/i.test(String(e.cause?.message ?? e.message)) ? 'Zertifikat der NAS wird nicht anerkannt – im eigenen Netz http://…:5005 nehmen' : `NAS nicht erreichbar (${e.cause?.code ?? e.message})`);
  }
  return { status: r.status, etag: r.headers.get('etag'), body: new Uint8Array(await r.arrayBuffer()) };
}
ipcMain.handle('nas:req', async (_e, { base, user, method = 'GET', path: rel = '', body, headers = {} }) => {
  nasAllowed();
  const send = (m, p, b, h) => (isLocalNas(base) ? localNasReq(base, m, p, b, h) : remoteNasReq(base, user, m, p, b, h));
  // mit eigenem Passwort für die Verschlüsselung: hinein verschlüsselt, heraus entschlüsselt
  return nasCrypt.cryptReq(send, getKey('naskrypt') ?? '', method, rel, body, headers);
});
ipcMain.handle('nas:setCrypt', (_e, pw) => {
  nasAllowed();
  writeKey('naskrypt', pw);
  return true;
});
ipcMain.handle('nas:hasCrypt', () => AREA === 'privat' && !!readKeyFile().naskrypt);
ipcMain.handle('nas:isLocal', (_e, base) => isLocalNas(base));
ipcMain.handle('nas:pickFolder', async () => {
  nasAllowed();
  const r = await dialog.showOpenDialog(BrowserWindow.getFocusedWindow() ?? undefined, { title: 'Ordner für den Abgleich (z. B. vom Synology-Client)', properties: ['openDirectory', 'createDirectory'] });
  return r.canceled ? null : r.filePaths[0];
});

// ---------------------------------------------------------------- Firmenwissen (nur Dienstlich)
const kbFile = () => path.join(app.getPath('userData'), 'wissen.json');
ipcMain.handle('kb:load', () => {
  if (AREA !== 'dienstlich') return null;
  try {
    return JSON.parse(fs.readFileSync(kbFile(), 'utf8'));
  } catch {
    return { docs: [] };
  }
});
ipcMain.handle('kb:save', (_e, kb) => {
  if (AREA !== 'dienstlich') throw new Error('Firmenwissen gibt es nur im Bereich Dienstlich.');
  const tmp = kbFile() + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(kb));
  fs.renameSync(tmp, kbFile());
  return true;
});

// Für die automatische Gesichtserkennung (FaceDetector) im Avatar-Editor.
app.commandLine.appendSwitch('enable-experimental-web-platform-features');

// Eigenes Schema, damit fetch/Worker/WASM zuverlässig aus dem App-Paket laden.
protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true } },
]);

// ---------------------------------------------------------------- Datenspeicher
const dataFile = () => path.join(areaDir(), 'daten.json');

function loadData() {
  try {
    return JSON.parse(fs.readFileSync(dataFile(), 'utf8'));
  } catch {
    return null;
  }
}

function saveData(data) {
  fs.mkdirSync(path.dirname(dataFile()), { recursive: true });
  const tmp = dataFile() + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, dataFile());
}

function patchData(patch) {
  saveData({ ...(loadData() ?? {}), ...patch });
}

ipcMain.handle('data:load', () => loadData());
ipcMain.handle('data:save', (_e, data) => patchData(data));
// Sicherungen auf dem PC (je Bereich, Ordner „sicherungen“): automatisch einmal pro Woche, „Zurückholen“ in der App
const backupDir = () => path.join(areaDir(), 'sicherungen');
const backupPath = (name) => {
  if (!/^[\w.-]+\.json$/.test(String(name))) throw new Error('ungültiger Name');
  return path.join(backupDir(), name);
};
ipcMain.handle('backup:save', (_e, name, value) => {
  fs.mkdirSync(backupDir(), { recursive: true });
  fs.writeFileSync(backupPath(name), JSON.stringify(value));
  return true;
});
ipcMain.handle('backup:list', () => {
  try {
    return fs.readdirSync(backupDir()).filter((n) => /\.json$/.test(n)).sort();
  } catch {
    return [];
  }
});
ipcMain.handle('backup:read', (_e, name) => {
  try {
    return JSON.parse(fs.readFileSync(backupPath(name), 'utf8'));
  } catch {
    return null;
  }
});
ipcMain.handle('backup:delete', (_e, name) => {
  try {
    fs.unlinkSync(backupPath(name));
  } catch {}
  return true;
});

// ---------------------------------------------------------------- Dokumente speichern (PDF, Word, Markdown)
// Alles lokal: Word wird in der Oberfläche erzeugt, PDF hier über die Druckfunktion.
async function askSavePath(name, ext, label) {
  const parent = BrowserWindow.getFocusedWindow() ?? win;
  const { canceled, filePath } = await dialog.showSaveDialog(parent, {
    title: 'Speichern unter',
    defaultPath: path.join(app.getPath('documents'), `${name}.${ext}`),
    filters: [{ name: label, extensions: [ext] }],
  });
  return canceled ? null : filePath;
}

// Speicherort vorab wählen (z. B. vor dem Freistellen eines Videos), später hineinschreiben.
// Geschrieben wird nur an Pfade, die der Nutzer gerade selbst im Dialog gewählt hat.
const pickedTargets = new Set();
ipcMain.handle('file:pickTarget', async (_e, { name }) => {
  const ext = path.extname(name).slice(1) || 'bin';
  const file = await askSavePath(path.basename(name, path.extname(name)), ext, ext.toUpperCase());
  if (!file) return { cancelled: true };
  pickedTargets.add(file);
  return { target: { path: file } };
});
ipcMain.handle('file:writeTarget', async (_e, { target, bytes }) => {
  if (!pickedTargets.has(target?.path)) throw new Error('Speicherort nicht gewählt');
  pickedTargets.delete(target.path);
  fs.writeFileSync(target.path, Buffer.from(bytes));
});

ipcMain.handle('export:save', async (_e, { name, ext, label, bytes }) => {
  const file = await askSavePath(name, ext, label);
  if (!file) return null;
  fs.writeFileSync(file, Buffer.from(bytes));
  return file;
});

ipcMain.handle('export:pdf', async (_e, { name, html }) => {
  const file = await askSavePath(name, 'pdf', 'PDF-Dokument');
  if (!file) return null;
  // Unsichtbares Fenster ohne JavaScript, nur zum Setzen und Drucken des Dokuments
  const pdfWin = new BrowserWindow({ show: false, webPreferences: { javascript: false, sandbox: true, partition: 'pdf-export' } });
  try {
    pdfWin.webContents.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_d, cb) => cb({ cancel: true }));
    await pdfWin.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
    const pdf = await pdfWin.webContents.printToPDF({
      pageSize: 'A4',
      printBackground: true,
      margins: { top: 0.6, bottom: 0.6, left: 0.7, right: 0.7 },
      displayHeaderFooter: true,
      headerTemplate: '<span></span>',
      footerTemplate:
        '<div style="font-size:8px;color:#888;width:100%;text-align:center"><span class="pageNumber"></span> / <span class="totalPages"></span></div>',
    });
    fs.writeFileSync(file, pdf);
    return file;
  } finally {
    pdfWin.destroy();
  }
});

ipcMain.on('export:show', (_e, file) => file && shell.showItemInFolder(file));

// ---------------------------------------------------------------- Medien (Video-Posen)
// Videos liegen als Dateien im Benutzerordner, nicht in daten.json.
const mediaDir = () => path.join(app.getPath('userData'), 'medien');
ipcMain.handle('media:save', (_e, { bytes, ext }) => {
  fs.mkdirSync(mediaDir(), { recursive: true });
  const name = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${String(ext).replace(/[^a-z0-9]/gi, '').toLowerCase() || 'mp4'}`;
  fs.writeFileSync(path.join(mediaDir(), name), Buffer.from(bytes));
  return `app://local/media/${name}`;
});
ipcMain.handle('media:delete', (_e, url) => {
  const name = String(url).split('/media/')[1];
  if (name && !name.includes('..')) fs.rmSync(path.join(mediaDir(), name), { force: true });
});

// ---------------------------------------------------------------- Modell-Speicher
// Die Oberfläche selbst hat keinen Internetzugang (CSP). Sprachmodelle werden über
// app://local/models/hf/<pfad> angefragt; der Hauptprozess liefert sie von der Festplatte
// oder lädt sie einmalig von Hugging Face und legt sie dort ab.
// Sprachmodelle sind keine persönlichen Daten: Beide Ausgaben (lokal/Cloud) teilen sich einen Modellordner,
// damit nichts doppelt heruntergeladen werden muss. Ältere Ordner werden weiter mitbenutzt.
const modelDir = () => path.join(app.getPath('appData'), 'KI-Assistent Modelle');
const legacyModelDirs = () =>
  ['KI-Assistent', 'KI-Assistent Cloud'].map((n) => path.join(app.getPath('appData'), n, 'modelle'));
let offline = false;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.wasm': 'application/wasm',
  '.onnx': 'application/octet-stream',
  '.data': 'application/octet-stream',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
};

// Erlaubt SharedArrayBuffer und damit Mehrkern-Berechnung für Sprachausgabe/-erkennung.
const ISOLATION = { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' };

// Datei mit korrektem Content-Type ausliefern (WebAssembly lädt sonst nicht per Streaming)
async function serveFile(file, req) {
  if (!fs.existsSync(file)) return new Response('Nicht gefunden', { status: 404 });
  const range = req?.headers.get('range');
  if (range) {
    const size = fs.statSync(file).size;
    const [, a, b] = /bytes=(\d*)-(\d*)/.exec(range) ?? [];
    const start = a ? Number(a) : 0;
    const end = b ? Math.min(Number(b), size - 1) : size - 1;
    const stream = fs.createReadStream(file, { start, end });
    return new Response(require('node:stream').Readable.toWeb(stream), {
      status: 206,
      headers: {
        'Content-Range': `bytes ${start}-${end}/${size}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': String(end - start + 1),
        'Content-Type': MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
        ...ISOLATION,
      },
    });
  }
  const res = await net.fetch(pathToFileURL(file).toString());
  const headers = { 'Content-Length': String(fs.statSync(file).size), ...ISOLATION };
  const type = MIME[path.extname(file).toLowerCase()];
  if (type) headers['Content-Type'] = type;
  return new Response(res.body, { status: 200, headers });
}

async function serveModel(rel) {
  const target = path.normalize(path.join(modelDir(), 'hf', rel));
  if (!target.startsWith(path.join(modelDir(), 'hf'))) return new Response('Verboten', { status: 403 });
  if (fs.existsSync(target)) return serveFile(target);
  for (const dir of legacyModelDirs()) {
    const old = path.normalize(path.join(dir, 'hf', rel));
    if (old.startsWith(path.join(dir, 'hf')) && fs.existsSync(old)) return serveFile(old);
  }
  if (offline) return new Response('Offline-Modus: Modell nicht vorhanden', { status: 404 });

  // Über den Netzwerkstapel von Chromium (nutzt System-Proxy und -Zertifikate), mit Wiederholungen,
  // falls Hugging Face kurz nicht erreichbar ist oder überlastet antwortet.
  let upstream = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, 1500 * attempt));
    upstream = await net.fetch(`https://huggingface.co/${rel}`, { redirect: 'follow' }).catch(() => null);
    if (upstream && (upstream.ok || upstream.status < 500)) break;
  }
  if (!upstream) return new Response('Keine Internetverbindung', { status: 503 });
  if (!upstream.ok) return new Response(upstream.statusText, { status: upstream.status });

  // Bei komprimierter Übertragung passt die Längenangabe nicht zu den entpackten Daten
  const len = upstream.headers.get('content-encoding') ? null : upstream.headers.get('content-length');
  const headers = len ? { 'Content-Length': len, ...ISOLATION } : { ...ISOLATION };
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const part = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.part`;
  const out = fs.createWriteStream(part);
  const reader = upstream.body.getReader();
  const body = new ReadableStream({
    async pull(ctrl) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          await new Promise((r) => out.end(r));
          // Unvollständige Downloads nie als fertiges Modell ablegen
          if (len && fs.statSync(part).size !== Number(len)) throw new Error('Download unvollständig');
          fs.renameSync(part, target);
          ctrl.close();
          return;
        }
        out.write(value);
        ctrl.enqueue(value);
      } catch (err) {
        out.destroy();
        fs.rmSync(part, { force: true });
        ctrl.error(err);
      }
    },
    cancel() {
      reader.cancel();
      out.destroy();
      fs.rmSync(part, { force: true });
    },
  });
  return new Response(body, { status: 200, headers });
}

ipcMain.handle('models:info', () => {
  let bytes = 0;
  const walk = (d) => {
    for (const e of fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }) : []) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else bytes += fs.statSync(p).size;
    }
  };
  walk(modelDir());
  return { dir: modelDir(), bytes };
});
ipcMain.on('models:open', () => {
  fs.mkdirSync(modelDir(), { recursive: true });
  shell.openPath(modelDir());
});
ipcMain.on('net:offline', (_e, on) => (offline = !!on));

// ---------------------------------------------------------------- Fenster
let win; // Chat-Fenster
let avatarWin = null; // freischwebende Figur
let quitting = false;
// Chatfenster schließen: 'beenden' = alles aus (auch die freie Figur) | 'weiter' = Figur bleibt, Chat versteckt
let closeMode = 'beenden';
ipcMain.on('app:closeMode', (_e, mode) => (closeMode = mode === 'weiter' ? 'weiter' : 'beenden'));

function createWindow() {
  const data = loadData();
  offline = !!data?.settings?.offline;
  const bounds = data?.window ?? { width: 460, height: 760 };
  win = new BrowserWindow({
    ...bounds,
    minWidth: 340,
    minHeight: 300,
    frame: false,
    backgroundColor: '#14161b',
    alwaysOnTop: data?.settings?.alwaysOnTop ?? false,
    title: APP_NAME,
    show: !SMOKE,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      // Läuft weiter, auch wenn das Chatfenster versteckt ist (Sprachausgabe, Lippenbewegung).
      backgroundThrottling: false,
    },
  });
  if (FREISTELLER) {
    win.setTitle('Video-Freisteller');
    win.setSize(820, 820);
    win.center();
  }
  win.loadURL(`app://local/index.html${FREISTELLER ? '?freisteller=1' : ''}`);

  win.on('close', (e) => {
    patchData({ window: win.getBounds() });
    if (quitting) return;
    // Bei freischwebender Figur: je nach Einstellung nur das Chatfenster verstecken oder alles beenden
    if (avatarWin && !avatarWin.isDestroyed()) {
      e.preventDefault();
      if (closeMode === 'weiter') win.hide();
      else quitCompletely();
    }
  });

  // Zusatzfenster (Figur, Ausgabe) werden von der Oberfläche per window.open geöffnet.
  win.webContents.setWindowOpenHandler(({ url, frameName }) => {
    if (!url.startsWith('app://local/')) {
      if (/^https?:/.test(url)) shell.openExternal(url);
      return { action: 'deny' };
    }
    const saved = loadData() ?? {};
    if (frameName === 'avatar') {
      const b = saved.avatarBounds ?? defaultAvatarBounds();
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          ...b,
          frame: false,
          transparent: true,
          backgroundColor: '#00000000',
          hasShadow: false,
          // Muss "true" sein: Unter Windows ignoriert Electron sonst auch Größenänderungen per setBounds.
          // (Mit der Maus am Rand ziehen geht bei rahmenlosen, transparenten Fenstern ohnehin nicht.)
          resizable: true,
          minWidth: 60,
          minHeight: 100,
          alwaysOnTop: true,
          skipTaskbar: true,
          title: 'Avatar',
          webPreferences: { backgroundThrottling: false },
        },
      };
    }
    if (frameName === 'aktion' || frameName === 'diktat') {
      const wa = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
      const c = screen.getCursorScreenPoint();
      const small = frameName === 'diktat';
      const width = small ? 300 : 480;
      const height = small ? 56 : 420;
      const x = small ? Math.round(wa.x + (wa.width - width) / 2) : Math.min(Math.max(wa.x, c.x - 40), wa.x + wa.width - width);
      const y = small ? wa.y + wa.height - height - 24 : Math.min(Math.max(wa.y, c.y + 16), wa.y + wa.height - height);
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          x, y, width, height,
          frame: !small,
          resizable: !small,
          alwaysOnTop: true,
          skipTaskbar: small,
          minimizable: false,
          maximizable: false,
          focusable: !small,
          autoHideMenuBar: true,
          title: small ? 'Diktat' : 'Text bearbeiten – KI-Assistent',
          backgroundColor: '#14161b',
          webPreferences: { backgroundThrottling: false },
        },
      };
    }
    if (frameName === 'output') {
      const b = saved.outputBounds ?? { width: 720, height: 820 };
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          ...b,
          title: 'Ausgabe',
          backgroundColor: '#14161b',
          autoHideMenuBar: true,
          webPreferences: { backgroundThrottling: false },
        },
      };
    }
    return { action: 'deny' };
  });

  // Links nie in der App öffnen, sondern im Standardbrowser.
  const guard = (wc) => {
    wc.on('will-navigate', (e, url) => {
      if (!url.startsWith('app://local/')) {
        e.preventDefault();
        if (/^https?:/.test(url)) shell.openExternal(url);
      }
    });
  };
  guard(win.webContents);

  win.webContents.on('did-create-window', (child, { frameName }) => {
    child.setMenu(null);
    guard(child.webContents);
    child.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https?:/.test(url)) shell.openExternal(url);
      return { action: 'deny' };
    });
    if (frameName === 'avatar') {
      avatarWin = child;
      avatarIgnoring = true;
      child.setAlwaysOnTop(true, 'floating');
      child.setIgnoreMouseEvents(true, { forward: true });
      const persist = () => !child.isDestroyed() && patchData({ avatarBounds: child.getBounds() });
      child.on('moved', persist);
      child.on('resized', persist);
      child.on('closed', () => {
        avatarWin = null;
        if (!win.isDestroyed() && !win.isVisible()) win.show();
      });
    }
    if (frameName === 'output') {
      child.on('close', () => patchData({ outputBounds: child.getBounds() }));
    }
  });

  if (SMOKE) runSmokeTest();
}

function defaultAvatarBounds() {
  const wa = screen.getPrimaryDisplay().workArea;
  const height = Math.round(wa.height * 0.4);
  const width = Math.round(height * 0.75);
  return { width, height, x: wa.x + wa.width - width - 40, y: wa.y + wa.height - height };
}

// Selbsttest für die Build-Pipeline: startet die Oberfläche, öffnet Figur und Ausgabe und beendet sich.
function runSmokeTest() {
  // beenden: erst den Windows-Helfer (PowerShell) schließen – sonst hält er das Programm auf manchen Windows-Abbildern
  // offen –, zur Sicherheit hart nach 5 s
  const smokeExit = (code) => {
    quitting = true;
    try {
      helper?.kill();
    } catch {}
    setTimeout(() => process.exit(code), 5000).unref?.();
    app.exit(code);
  };
  const fail = (why) => {
    console.error('SMOKE FAIL:', why);
    smokeExit(1);
  };
  setTimeout(() => fail('Zeitüberschreitung'), 420000);
  win.webContents.on('preload-error', (_e, _p, err) => fail(err.message));
  win.webContents.on('did-fail-load', (_e, code, desc) => fail(`${code} ${desc}`));
  win.webContents.on('did-finish-load', async () => {
    try {
      await new Promise((r) => setTimeout(r, 3000));
      const js = (code) => win.webContents.executeJavaScript(code);
      if (!(await js('!!(window.__app && window.__app.avatar.ready)'))) return fail('Oberfläche nicht bereit');
      await js('window.__app.setFloating(true)');
      await new Promise((r) => setTimeout(r, 2500));
      if (!avatarWin) return fail('Avatar-Fenster nicht geöffnet');
      if (!(await js('!!window.__app.floatingReady()'))) return fail('Avatar-Fenster nicht bereit');
      // Größe ändern (wie Mausrad/Eckanfasser) muss das Fenster wirklich vergrößern
      const before = avatarWin.getBounds();
      ipcMain.emit('avatar:resize', null, { factor: 1.25 });
      await new Promise((r) => setTimeout(r, 300));
      const after = avatarWin.getBounds();
      console.log('Avatar-Größe:', JSON.stringify(before), '->', JSON.stringify(after));
      if (after.height <= before.height) return fail('Avatar-Fenster lässt sich nicht vergrößern');
      ipcMain.emit('avatar:setSize', null, { fraction: 0.3 });
      await new Promise((r) => setTimeout(r, 300));
      const sized = avatarWin.getBounds();
      const wa = screen.getDisplayMatching(sized).workArea;
      console.log('Avatar-Größe per Regler (30 %):', JSON.stringify(sized), 'Arbeitsfläche', wa.height);
      if (Math.abs(sized.height - Math.round(wa.height * 0.3)) > 2) return fail('Größen-Regler wirkt nicht');
      await js('window.__app.openOutput()');
      await new Promise((r) => setTimeout(r, 1500));
      if (!(await js('!!window.__app.outputReady()'))) return fail('Ausgabefenster nicht bereit');
      // Modell-Route prüfen: kleine Datei über den Hauptprozess laden
      const cfg = await js(
        "fetch('app://local/models/hf/onnx-community/whisper-tiny/resolve/main/config.json').then(r => r.ok ? r.json() : null).then(j => !!j && j.model_type)",
      );
      console.log('Modell-Route:', cfg);
      if (cfg !== 'whisper') return fail('Modell-Download über app:// fehlgeschlagen');
      // Cloud-SDKs müssen sich im Hauptprozess laden lassen
      console.log('Ausgabe:', EDITION, '| Datenordner:', app.getPath('userData'));
      const uiEdition = await js('window.__app.edition');
      const cloudOptions = await js("document.querySelectorAll('#cProvider option').length");
      console.log('Oberfläche:', uiEdition, '| Anbieter-Auswahl:', cloudOptions);
      if (uiEdition !== EDITION) return fail('Ausgabe in der Oberfläche falsch');
      if (EDITION === 'lokal') {
        if (cloudOptions !== 1) return fail('Lokale Ausgabe zeigt Cloud-Anbieter');
      } else {
        const sdkOk = typeof require('@anthropic-ai/sdk').default === 'function' && typeof require('openai').default === 'function';
        console.log('Cloud-SDKs geladen:', sdkOk);
        if (!sdkOk) return fail('Cloud-SDKs fehlen');
        // Claude-Streaming über den Chromium-Netzwerkweg (Testserver auf diesem Rechner)
        const viaChromium = await smokeCloudStream();
        console.log('Claude-Streaming über Chromium:', JSON.stringify(viaChromium));
        if (viaChromium.text !== 'Hallo Welt' || !viaChromium.aborted) return fail('Cloud-Streaming über Chromium');
      }
      // Büro: Text-Aktionsfenster öffnet sich mit allen Aktionen, Windows-Helfer antwortet
      await js("window.__app.openTextAction({ text: 'Sehr geehrte Damen und Herren, bitte senden Sie mir ein Angebot.' })");
      await new Promise((r) => setTimeout(r, 1500));
      const aktion = BrowserWindow.getAllWindows().find((w) => /aktion\.html/.test(w.webContents.getURL()));
      const buttons = aktion ? await aktion.webContents.executeJavaScript("document.querySelectorAll('.actions button').length") : 0;
      console.log('Text-Aktion: Fenster', !!aktion, '| Aktionen', buttons);
      if (!aktion || buttons < 5) return fail('Text-Aktionsfenster');
      aktion.close();
      if (process.platform === 'win32') {
        // der erste Aufruf übersetzt den Helfer erst – auf langsamen Rechnern einmal nachfragen
        let st = Number(await helperCmd('STATE'));
        if (!(st >= 1)) st = Number(await helperCmd('STATE'));
        const fg = await helperCmd('FG');
        console.log('Windows-Helfer: Zustand', st, '| Vordergrundfenster', fg);
        if (!(st >= 1) || !fg) return fail('Windows-Helfer antwortet nicht');
        // die Prozess-Suche ist beim ersten Mal langsam (neue Windows-Abbilder) – einmal nachfragen
        let cl = await helperCmd('CLAUDE');
        if (cl === null) cl = await helperCmd('CLAUDE');
        console.log('Claude-Fenster gesucht:', cl);
        if (cl === null) return fail('Windows-Helfer: Claude-Suche');
      }
      // An Claude übergeben: Knopf nur in der Cloud-Ausgabe, Sprachbefehl erkannt (auch falsch geschrieben), sonst normal
      const handoff = await js(`(() => {
        const re = window.__app.claudeRe;
        return {
          on: window.__app.claudeHandoff,
          btn: !document.getElementById('btnClaude').hidden,
          a: ('An Claude: Fass die PDFs zusammen'.match(re) || [])[1],
          b: ('Schick das an Cloud, mach mir eine Tabelle'.match(re) || [])[1],
          no: !!'Was kostet ein Cloud-Speicher?'.match(re) || !!'Wer ist Claude Monet?'.match(re),
        };
      })()`);
      console.log('An Claude übergeben:', JSON.stringify(handoff));
      const wantOn = EDITION !== 'lokal';
      if (handoff.on !== wantOn || handoff.btn !== wantOn) return fail('An Claude übergeben: Knopf/Ausgabe');
      if (handoff.a !== 'Fass die PDFs zusammen' || handoff.b !== 'mach mir eine Tabelle' || handoff.no) return fail('An Claude übergeben: Sprachbefehl');
      // Firmenwissen in der echten App: PDF über pdf.js lesen (Datei liegt im Programm)
      const kbPdf = await js(`(async () => {
        const base = new URL('wasm/pdf/', location.href).href;
        const ok = await fetch(base + 'pdf.min.js').then((r) => r.ok);
        return { ok, area: window.__app.area };
      })()`);
      console.log('Firmenwissen (pdf.js im Paket):', JSON.stringify(kbPdf));
      if (!kbPdf.ok) return fail('pdf.js fehlt im Programm');
      // Sprachkette in der echten App: Piper spricht, Whisper erkennt
      const speech = await js('window.__app.selfTest()');
      console.log('Sprach-Selbsttest:', JSON.stringify(speech));
      if (!speech.ok) return fail('Sprachkette: ' + (speech.error || speech.heard));
      // Knöpfe an der freien Figur: Live an/aus schaltet wirklich um (und wieder zurück) – erst nach dem
      // Sprach-Selbsttest, weil „Live an“ die Spracherkennung vorlädt und den Test sonst ausbremst
      const live0 = await js('!!window.__app.state.settings.handsFree');
      const hasCtl = await avatarWin.webContents.executeJavaScript("!!document.getElementById('ctlLive') && !!document.getElementById('ctlStop')");
      await avatarWin.webContents.executeJavaScript("document.getElementById('ctlLive').click()");
      await new Promise((r) => setTimeout(r, 400));
      const live1 = await js('!!window.__app.state.settings.handsFree');
      await avatarWin.webContents.executeJavaScript("document.getElementById('ctlLive').click()");
      await new Promise((r) => setTimeout(r, 400));
      console.log('Figur-Knöpfe:', hasCtl, '| Live', live0, '->', live1);
      if (!hasCtl || live1 === live0) return fail('Knöpfe an der freien Figur');
      // Automatischer Abgleich: Dienst einschalten und einmal so abgleichen, wie es das Handy tut (übers Netz, mit Schlüssel)
      await js("(() => { const c = document.getElementById('syncAuto'); c.checked = true; c.dispatchEvent(new Event('change')); })()");
      for (let i = 0; i < 30 && !autoServer; i++) await new Promise((r) => setTimeout(r, 200));
      const token = await js('window.__app.state.settings.syncToken');
      const base = `http://127.0.0.1:${AUTO_PORT}`;
      const denied = (await fetch(`${base}/info`, { headers: { 'x-ki-token': 'falsch' } })).status;
      const phone = await js('window.__app.syncSnapshot()');
      const pid = await js('window.__app.persona().id');
      phone.history[pid] = [...(phone.history[pid] ?? []), { id: 'vomhandy1', role: 'user', content: 'Frage vom Handy', t: Date.now() }];
      phone.personas.push({ id: 'handylina', name: 'Handy-Lina', prompt: 'Du bist Lina.', language: 'de', style: 'gespraech', avatarStamp: 0, memory: [{ id: 'hm1', text: 'Jens trinkt Tee.', created: 1 }], selbst: [] });
      const r = await fetch(`${base}/abgleich`, { method: 'POST', headers: { 'x-ki-token': token, 'content-type': 'application/json' }, body: JSON.stringify({ area: AREA, stand: phone }) });
      const back = r.ok ? await r.json() : { error: `${r.status} ${await r.text()}` };
      const pcSide = await js("(() => { const a = window.__app; const l = a.state.personas.find((p) => p.name === 'Handy-Lina'); return { lina: !!l, mem: l?.memory?.length, fig: l?.avatarStamp, msg: a.history().some((m) => m.id === 'vomhandy1') }; })()");
      console.log('Automatischer Abgleich:', denied, JSON.stringify(pcSide), back.error ?? `${back.stand?.personas?.length} Personas zurück`);
      await js("(() => { const c = document.getElementById('syncAuto'); c.checked = false; c.dispatchEvent(new Event('change')); })()");
      if (denied !== 403 || back.error || !pcSide.lina || pcSide.mem !== 1 || pcSide.fig !== -1 || !pcSide.msg || !back.stand?.personas?.some((p) => p.name === 'Handy-Lina'))
        return fail('Automatischer Abgleich');
      console.log('SMOKE OK');
      smokeExit(0);
    } catch (err) {
      fail(err.message);
    }
  });
}

app.whenReady().then(() => {
  protocol.handle('app', (req) => {
    const { pathname } = new URL(req.url);
    const rel = decodeURIComponent(pathname);
    if (rel.startsWith('/models/hf/')) return serveModel(rel.slice('/models/hf/'.length));
    if (rel.startsWith('/media/')) {
      const file = path.normalize(path.join(mediaDir(), rel.slice('/media/'.length)));
      if (!file.startsWith(mediaDir())) return new Response('Verboten', { status: 403 });
      return serveFile(file, req);
    }
    const file = path.normalize(path.join(DIST, rel));
    if (!file.startsWith(DIST)) return new Response('Verboten', { status: 403 });
    return serveFile(file);
  });

  // Mikrofon erlauben (nur für die eigene App-Oberfläche).
  session.defaultSession.setPermissionRequestHandler((wc, permission, cb) => {
    cb(['media', 'audioCapture'].includes(permission));
  });

  createWindow();
  // Video-Freisteller: nur das Fenster – keine Tastenkürzel, keine Helfer
  if (FREISTELLER) return;
  // Freisteller ohne Assistent starten: Eintrag im Startmenü-Kontextmenü (Rechtsklick aufs Symbol) und einmalig eine
  // Verknüpfung auf dem Desktop
  if (process.platform === 'win32' && !SMOKE) {
    try {
      app.setUserTasks([
        { program: process.execPath, arguments: '--freisteller', iconPath: process.execPath, iconIndex: 0, title: 'Video-Freisteller', description: 'Videos freistellen, ohne den Assistenten zu starten' },
      ]);
      const lnk = path.join(app.getPath('desktop'), `${APP_NAME} – Video-Freisteller.lnk`);
      const flag = path.join(app.getPath('userData'), 'freisteller-verknuepfung');
      if (!fs.existsSync(flag)) {
        shell.writeShortcutLink(lnk, 'create', { target: process.execPath, args: '--freisteller', description: 'Videos freistellen, ohne den Assistenten zu starten', icon: process.execPath, iconIndex: 0 });
        fs.writeFileSync(flag, String(Date.now()));
      }
    } catch (e) {
      console.warn('Freisteller-Verknüpfung', e);
    }
  }
  // Windows-Helfer für Strg+Alt+K / Diktat schon vorwärmen, damit der erste Aufruf sofort klappt
  if (process.platform === 'win32') setTimeout(() => helperCmd('STATE').catch(() => {}), 4000);

  // Systemweites Tastenkürzel zum Sprechen – auch wenn das Fenster nicht im Vordergrund ist.
  globalShortcut.register('Control+Alt+Space', () => win?.webContents.send('cmd', 'mic'));
  // Live-Gespräch an/aus und Sprachausgabe stoppen – auch aus anderen Apps heraus
  for (const [keys, cmd] of [['Control+Alt+L', 'live'], ['Control+Alt+S', 'stop']]) {
    try {
      globalShortcut.register(keys, () => win?.webContents.send('cmd', cmd));
    } catch (e) {
      console.warn('Tastenkürzel', keys, e);
    }
  }
  // Büro: markierten Text bearbeiten (Strg+Alt+K) und Diktat in die aktive App (Strg+Alt+D)
  globalShortcut.register('Control+Alt+K', async () => {
    const sel = await grabSelection();
    win?.webContents.send('cmd', 'textaction', { ...sel, cursor: screen.getCursorScreenPoint() });
  });
  globalShortcut.register('Control+Alt+D', async () => {
    const hwnd = await helperCmd('FG');
    win?.webContents.send('cmd', 'dictate', { hwnd });
  });
});

app.on('before-quit', () => (quitting = true));
app.on('will-quit', () => globalShortcut.unregisterAll());
app.on('window-all-closed', () => app.quit());

ipcMain.on('win:minimize', () => win?.minimize());
// Nur-Figur-Ansicht: Chatfenster bildschirmfüllend (Esc bzw. ✕ zurück)
ipcMain.on('win:fullscreen', (_e, on) => win && !win.isDestroyed() && win.setFullScreen(!!on));
ipcMain.on('win:close', () => win?.close());
ipcMain.on('win:show', () => {
  win?.show();
  win?.focus();
});
ipcMain.on('win:alwaysOnTop', (_e, on) => win?.setAlwaysOnTop(!!on));
// Komplett beenden: alle Fenster schließen, laufende Anfragen abbrechen, Prozess sicher beenden
// (danach ist nichts mehr im Task-Manager – auch nicht, wenn ein Fenster hängt).
function quitCompletely() {
  quitting = true;
  for (const ctrl of running.values()) ctrl.abort();
  for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.destroy();
  app.quit();
  setTimeout(() => app.exit(0), 3000).unref();
}
ipcMain.on('app:quit', quitCompletely);

// ---------------------------------------------------------------- Freischwebende Figur
let drag = null;

let avatarIgnoring = true;
ipcMain.on('avatar:ignoreMouse', (_e, ignore) => {
  if (avatarWin && !avatarWin.isDestroyed() && !drag && avatarIgnoring !== !!ignore) {
    avatarIgnoring = !!ignore;
    avatarWin.setIgnoreMouseEvents(avatarIgnoring, { forward: true });
  }
});

// Mausposition selbst abfragen: Das Weiterreichen der Mausbewegung an durchklickbare Fenster
// ("forward") funktioniert nicht auf allen Windows-Rechnern. Die Oberfläche prüft, ob die Maus
// über der Figur ist, und schaltet das Durchklicken dann aus.
setInterval(() => {
  if (!avatarWin || avatarWin.isDestroyed() || !avatarWin.isVisible() || drag || !win || win.isDestroyed()) return;
  const c = screen.getCursorScreenPoint();
  const b = avatarWin.getBounds();
  const inside = c.x >= b.x && c.y >= b.y && c.x < b.x + b.width && c.y < b.y + b.height;
  if (!inside && avatarIgnoring) return;
  win.webContents.send('avatar:cursor', { inside, x: c.x - b.x, y: c.y - b.y });
}, 60);

ipcMain.on('avatar:dragStart', () => {
  if (!avatarWin) return;
  stopDrag();
  const cursor = screen.getCursorScreenPoint();
  const b = avatarWin.getBounds();
  // Größe festhalten: Beim Wechsel auf einen Bildschirm mit anderer Skalierung ändert Windows sonst die Größe
  // bzw. setPosition „klebt“ am Bildschirmrand. Darum immer die kompletten Maße setzen.
  drag = { dx: cursor.x - b.x, dy: cursor.y - b.y, width: b.width, height: b.height, last: null, started: Date.now() };
  avatarWin.setIgnoreMouseEvents(false);
  avatarIgnoring = false;
  drag.timer = setInterval(() => {
    if (!avatarWin || avatarWin.isDestroyed()) return stopDrag();
    // Sicherheitsnetz, falls das Loslassen der Maus nicht ankommt
    if (Date.now() - drag.started > 60000) return stopDrag();
    const c = screen.getCursorScreenPoint();
    const key = `${c.x},${c.y}`;
    if (key === drag.last) return;
    drag.last = key;
    const target = { x: Math.round(c.x - drag.dx), y: Math.round(c.y - drag.dy), width: drag.width, height: drag.height };
    avatarWin.setBounds(target);
    const now = avatarWin.getBounds();
    if (now.width !== target.width || now.height !== target.height) avatarWin.setBounds(target);
  }, 16);
});

function stopDrag() {
  if (!drag) return;
  clearInterval(drag.timer);
  drag = null;
  if (avatarWin && !avatarWin.isDestroyed()) patchData({ avatarBounds: avatarWin.getBounds() });
}
ipcMain.on('avatar:dragEnd', stopDrag);

// Größe ändern; unten mittig verankert, damit die Figur "stehen" bleibt.
ipcMain.on('avatar:resize', (_e, { factor, aspect }) => {
  if (!avatarWin) return;
  const b = avatarWin.getBounds();
  const wa = screen.getDisplayMatching(b).workArea;
  const ratio = aspect || b.width / b.height;
  const height = Math.round(Math.max(120, Math.min(wa.height, b.height * (factor ?? 1))));
  const width = Math.round(height * ratio);
  avatarWin.setBounds({
    x: Math.round(b.x + b.width / 2 - width / 2),
    y: b.y + b.height - height,
    width,
    height,
  });
  patchData({ avatarBounds: avatarWin.getBounds() });
});

// Größe über einen Eckanfasser ziehen: gegenüberliegende Ecke bleibt fest, Seitenverhältnis bleibt.
ipcMain.on('avatar:resizeStart', (_e, { corner, aspect }) => {
  if (!avatarWin) return;
  stopDrag();
  const b = avatarWin.getBounds();
  const ratio = aspect || b.width / b.height;
  const ax = corner.includes('w') ? b.x + b.width : b.x;
  const ay = corner.includes('n') ? b.y + b.height : b.y;
  avatarWin.setIgnoreMouseEvents(false);
  avatarIgnoring = false;
  drag = {
    timer: setInterval(() => {
      if (!avatarWin || avatarWin.isDestroyed()) return stopDrag();
      const c = screen.getCursorScreenPoint();
      const wa = screen.getDisplayNearestPoint(c).workArea;
      let height = Math.max(Math.abs(c.y - ay), Math.abs(c.x - ax) / ratio);
      height = Math.max(120, Math.min(wa.height, height));
      const width = height * ratio;
      avatarWin.setBounds({
        x: Math.round(corner.includes('w') ? ax - width : ax),
        y: Math.round(corner.includes('n') ? ay - height : ay),
        width: Math.round(width),
        height: Math.round(height),
      });
    }, 16),
  };
});

// Größe direkt setzen (Regler in den Einstellungen): Anteil an der Bildschirmhöhe, unten mittig verankert
ipcMain.on('avatar:setSize', (_e, { fraction, aspect }) => {
  if (!avatarWin) return;
  const b = avatarWin.getBounds();
  const wa = screen.getDisplayMatching(b).workArea;
  const height = Math.round(Math.max(120, Math.min(wa.height, wa.height * fraction)));
  const width = Math.round(height * (aspect || b.width / b.height));
  avatarWin.setBounds({
    x: Math.round(Math.min(Math.max(wa.x, b.x + b.width / 2 - width / 2), wa.x + wa.width - width)),
    y: Math.round(Math.min(Math.max(wa.y, b.y + b.height - height), wa.y + wa.height - height)),
    width,
    height,
  });
  patchData({ avatarBounds: avatarWin.getBounds() });
});

// Figur auf einen anderen Bildschirm setzen (unten rechts, gleiche Größe)
function moveAvatarToDisplay(display) {
  if (!avatarWin || avatarWin.isDestroyed()) return;
  const { width, height } = avatarWin.getBounds();
  const wa = display.workArea;
  const h = Math.min(height, wa.height);
  const w = Math.round((width * h) / height);
  const target = { x: wa.x + wa.width - w - 40, y: wa.y + wa.height - h, width: w, height: h };
  avatarWin.setBounds(target);
  avatarWin.setBounds(target);
  patchData({ avatarBounds: avatarWin.getBounds() });
}

ipcMain.on('avatar:menu', (_e, { listening }) => {
  const send = (cmd) => () => win?.webContents.send('cmd', cmd);
  const displays = screen.getAllDisplays().sort((a, b) => a.bounds.x - b.bounds.x || a.bounds.y - b.bounds.y);
  const current = avatarWin ? screen.getDisplayMatching(avatarWin.getBounds()).id : null;
  const screenMenu =
    displays.length > 1
      ? [
          {
            label: 'Auf Bildschirm verschieben',
            submenu: displays.map((d, i) => ({
              label: `Bildschirm ${i + 1}${i === 0 ? ' (links)' : i === displays.length - 1 ? ' (rechts)' : ''}${d.id === current ? ' – hier' : ''}`,
              enabled: d.id !== current,
              click: () => moveAvatarToDisplay(d),
            })),
          },
        ]
      : [];
  Menu.buildFromTemplate([
    { label: listening ? 'Zuhören beenden' : 'Zuhören (Doppelklick)', accelerator: 'Control+Alt+Space', click: send('mic') },
    { label: 'Live-Gespräch an/aus', accelerator: 'Control+Alt+L', click: send('live') },
    { label: 'Sprachausgabe stoppen', accelerator: 'Control+Alt+S', click: send('stop') },
    { label: 'Chat öffnen', click: () => (win.show(), win.focus()) },
    { label: 'Ausgabefenster', click: send('output') },
    ...screenMenu,
    { label: 'Neuer Chat', click: send('newchat') },
    { type: 'separator' },
    { label: 'Größer', click: () => ipcMain.emit('avatar:resize', null, { factor: 1.15 }) },
    { label: 'Kleiner', click: () => ipcMain.emit('avatar:resize', null, { factor: 1 / 1.15 }) },
    { label: 'Zurück ins Chatfenster', click: send('dock') },
    { type: 'separator' },
    { label: 'KI-Assistent komplett beenden', click: quitCompletely },
  ]).popup({ window: avatarWin ?? win });
});

// ---------------------------------------------------------------- Lokaler Sprach-Server (Chatterbox)
// Ausdrucksstarke Stimmen auf der Grafikkarte: https://github.com/devnen/Chatterbox-TTS-Server
const ttsUrl = (base, p) => base.replace(/\/+$/, '') + p;

async function ttsJson(base, p, init = {}) {
  const res = await fetch(ttsUrl(base, p), { signal: AbortSignal.timeout(init.timeout ?? 5000), ...init });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  if (!res.ok) throw new Error(json?.detail ?? json?.message ?? `Sprach-Server antwortet mit ${res.status}`);
  return json;
}

ipcMain.handle('tts:server:info', async (_e, base) => {
  const references = await ttsJson(base, '/get_reference_files'); // wirft, wenn der Server nicht läuft
  const predefined = await ttsJson(base, '/get_predefined_voices').catch(() => []);
  const model = await ttsJson(base, '/api/model-info').catch(() => null);
  return { references, predefined, model };
});

ipcMain.handle('tts:server:speak', async (_e, { base, body }) => {
  const res = await fetch(ttsUrl(base, '/tts'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(180000),
  });
  if (!res.ok) throw new Error(`Sprach-Server: ${res.status} ${(await res.text()).slice(0, 200)}`);
  return new Uint8Array(await res.arrayBuffer());
});

ipcMain.handle('tts:server:upload', async (_e, { base, name, bytes }) => {
  const form = new FormData();
  form.append('files', new Blob([bytes], { type: /\.mp3$/i.test(name) ? 'audio/mpeg' : 'audio/wav' }), name);
  return ttsJson(base, '/upload_reference', { method: 'POST', body: form, timeout: 60000 });
});

// Auf das mehrsprachige Modell (u. a. Deutsch) umstellen und neu laden
ipcMain.handle('tts:server:multilingual', async (_e, base) => {
  await ttsJson(base, '/save_settings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: { repo_id: 'chatterbox-multilingual' } }),
  });
  return ttsJson(base, '/restart_server', { method: 'POST', timeout: 600000 });
});

// Ordner mit den Einrichtungs-Skripten öffnen
ipcMain.on('tts:server:scripts', () => {
  const dir = app.isPackaged ? path.join(process.resourcesPath, 'tts-server') : path.join(__dirname, 'tts-server');
  shell.openPath(dir);
});

// ---------------------------------------------------------------- LM-Studio-Presets
// Der Systemprompt aus dem LM-Studio-Chat gilt nicht automatisch für Anfragen über die API.
// Deshalb lesen wir die gespeicherten Presets ein, damit sie in eine Persona übernommen werden können.
function lmStudioDirs() {
  const home = os.homedir();
  return [
    { dir: path.join(home, '.lmstudio', 'config-presets'), source: 'Preset' },
    { dir: path.join(home, '.lmstudio', 'hub', 'presets'), source: 'Preset' },
    { dir: path.join(home, '.cache', 'lm-studio', 'config-presets'), source: 'Preset' },
    { dir: path.join(home, '.lmstudio', 'conversations'), source: 'Chat' },
    { dir: path.join(home, '.cache', 'lm-studio', 'conversations'), source: 'Chat' },
  ];
}

function findJsonFiles(dir, depth = 0, out = []) {
  if (depth > 4 || !fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) findJsonFiles(p, depth + 1, out);
    else if (/\.json$/i.test(e.name)) out.push(p);
  }
  return out;
}

function parsePromptFile(file, source) {
  try {
    const json = JSON.parse(fs.readFileSync(file, 'utf8'));
    let systemPrompt = null;
    let temperature = null;
    // Felder können in verschiedenen Formaten und verschachtelt vorkommen:
    //  - { key: "llm.prediction.systemPrompt", value: "…" } (Presets ab LM Studio 0.3)
    //  - { systemPrompt: "…" } (Chats)
    //  - { inference_params: { pre_prompt, temp } } (LM Studio 0.2)
    const walk = (node, depth = 0) => {
      if (!node || typeof node !== 'object' || depth > 12) return;
      if (Array.isArray(node)) return node.forEach((n) => walk(n, depth + 1));
      if (typeof node.key === 'string' && 'value' in node) {
        if (node.key.endsWith('systemPrompt') && typeof node.value === 'string') systemPrompt ||= node.value;
        if (node.key.endsWith('temperature') && typeof node.value === 'number') temperature ??= node.value;
      }
      if (typeof node.systemPrompt === 'string') systemPrompt ||= node.systemPrompt;
      if (typeof node.pre_prompt === 'string') systemPrompt ||= node.pre_prompt;
      if (typeof node.temp === 'number') temperature ??= node.temp;
      for (const [k, v] of Object.entries(node)) if (k !== 'messages') walk(v, depth + 1);
    };
    walk(json);
    if (!systemPrompt?.trim()) return null;
    const name = (json.name || path.basename(file).replace(/(\.preset|\.conversation)?\.json$/i, '')).toString();
    return { name, systemPrompt: systemPrompt.trim(), temperature, source, mtime: fs.statSync(file).mtimeMs };
  } catch {
    return null;
  }
}

ipcMain.handle('lmstudio:prompts', () => {
  const all = lmStudioDirs()
    .flatMap(({ dir, source }) => findJsonFiles(dir).map((f) => parsePromptFile(f, source)))
    .filter(Boolean)
    .sort((a, b) => b.mtime - a.mtime);
  // gleiche Prompts nur einmal anzeigen (neuester Eintrag gewinnt)
  const seen = new Set();
  return all.filter((p) => !seen.has(p.systemPrompt) && seen.add(p.systemPrompt));
});

// ---------------------------------------------------------------- API-Schlüssel (Cloud-Anbieter)
// Schlüssel werden mit der Verschlüsselung des Betriebssystems (Windows: DPAPI) gespeichert und
// verlassen den Hauptprozess nie – die Oberfläche erfährt nur, ob einer hinterlegt ist.
const keyFile = () => path.join(areaDir(), 'schluessel.json');

function readKeyFile() {
  try {
    return JSON.parse(fs.readFileSync(keyFile(), 'utf8'));
  } catch {
    return {};
  }
}

function getKey(provider) {
  const raw = readKeyFile()[provider];
  if (!raw) return null;
  try {
    const buf = Buffer.from(raw.data, 'base64');
    return raw.encrypted ? safeStorage.decryptString(buf) : buf.toString('utf8');
  } catch {
    return null;
  }
}

/** Wert verschlüsselt speichern (leer = löschen). */
function writeKey(name, value) {
  const all = readKeyFile();
  const clean = String(value ?? '').trim();
  if (!clean) delete all[name];
  else {
    const encrypted = safeStorage.isEncryptionAvailable();
    all[name] = { encrypted, data: (encrypted ? safeStorage.encryptString(clean) : Buffer.from(clean, 'utf8')).toString('base64') };
  }
  fs.mkdirSync(path.dirname(keyFile()), { recursive: true });
  fs.writeFileSync(keyFile(), JSON.stringify(all));
}

ipcMain.handle('keys:status', () => {
  const k = readKeyFile();
  return { anthropic: !!k.anthropic, openai: !!k.openai, encrypted: safeStorage.isEncryptionAvailable() };
});

ipcMain.handle('keys:set', (_e, { provider, key }) => {
  if (EDITION === 'lokal') throw new Error('Diese Ausgabe nutzt keine Cloud-Anbieter.');
  if (!['anthropic', 'openai'].includes(provider)) throw new Error('Unbekannter Anbieter');
  const all = readKeyFile();
  const clean = String(key ?? '').trim();
  if (!clean) delete all[provider];
  else {
    const encrypted = safeStorage.isEncryptionAvailable();
    all[provider] = {
      encrypted,
      data: (encrypted ? safeStorage.encryptString(clean) : Buffer.from(clean, 'utf8')).toString('base64'),
    };
  }
  fs.mkdirSync(path.dirname(keyFile()), { recursive: true });
  fs.writeFileSync(keyFile(), JSON.stringify(all));
});

// Cloud-Anfragen über den Netzwerkstapel von Chromium: Er nutzt Zertifikate und Proxy von Windows (wie Edge
// oder Chrome). Virenscanner mit HTTPS-Prüfung oder Firmen-Proxys lassen die Node-eigenen Verbindungen sonst
// scheitern – die App meldet dann „keine Verbindung“, obwohl das Internet funktioniert.
// Anfragen, die Chromium nicht abbilden kann (z. B. manche Datei-Uploads), laufen ersatzweise über Node.
async function systemFetch(url, init = {}) {
  try {
    return await net.fetch(typeof url === 'string' ? url : (url?.url ?? String(url)), init);
  } catch (err) {
    if (init.signal?.aborted || err?.name === 'AbortError') throw err;
    try {
      return await fetch(url, init);
    } catch {
      throw err;
    }
  }
}
const CLOUD_OPTS = { fetch: systemFetch, maxRetries: 3 };

/** Für den Selbsttest: Claude-Antwort von einem lokalen Testserver streamen und einen Abbruch prüfen. */
async function smokeCloudStream() {
  const http = require('node:http');
  const events = [
    { type: 'message_start', message: { id: 'm', type: 'message', role: 'assistant', model: 'x', content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hallo ' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Welt' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } },
    { type: 'message_stop' },
  ];
  const server = http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    if (req.headers['x-hang']) return; // hängt, bis abgebrochen wird
    for (const e of events) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
    res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const Anthropic = require('@anthropic-ai/sdk').default;
  const baseURL = `http://127.0.0.1:${server.address().port}`;
  try {
    let text = '';
    const client = new Anthropic({ ...CLOUD_OPTS, apiKey: 'test', baseURL });
    await chatAnthropic(client, { model: 'claude-haiku-5-5', messages: [{ role: 'user', content: 'x' }] }, (t, p) => t === 'delta' && (text += p));
    const ctrl = new AbortController();
    const hanging = new Anthropic({ ...CLOUD_OPTS, apiKey: 'test', baseURL, defaultHeaders: { 'x-hang': '1' }, maxRetries: 0 });
    setTimeout(() => ctrl.abort(), 500);
    let aborted = false;
    await chatAnthropic(hanging, { model: 'claude-haiku-5-5', messages: [{ role: 'user', content: 'x' }] }, () => {}, ctrl.signal).catch(() => (aborted = ctrl.signal.aborted));
    return { text, aborted };
  } catch (err) {
    return { error: String(err?.message ?? err) };
  } finally {
    server.close();
  }
}

function anthropicClient() {
  const Anthropic = require('@anthropic-ai/sdk').default;
  const key = getKey('anthropic');
  // Ohne hinterlegten Schlüssel liest das SDK ANTHROPIC_API_KEY aus der Umgebung
  return { Anthropic, client: new Anthropic({ ...CLOUD_OPTS, ...(key ? { apiKey: key } : {}) }) };
}

function openaiClient() {
  const OpenAI = require('openai').default;
  const key = getKey('openai');
  return { OpenAI, client: new OpenAI({ ...CLOUD_OPTS, ...(key ? { apiKey: key } : {}) }) };
}

function cloudBlocked(provider) {
  if (provider === 'lmstudio') return null;
  if (EDITION === 'lokal') return 'Diese Ausgabe arbeitet ausschließlich lokal – Cloud-Anbieter sind nicht enthalten.';
  return offline ? 'Offline-Modus ist aktiv – Cloud-Anbieter sind gesperrt (⚙ → Verbindung).' : null;
}

ipcMain.handle('openai:models', async () => {
  if (cloudBlocked('openai')) throw new Error(cloudBlocked('openai'));
  const { client } = openaiClient();
  const ids = [];
  for await (const m of client.models.list()) ids.push(m.id);
  return ids
    .filter((id) => /^(gpt|o\d|chatgpt)/i.test(id) && !/(audio|tts|realtime|image|transcribe|search|embedding|instruct)/i.test(id))
    .sort();
});

// Alle Claude-Modelle, die das eigene Anthropic-Konto nutzen darf (auch neuere als die fest eingetragenen)
ipcMain.handle('anthropic:models', async () => {
  if (cloudBlocked('anthropic')) throw new Error(cloudBlocked('anthropic'));
  const { client } = anthropicClient();
  const out = [];
  for await (const m of client.models.list()) out.push({ id: m.id, name: m.display_name ?? m.id });
  return out.filter((m) => /^claude-/.test(m.id));
});

// Alle Sprachausgabe-Modelle des eigenen OpenAI-Kontos (auch neuere/größere als die bekannten)
ipcMain.handle('openai:ttsModels', async () => {
  if (cloudBlocked('openai')) throw new Error(cloudBlocked('openai'));
  const { client } = openaiClient();
  const ids = [];
  for await (const m of client.models.list()) ids.push(m.id);
  return ids.filter((id) => /tts/i.test(id) && !/transcribe/i.test(id)).sort();
});

// Cloud-Stimme (OpenAI): ausdrucksstarke Sprachausgabe ohne eigene Grafikkarte
ipcMain.handle('tts:cloud:speak', async (_e, { text, voice, model, instructions, speed }) => {
  const blocked = cloudBlocked('openai');
  if (blocked) throw new Error(blocked);
  try {
    const { client } = openaiClient();
    // Die klassischen Modelle (tts-1, tts-1-hd) kennen keinen Sprechstil und nicht alle neuen Stimmen
    const classic = /^tts-1/.test(model || '');
    const classicVoices = ['alloy', 'ash', 'coral', 'echo', 'fable', 'onyx', 'nova', 'sage', 'shimmer'];
    const res = await client.audio.speech.create({
      model: model || 'gpt-4o-mini-tts',
      voice: classic && !classicVoices.includes(voice) ? 'nova' : voice || 'nova',
      input: text,
      ...(instructions && !classic ? { instructions } : {}),
      ...(speed && speed !== 1 ? { speed } : {}),
      response_format: 'wav',
    });
    return new Uint8Array(await res.arrayBuffer());
  } catch (err) {
    throw new Error(friendlyCloudError(err, 'OpenAI-Stimme', require('openai').default));
  }
});

// Spracherkennung in der Cloud (OpenAI): schnell auch auf schwächeren PCs; nur in der Cloud-Ausgabe
ipcMain.handle('stt:cloud', async (_e, { audio, language, model, prompt, withConfidence }) => {
  const blocked = cloudBlocked('openai');
  if (blocked) throw new Error(blocked);
  try {
    const { client } = openaiClient();
    const { toFile } = require('openai');
    return await transcribeOpenAI(client, toFile, audio instanceof Float32Array ? audio : Float32Array.from(audio), { language, model, prompt, withConfidence });
  } catch (err) {
    throw new Error(friendlyCloudError(err, 'Cloud-Spracherkennung', require('openai').default));
  }
});

// ---------------------------------------------------------------- Google Kalender und Aufgaben (nur Cloud-Ausgabe)
// Anmeldung im Standardbrowser; Google leitet danach an http://127.0.0.1:<Port> zurück, wo die App kurz lauscht.
// Das Token liegt verschlüsselt (Windows) in schluessel.json und verlässt den Hauptprozess nie.
const googleLib = require('./google.js');
const google = googleLib.createGoogle({
  http: async ({ method, url, headers, body }) => {
    const res = await systemFetch(url, { method, headers, body });
    const text = await res.text();
    let data = text;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {}
    return { status: res.status, data };
  },
  load: async () => {
    const raw = getKey('google');
    try {
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  },
  save: async (t) => writeKey('google', t ? JSON.stringify(t) : ''),
});

ipcMain.handle('google:upcoming', async (_e, { timeZone: tz = 'Europe/Berlin', hours = 48 } = {}) => {
  if (EDITION === 'lokal' || !(await google.status()).connected) return null;
  const local = (d) => d.toLocaleString('sv-SE', { timeZone: tz }).replace(' ', 'T').slice(0, 16);
  const now = new Date();
  const until = new Date(+now + hours * 3600e3);
  const ev = await googleLib.runTool(google, 'kalender_termine_lesen', { von: local(now), bis: local(until) }, { timeZone: tz });
  const ta = await googleLib.runTool(google, 'aufgaben_lesen', {}, { timeZone: tz });
  const last = local(until).slice(0, 10);
  return { termine: ev.termine, aufgaben: (ta.aufgaben ?? []).filter((t) => t.faellig && t.faellig <= last) };
});
ipcMain.handle('google:status', () => (EDITION === 'lokal' ? { connected: false, blocked: true } : google.status()));
ipcMain.handle('google:disconnect', () => google.disconnect());
ipcMain.handle('google:connect', async (_e, { clientId, clientSecret }) => {
  if (EDITION === 'lokal') throw new Error('Diese Ausgabe arbeitet ausschließlich lokal.');
  if (!String(clientId || '').includes('.apps.googleusercontent.com')) throw new Error('Bitte die Client-ID aus der Google Cloud Console eintragen.');
  const http = require('node:http');
  const { verifier, challenge, state } = await googleLib.pkce();
  // kurz auf 127.0.0.1 lauschen, bis Google mit dem Anmeldecode zurückleitet
  const result = await new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (!u.searchParams.has('code') && !u.searchParams.has('error')) {
        res.writeHead(404);
        return res.end();
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<meta charset="utf-8"><body style="font:16px sans-serif;padding:40px">✔ Fertig – du kannst dieses Fenster schließen und zum KI-Assistenten zurückkehren.</body>');
      server.close();
      clearTimeout(timer);
      if (u.searchParams.get('state') !== state) return reject(new Error('Anmeldung abgebrochen (ungültige Antwort).'));
      if (u.searchParams.get('error')) return reject(new Error(`Google: ${u.searchParams.get('error')}`));
      resolve({ code: u.searchParams.get('code'), redirectUri: `http://127.0.0.1:${server.address()?.port ?? port}` });
    });
    let port = 0;
    const timer = setTimeout(() => {
      server.close();
      reject(new Error('Keine Anmeldung innerhalb von 5 Minuten.'));
    }, 5 * 60 * 1000);
    server.listen(0, '127.0.0.1', () => {
      port = server.address().port;
      // Gmail nur im Bereich Privat anfragen
      shell.openExternal(googleLib.authUrl({ clientId, redirectUri: `http://127.0.0.1:${port}`, challenge, state, mail: AREA === 'privat' }));
    });
  });
  const email = await google.exchange({ clientId, clientSecret, code: result.code, verifier, redirectUri: result.redirectUri });
  if (win && !win.isDestroyed()) win.focus();
  return { connected: true, email };
});

/** Werkzeuge für den Chat, wenn Google verbunden ist. */
async function googleTools(timeZone) {
  if (EDITION === 'lokal') return null;
  const st = await google.status();
  if (!st.connected) return null;
  // Senden einer Mail: die App fragt selbst nach (das Sprachmodell allein darf nicht senden)
  const confirm = async (text) => {
    const opts = { type: 'question', buttons: ['Senden', 'Abbrechen'], defaultId: 1, cancelId: 1, message: text };
    const r = win && !win.isDestroyed() ? await dialog.showMessageBox(win, opts) : await dialog.showMessageBox(opts);
    return r.response === 0;
  };
  return {
    defs: googleLib.toolsFor({ mail: AREA === 'privat' && st.mail }),
    status: googleLib.TOOL_STATUS,
    run: (name, input) => googleLib.runTool(google, name, input, { timeZone, confirm }),
  };
}

// ---------------------------------------------------------------- LM Studio (OpenAI-kompatible API)
// Die Anfragen laufen über den Hauptprozess, damit es keine CORS-Probleme gibt.
function apiUrl(base, p) {
  return base.replace(/\/+$/, '') + p;
}

ipcMain.handle('llm:models', async (_e, baseUrl) => {
  const res = await fetch(apiUrl(baseUrl, '/v1/models'), { signal: AbortSignal.timeout(4000) });
  if (!res.ok) throw new Error(`LM Studio antwortet mit ${res.status}`);
  const json = await res.json();
  return (json.data ?? []).map((m) => m.id);
});

const running = new Map();

// ---------------------------------------------------------------- Von Claude erstellte Dateien
// Landen in "Dokumente\KI-Assistent Dateien"; Dateinamen werden bereinigt, nichts wird überschrieben.
const createdDir = () => path.join(app.getPath('documents'), `${APP_NAME} Dateien`);
const claudeContainers = new Map(); // Gespräch -> Arbeitsbereich bei Anthropic
const claudeUploads = new Map(); // Anhang -> Datei-ID bei Anthropic
function saveCreatedFile(name, bytes) {
  const dir = createdDir();
  fs.mkdirSync(dir, { recursive: true });
  const clean = path.basename(String(name || 'Datei')).replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_').slice(0, 120) || 'Datei';
  const ext = path.extname(clean);
  const stem = clean.slice(0, clean.length - ext.length);
  let file = path.join(dir, clean);
  for (let i = 2; fs.existsSync(file); i++) file = path.join(dir, `${stem} (${i})${ext}`);
  fs.writeFileSync(file, Buffer.from(bytes));
  return file;
}
// Nur Dokument- und Bildformate direkt öffnen – alles andere nur im Ordner zeigen
const OPENABLE = /\.(xlsx|xls|csv|docx|pptx|pdf|png|jpe?g|gif|webp|txt|md|json)$/i;
ipcMain.handle('file:open', async (_e, file) => {
  const resolved = path.resolve(String(file));
  if (!resolved.startsWith(createdDir() + path.sep) || !fs.existsSync(resolved)) return 'Datei nicht gefunden.';
  if (!OPENABLE.test(resolved)) {
    shell.showItemInFolder(resolved);
    return '';
  }
  return shell.openPath(resolved);
});

ipcMain.on('llm:chat', async (e, { id, provider = 'lmstudio', baseUrl, model, messages, temperature, effort, web, files, conversation, google: useGoogle, timeZone, appTools: useApp }) => {
  const ctrl = new AbortController();
  running.set(id, ctrl);
  const send = (type, payload) => {
    if (!e.sender.isDestroyed()) e.sender.send('llm:event', { id, type, payload });
  };
  const blocked = cloudBlocked(provider);
  if (blocked) {
    running.delete(id);
    return send('error', blocked);
  }
  if (provider === 'anthropic' || provider === 'openai') {
    const name = provider === 'anthropic' ? 'Claude' : 'ChatGPT';
    try {
      if (provider === 'anthropic') {
        const clientTools = mergeTools(useGoogle ? await googleTools(timeZone) : null, useApp ? appTools((name, input) => askRenderer('tool', { name, input }), { desktop: true, privat: AREA === 'privat' }) : null);
        const ctx = { containers: claudeContainers, uploads: claudeUploads, saveFile: saveCreatedFile, clientTools };
        const req = { model, messages, effort, web, files, conversation };
        try {
          await chatAnthropic(anthropicClient().client, req, send, ctrl.signal, ctx);
        } catch (err) {
          // abgelaufener Arbeitsbereich (nach 30 Tagen) oder gelöschte Datei: einmal frisch beginnen
          if (!files || ctrl.signal.aborted || !/container|file/i.test(String(err?.message))) throw err;
          claudeContainers.delete(conversation);
          claudeUploads.clear();
          await chatAnthropic(anthropicClient().client, req, send, ctrl.signal, ctx);
        }
      }
      else {
        const clientTools = mergeTools(useGoogle ? await googleTools(timeZone) : null, useApp ? appTools((name, input) => askRenderer('tool', { name, input }), { desktop: true, privat: AREA === 'privat' }) : null);
        await chatOpenAI(openaiClient().client, { model, messages, effort }, send, ctrl.signal, { clientTools });
      }
    } catch (err) {
      const SDK = provider === 'anthropic' ? require('@anthropic-ai/sdk').default : require('openai').default;
      if (ctrl.signal.aborted || err instanceof SDK.APIUserAbortError) send('done');
      else send('error', friendlyCloudError(err, name, SDK));
    } finally {
      running.delete(id);
    }
    return;
  }
  // LM Studio mit Werkzeugen (Internetsuche, Wetter, Notizen, Erinnerungen, Kalender lesen …): OpenAI-kompatibel über
  // dieselbe Schleife wie ChatGPT. Lehnt das Modell/LM Studio Werkzeuge ab, geht es ohne weiter.
  if ((useApp || useGoogle) && EDITION !== 'lokal') {
    let started = false;
    try {
      const g = useGoogle ? await googleTools(timeZone) : null;
      const gLocal = g ? { ...g, defs: g.defs.filter((d) => LOCAL_GOOGLE_TOOLS.includes(d.name)) } : null;
      const clientTools = mergeTools(
        gLocal,
        useApp ? appTools((name, input) => askRenderer('tool', { name, input }), { desktop: true, privat: AREA === 'privat', only: LOCAL_TOOLS }) : null,
      );
      const track = (type, payload) => {
        if (type === 'delta') started = true;
        send(type, payload);
      };
      await chatLocal(fetch, apiUrl(baseUrl, '/v1/chat/completions'), { model, messages, temperature }, track, ctrl.signal, { clientTools });
      running.delete(id);
      return;
    } catch (err) {
      if (ctrl.signal.aborted) {
        running.delete(id);
        return send('done');
      }
      // schon Text geschickt: nicht doppelt antworten
      if (started) {
        running.delete(id);
        return send('error', `LM Studio: ${err.message}`);
      }
      console.warn('LM Studio mit Werkzeugen ging nicht, ohne weiter:', err.message);
      send('status', '');
    }
  }
  try {
    const res = await fetch(apiUrl(baseUrl, '/v1/chat/completions'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, messages, temperature, stream: true }),
      signal: ctrl.signal,
    });
    if (!res.ok) throw new Error(`LM Studio antwortet mit ${res.status}: ${await res.text()}`);

    const decoder = new TextDecoder();
    let buffer = '';
    for await (const chunk of res.body) {
      buffer += decoder.decode(chunk, { stream: true });
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (payload === '[DONE]') continue;
        try {
          const delta = JSON.parse(payload).choices?.[0]?.delta?.content;
          if (delta) send('delta', delta);
        } catch {
          // unvollständige Zeile ignorieren
        }
      }
    }
    send('done');
  } catch (err) {
    if (err.name === 'AbortError') send('done');
    else send('error', err.message);
  } finally {
    running.delete(id);
  }
});

ipcMain.on('llm:abort', (_e, id) => running.get(id)?.abort());
