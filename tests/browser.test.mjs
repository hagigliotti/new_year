// Prueba la página de verdad en un navegador (Chromium sin ventana).
// Se corre con: npm run test:browser
// Requiere: npm install && npx playwright install chromium
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const TYPES = { '.html': 'text/html; charset=utf-8', '.json': 'application/json', '.css': 'text/css', '.woff2': 'font/woff2', '.js': 'text/javascript' };

// Servidor estático mínimo (como GitHub Pages)
const server = createServer(async (req, res) => {
  try {
    let path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (path.endsWith('/')) path += 'index.html';
    const file = normalize(join(ROOT, path));
    if (!file.startsWith(ROOT)) { res.writeHead(403).end(); return; }
    const body = await readFile(file);
    res.writeHead(200, { 'content-type': TYPES[extname(file)] || 'application/octet-stream' }).end(body);
  } catch { res.writeHead(404).end('not found'); }
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const BASE = `http://127.0.0.1:${server.address().port}/`;

const browser = await chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {});
const results = [];

async function test(name, fn) {
  const context = await browser.newContext();
  const page = await context.newPage();
  const errors = [];
  const gaRequests = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error' && !/googletagmanager|google-analytics/.test(m.text())) errors.push(m.text()); });
  // Nunca salir a internet: Analytics se intercepta y se cuenta
  await context.route(/googletagmanager\.com|google-analytics\.com/, route => {
    gaRequests.push(route.request().url());
    route.fulfill({ status: 200, contentType: 'text/javascript', body: '' });
  });
  try {
    await fn({ page, context, errors, gaRequests });
    if (errors.length) throw new Error('errores en la consola: ' + errors.join(' | '));
    results.push([true, name]);
  } catch (e) {
    results.push([false, name, e.message]);
  } finally {
    await context.close();
  }
}

const assert = (cond, msg) => { if (!cond) throw new Error(msg); };
const zonesCount = (page) => page.locator('#zones .zone').count();

await test('carga la página y muestra los 37 husos horarios', async ({ page }) => {
  await page.goto(BASE);
  await page.waitForSelector('#zones .zone');
  assert(await zonesCount(page) === 37, `se esperaban 37 zonas, hay ${await zonesCount(page)}`);
});

await test('sin aceptar cookies no se carga Google Analytics', async ({ page, gaRequests }) => {
  await page.goto(BASE);
  await page.waitForSelector('#zones .zone');
  assert(await page.locator('#cookie-banner').isVisible(), 'el aviso de cookies no aparece');
  await page.waitForTimeout(500);
  assert(gaRequests.length === 0, 'se llamó a Google antes de aceptar');
  await page.click('#cookie-reject');
  await page.reload();
  await page.waitForSelector('#zones .zone');
  assert(!(await page.locator('#cookie-banner').isVisible()), 'el aviso vuelve a aparecer tras rechazar');
  assert(gaRequests.length === 0, 'se llamó a Google tras rechazar');
});

await test('al aceptar cookies se carga Google Analytics', async ({ page, gaRequests }) => {
  await page.goto(BASE);
  await page.click('#cookie-accept');
  await page.waitForTimeout(300);
  assert(gaRequests.some(u => u.includes('G-P9SC8CDHN4')), 'no se cargó gtag.js después de aceptar');
  assert(!(await page.locator('#cookie-banner').isVisible()), 'el aviso no se cerró');
});

await test('un saludo con HTML no se ejecuta (XSS)', async ({ page }) => {
  await page.addInitScript(() => {
    try {
      if (!sessionStorage.getItem('seeded')) {
        localStorage.setItem('greeting_newyear', '<img src=x onerror="window.__xss=1"> "\'><script>window.__xss=2</script>');
        localStorage.setItem('cfg_showTweets', '1');
        sessionStorage.setItem('seeded', '1');
      }
    } catch {}
  });
  await page.goto(BASE);
  await page.waitForSelector('#zones .zone');
  await page.locator('#zones .zone').first().locator('.zone-head, button, [role=button]').first().click().catch(() => {});
  await page.waitForTimeout(300);
  assert(await page.evaluate(() => window.__xss) === undefined, 'se ejecutó código inyectado');
});

await test('ajustes guardados inválidos no rompen la página', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('cfg_holidayCountry', '__proto__');
    localStorage.setItem('cfg_baseSelect', 'custom');
    localStorage.setItem('cfg_baseCustom', '999');
    localStorage.setItem('cfg_citySeconds', 'NaN');
    localStorage.setItem('cfg_lastTab', 'holidays');
  });
  await page.goto(BASE);
  await page.waitForSelector('#cal-grid-holidays .cal-card');
  assert(await page.locator('#holiday-country-select').inputValue() === 'ar', 'no volvió al país por defecto');
});

await test('funciona aunque el navegador bloquee el almacenamiento', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, 'localStorage', { get() { throw new DOMException('bloqueado', 'SecurityError'); } });
  });
  await page.goto(BASE);
  await page.waitForSelector('#zones .zone');
  assert(await zonesCount(page) === 37, 'no cargaron las zonas');
});

await test('si data.json falla, se muestra un aviso en vez de una página rota', async ({ page, context, errors }) => {
  await context.route('**/data.json', r => r.fulfill({ status: 500, body: 'error' }));
  await page.goto(BASE);
  await page.waitForSelector('.load-error');
  errors.length = 0; // el error se registra a propósito en la consola
});

await test('el saludo no supera el largo máximo', async ({ page }) => {
  await page.goto(BASE);
  await page.waitForSelector('#zones .zone');
  const max = await page.locator('#greeting-input').getAttribute('maxlength');
  assert(max === '500', 'el saludo no tiene maxlength');
  assert(await page.locator('#search').getAttribute('maxlength') === '60', 'la búsqueda no tiene maxlength');
});

await test('vista para la web (?vitrina=1) no muestra el aviso de cookies', async ({ page, gaRequests }) => {
  await page.goto(BASE + '?vitrina=1');
  await page.waitForSelector('#zones .zone');
  assert(!(await page.locator('#cookie-banner').isVisible()), 'el aviso aparece en la vitrina');
  assert(gaRequests.length === 0, 'se cargó Analytics en la vitrina sin permiso');
});

await test('en un celular no hay scroll horizontal', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 800 });
  await page.goto(BASE);
  await page.waitForSelector('#zones .zone');
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert(overflow <= 1, `la página se desborda ${overflow}px`);
});

await test('la política de privacidad carga y borra los datos del navegador', async ({ page }) => {
  await page.goto(BASE);
  await page.evaluate(() => { localStorage.setItem('greeting_newyear', 'hola'); localStorage.setItem('otro_proyecto', 'no tocar'); });
  await page.goto(BASE + 'privacidad.html');
  assert(await page.locator('h1').innerText() === 'Política de privacidad', 'título incorrecto');
  page.once('dialog', d => d.accept());
  await page.click('#wipe');
  await page.waitForSelector('#status:not(:empty)');
  const left = await page.evaluate(() => [localStorage.getItem('greeting_newyear'), localStorage.getItem('otro_proyecto')]);
  assert(left[0] === null, 'no se borró el saludo');
  assert(left[1] === 'no tocar', 'borró datos de otro proyecto');
});

await test('cada clic en "Programar en X" abre una ventana nueva', async ({ page, context }) => {
  // Sin este permiso, el Chromium de GitHub Actions rechaza la copia al portapapeles
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(BASE).origin });
  await context.route(/twitter\.com|x\.com/, r => r.fulfill({ status: 200, contentType: 'text/html', body: 'ok' }));
  await page.addInitScript(() => {
    localStorage.setItem('cfg_showTweets', '1');
    const open = window.open.bind(window);
    window.__opens = [];
    window.open = (url, target, features) => { window.__opens.push({ url, target, features }); return open(url, target, features); };
  });
  await page.goto(BASE);
  await page.waitForSelector('a.tweet-btn[data-x-window]', { state: 'attached' });
  const labels = await page.$$eval('a.tweet-btn', as => as.filter(a => a.textContent.includes('Programar en X') && !a.hasAttribute('data-x-window')).length);
  assert(labels === 0, `${labels} botones "Programar en X" sin ventana nueva`);
  for (let i = 0; i < 2; i++) {
    const popup = context.waitForEvent('page');
    await page.$eval('a.tweet-btn[data-x-window]', a => a.click());
    await popup;
  }
  await page.waitForTimeout(300);
  const opens = await page.evaluate(() => window.__opens);
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  const expected = await page.$eval('a.tweet-btn[data-x-window]', a => decodeURIComponent(a.dataset.text || ''));
  assert(!expected || copied === expected, 'el texto no quedó copiado');
  assert(context.pages().length === 3, `se esperaban 2 ventanas nuevas, hay ${context.pages().length - 1}`);
  assert(opens.length === 2, 'no se usó window.open en cada clic');
  assert(opens.every(o => o.target === '_blank' && /popup/.test(o.features) && /noopener/.test(o.features) && /noreferrer/.test(o.features)), 'no pide una ventana aparte y aislada');
});

await test('los tuits de Año Nuevo entran en 280 y no pasan de 50 por día en Italia', async ({ page }) => {
  await page.goto(BASE);
  await page.waitForSelector('.zone-meta', { state: 'attached' });
  const r = await page.evaluate(() => {
    const head = HEADER_DEFAULTS.newyear(2027);
    const salidas = [], largos = [];
    for (const z of ZONES){
      buildTweets(formatUtcLabel(z.offset), z.cities, head).forEach((x, i) => {
        if (twLen(x) > 280) largos.push(x);
        salidas.push(Date.UTC(2027, 0, 1) - z.offset * 3600000 + i * 60000);
      });
    }
    const dias = {};
    for (const s of salidas){
      const dia = new Date(s).toLocaleDateString('sv-SE', { timeZone: 'Europe/Rome' });
      dias[dia] = (dias[dia] || 0) + 1;
    }
    const max = Math.max(...Object.values(dias));
    const nombrados = ZONES.map(z => buildTweets(formatUtcLabel(z.offset), z.cities, head).join('\n')).join('\n');
    const faltan = ['Base Marambio', 'Puerto Argentino', 'Pituffik', 'Clipperton', 'Diego Garcia', 'Guantanamo Bay', 'Wake Island', 'Mayotte', 'Montserrat', 'Jan Mayen', 'Tristan da Cunha', 'Kwajalein']
      .filter(n => !nombrados.includes(n));
    const espana = ZONES.find(z => z.offset === 1);
    const todo = buildTweets(formatUtcLabel(1), espana.cities, head).join('\n');
    return { largos: largos.length, max, total: salidas.length, madrid: todo.includes('Madrid'), faltan };
  });
  assert(r.largos === 0, 'hay tuits de más de 280');
  assert(r.total <= 51, `son ${r.total} tuits de Año Nuevo, máximo 51`);
  assert(r.max <= 50, `${r.max} tuits en un día, máximo 50`);
  assert(r.max <= 50, `${r.max} tuits en un día`);
  assert(r.faltan.length === 0, `faltan: ${r.faltan.join(', ')}`);
  assert(r.madrid, 'falta Madrid como ciudad principal de España');
});

await test('los tuits suman otras ciudades cuando entran', async ({ page }) => {
  await page.goto(BASE);
  await page.waitForSelector('.zone-meta', { state: 'attached' });
  const texto = await page.evaluate(() => {
    const z = ZONES.find(z => z.offset === 11);
    return buildTweets(formatUtcLabel(11), z.cities, HEADER_DEFAULTS.newyear(2027)).join('\n');
  });
  assert(texto.includes('Sydney, Melbourne'), 'falta Melbourne');
});

await test('husos vigentes al 31/12/2026 y banderas británicas', async ({ page }) => {
  await page.goto(BASE);
  await page.waitForSelector('.zone-meta', { state: 'attached' });
  const r = await page.evaluate(() => {
    const huso = n => ZONES.find(z => z.cities.some(c => c.includes(n))).offset;
    const tuits = o => buildTweets(formatUtcLabel(o), ZONES.find(z => z.offset === o).cities, HEADER_DEFAULTS.newyear(2027)).join('\n');
    return {
      husos: [huso('الدار البيضاء'), huso('بيروت'), huso('Vancouver'), huso('Edmonton'), huso('Winnipeg'), huso('La Habana'), huso('Tokelau'), huso('Svalbard')],
      reino: tuits(0), ultramar: tuits(-4)
    };
  });
  assert(r.husos.join() === '0,2,-7,-6,-5,-4,13,1', `husos: ${r.husos}`);
  assert(r.reino.includes('🏴\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}London'), 'falta London con la bandera de England');
  assert(r.ultramar.includes('🇬🇧The Valley'), 'Anguilla sin bandera del Reino Unido');
});

await test('variante solo países: menos tuits, todos los países y se recuerda', async ({ page }) => {
  await page.goto(BASE);
  await page.waitForSelector('.zone-meta', { state: 'attached' });
  const armar = () => page.evaluate(() => ZONES.flatMap(z => buildTweets(formatUtcLabel(z.offset), z.cities, HEADER_DEFAULTS.newyear(2027))));
  const conCiudades = await armar();
  await page.evaluate(() => { const s = document.getElementById('tweet-format-select'); s.value = 'paises'; s.dispatchEvent(new Event('change')); });
  const paises = await armar();
  assert(paises.length < conCiudades.length, `${paises.length} tuits, no son menos que ${conCiudades.length}`);
  const largos = await page.evaluate(t => t.filter(x => twLen(x) > 280).length, paises);
  assert(largos === 0, 'hay tuits de más de 280');
  const txt = paises.join('\n');
  const juntos = txt.split('\n').filter(l => (l.match(/\p{Regional_Indicator}{2}/gu) || []).length > 1);
  assert(juntos.length === 0, `dos países en un renglón: ${juntos[0]}`);
  const faltan = ['España', 'Italia', 'Argentina', 'Puerto Argentino', '中国', 'България', 'UK', 'Kiribati', 'Bouvetøya', 'Heard Island', 'Johnston', 'Midway', 'Jarvis', 'Palmyra'].filter(n => !txt.includes(n));
  assert(faltan.length === 0, `faltan: ${faltan.join(', ')}`);
  const partes = ['Portugal (Açores)', 'USA (Alaska)', 'USA (Hawaii)', 'Canada (Halifax)', 'Россия (Омск)', 'Kiribati (Kiritimati)', 'Norge (Jan Mayen, Svalbard)', '中国 (北京', 'Hobart', 'Brisbane', 'Darwin', 'Lord Howe', 'USA (Guantanamo Bay', 'Isla de Pascua'];
  const sinNombre = partes.filter(n => !txt.includes(n));
  assert(sinNombre.length === 0, `falta identificar: ${sinNombre.join(' | ')}`);
  assert(paises.length <= 50, `${paises.length} tuits en solo países`);
  await page.reload();
  await page.waitForSelector('.zone-meta', { state: 'attached' });
  assert(await page.evaluate(() => tweetFormat) === 'paises', 'no recordó el formato');
});

await test('todas las capitales salen en los tuits', async ({ page }) => {
  await page.goto(BASE);
  await page.waitForSelector('.zone-meta', { state: 'attached' });
  const faltan = await page.evaluate(() => {
    const txt = ZONES.map(z => buildTweets(formatUtcLabel(z.offset), z.cities, HEADER_DEFAULTS.newyear(2027)).join('\n')).join('\n');
    return ['London', 'Edinburgh', 'Caerdydd', 'Belfast', 'Washington D.C.', 'Ottawa', 'Canberra', 'Pretoria', 'Bloemfontein', 'Yamoussoukro', 'Ciudad de la Paz', 'Santa Cruz de Tenerife', 'La Paz', 'Barcelona', 'Valencia', 'София'].filter(c => !txt.includes(c));
  });
  assert(faltan.length === 0, `faltan: ${faltan.join(', ')}`);
});

await test('fechas de Nyepi, Nowruz y Año Nuevo islámico 2027', async ({ page }) => {
  await page.goto(BASE);
  await page.waitForSelector('.zone-meta', { state: 'attached' });
  const fechas = await page.evaluate(() => OTHER_CALENDARS.filter(c => c.instances).map(c => c.instances[0].utcDate));
  for (const f of ['2027-03-08T06:00:00+08:00', '2027-03-20T23:54:00+03:30', '2027-06-06T00:00:00+03:00']) assert(fechas.includes(f), `falta ${f}`);
});

await browser.close();
server.close();

for (const [ok, name, err] of results) console.log(`${ok ? '✓' : '✗'} ${name}${err ? `\n    → ${err}` : ''}`);
const failed = results.filter(r => !r[0]).length;
console.log(`\n${results.length - failed}/${results.length} pruebas pasaron`);
process.exit(failed ? 1 : 0);
