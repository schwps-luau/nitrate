/* Self-contained smoke check for the packaged Nitrate build.
   No extra npm dependencies: drives the app over the DevTools protocol.
   Run: npm test   (build the app first with npm run dist)
   Optional env: NITRATE_EXE, CDP_PORT */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXE = process.env.NITRATE_EXE || path.join(ROOT, 'dist', 'win-unpacked', 'Nitrate.exe');
const PORT = Number(process.env.CDP_PORT || 9445);
const ENDPOINT = `http://127.0.0.1:${PORT}/json`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* The checks read the settings page, the episode marks and the account chip,
   so the result must not depend on who is signed in on this machine or which
   episodes are already watched. A throwaway profile gives every run the same
   starting point; pass NITRATE_USER_DATA to inspect a real profile instead. */
const OWN_PROFILE = !process.env.NITRATE_USER_DATA;
const PROFILE = process.env.NITRATE_USER_DATA
  || fs.mkdtempSync(path.join(os.tmpdir(), 'nitrate-smoke-'));
process.env.NITRATE_USER_DATA = PROFILE;

if (!fs.existsSync(EXE)) {
  console.error(`Сборка не найдена: ${EXE}\nСначала выполните npm run dist`);
  process.exit(2);
}

const child = spawn(EXE, [`--remote-debugging-port=${PORT}`], {
  stdio: 'ignore',
  env: { ...process.env, NITRATE_USER_DATA: PROFILE, NITRATE_DISCORD_RPC: '0' },
});
let ws;
const cleanup = async () => {
  try { ws && ws.close(); } catch {}
  try { child.kill(); } catch {}
  if (OWN_PROFILE) {
    await new Promise((res) => {
      if (child.exitCode !== null) return res();
      const timer = setTimeout(res, 3000);
      child.once('exit', () => { clearTimeout(timer); res(); });
    });
    try { fs.rmSync(PROFILE, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {}
  }
};

async function waitForCdp() {
  for (let i = 0; i < 80; i++) {
    try {
      const list = await (await fetch(ENDPOINT)).json();
      const page = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      if (page) return page;
    } catch {}
    await sleep(250);
  }
  throw new Error('CDP-эндпоинт не появился за 20 с');
}

const page = await waitForCdp();
ws = new WebSocket(page.webSocketDebuggerUrl);
let id = 0;
const pending = new Map();
ws.onmessage = (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pending.has(msg.id)) {
    pending.get(msg.id)(msg);
    pending.delete(msg.id);
  }
};
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
const send = (method, params = {}) => new Promise((res) => {
  const mid = ++id;
  pending.set(mid, res);
  ws.send(JSON.stringify({ id: mid, method, params }));
});
const ev = async (expression) => {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r.result?.exceptionDetails) {
    const d = r.result.exceptionDetails;
    const stack = (d.stackTrace?.callFrames || [])
      .map((f) => `${f.functionName || '(anon)'} ${f.url}:${f.lineNumber + 1}:${f.columnNumber + 1}`)
      .join('\n');
    throw new Error((d.exception?.description || d.text || 'исключение в странице') + (stack ? '\n' + stack : ''));
  }

  return r.result?.result?.value;
};

const results = [];
const check = async (name, fn) => {
  try {
    const detail = await fn();
    results.push({ name, ok: true, detail });
    console.log(`  PASS  ${name}${detail ? ' — ' + detail : ''}`);
  } catch (e) {
    results.push({ name, ok: false, detail: e.message });
    console.log(`  FAIL  ${name} — ${e.message}`);
  }
};
const assert = (cond, msg) => { if (!cond) throw new Error(msg); };

console.log(`Nitrate smoke: ${EXE}`);
console.log(`Профиль: ${PROFILE}${OWN_PROFILE ? ' (временный, очищается)' : ''}`);

// The renderer boots asynchronously — wait until the store is exposed.
let original = null;
for (let i = 0; i < 80; i++) {
  try { original = await ev(`JSON.stringify(window.NitrateStore.settings())`); break; } catch { await sleep(250); }
}
if (!original) {
  console.error('Приложение не инициализировалось за 20 с');
  await cleanup();
  process.exit(2);
}

await check('запуск и главный экран', async () => {
  await ev(`location.hash = '#/home'`);
  await sleep(900);
  const r = await ev(`({ ok: !!window.NitrateStore && !!document.getElementById('app'), hash: location.hash })`);
  assert(r.ok, 'приложение не инициализировалось');
  return `hash=${r.hash}`;
});

await check('install error trap', async () => {
  await ev(`(() => { window.__smokeErrors = []; window.addEventListener('error', e => window.__smokeErrors.push(String(e.message))); return true })()`);
});

await check('настройки открываются из меню', async () => {
  const r = await ev(`(async () => {
    location.hash = '#/home';
    await new Promise(r => setTimeout(r, 350));
    const btn = [...document.querySelectorAll('#sidebar .nav-item[data-route]')]
      .find((b) => b.dataset.route === '#/settings');
    if (!btn) return { error: 'нет кнопки настроек' };
    btn.click();
    /* Poll instead of a fixed wait: on a cold start the page must still open
       promptly, but the assertion is about opening at all. */
    let waited = 0;
    while (waited < 3000 && !document.querySelector('.settings')) {
      await new Promise(r => setTimeout(r, 50));
      waited += 50;
    }
    return { error: null, hash: location.hash, settings: !!document.querySelector('.settings'), waited };
  })()`);
  assert(!r.error, r.error || '');
  assert(r.hash === '#/settings' || r.hash.startsWith('#/settings?'), `hash = ${r.hash}`);
  assert(r.settings, 'страница настроек не появилась');
  return `${r.hash} за ${r.waited} мс`;
});

await check('вкладки настроек и источники контента', async () => {
  const r = await ev(`(async () => {
    location.hash = '#/settings';
    for (let i = 0; i < 60 && !document.querySelector('[data-settings-tab]'); i++) {
      await new Promise(r => setTimeout(r, 50));
    }
    const tabs = [...document.querySelectorAll('[data-settings-tab]')].map(b => b.dataset.settingsTab);
    const visiblePanels = () => [...document.querySelectorAll('[data-settings-panel]')].filter(p => !p.hidden).map(p => p.dataset.settingsPanel);
    const initial = visiblePanels();
    const source = {
      lift: !!document.getElementById('source-lift'),
      zona: !!document.getElementById('source-zona'),
      email: !!document.getElementById('zona-email'),
      pass: !!document.getElementById('zona-pass'),
      login: !!document.getElementById('zona-login'),
      card: !!document.getElementById('account-card')
    };
    const intTab = document.querySelector('[data-settings-tab="integrations"]');
    if (!intTab) return { error: 'нет вкладки Интеграции' };
    intTab.click();
    await new Promise(r => setTimeout(r, 120));
    const integrations = visiblePanels();
    const intCard = document.getElementById('account-card');
    const accVisible = !!(intCard && intCard.closest('.settings-panel') && !intCard.closest('.settings-panel').hidden);
    const intHash = location.hash;
    const liftBtn = document.getElementById('source-lift');
    const zonaBtn = document.getElementById('source-zona');
    zonaBtn.click();
    await new Promise(r => setTimeout(r, 120));
    const switchedZona = {
      setting: window.NitrateStore.settings().contentSource,
      provider: window.NitrateProvider ? window.NitrateProvider.source() : '',
      active: zonaBtn.classList.contains('active') && !liftBtn.classList.contains('active'),
      status: (document.getElementById('source-status') || {}).textContent || '',
      chip: (document.getElementById('nav-account-sub') || {}).textContent || ''
    };
    liftBtn.click();
    await new Promise(r => setTimeout(r, 120));
    const switchedBack = {
      setting: window.NitrateStore.settings().contentSource,
      provider: window.NitrateProvider ? window.NitrateProvider.source() : '',
      active: liftBtn.classList.contains('active') && !zonaBtn.classList.contains('active'),
      status: (document.getElementById('source-status') || {}).textContent || ''
    };
    document.querySelector('[data-settings-tab="player"]').click();
    await new Promise(r => setTimeout(r, 120));
    const player = visiblePanels();
    document.querySelector('[data-settings-tab="design"]').click();
    await new Promise(r => setTimeout(r, 120));
    return {
      error: null, tabs, initial, source, integrations, accVisible, intHash, player,
      switchedZona, switchedBack,
      discordInPlayer: !!document.querySelector('[data-settings-panel="player"] [data-toggle="discordRpc"]')
    };
  })()`);
  assert(!r.error, r.error || '');
  assert(r.tabs.join() === 'design,player,integrations,data', 'вкладки: ' + r.tabs.join());
  assert(r.initial.join() === 'design', 'по умолчанию открыта вкладка Дизайн');
  assert(r.source.lift && r.source.zona && r.source.email && r.source.pass && r.source.login && r.source.card,
    'в Интеграциях нет переключателя источника или карточек аккаунтов: ' + JSON.stringify(r.source));
  assert(r.integrations.join() === 'integrations' && r.accVisible, 'Интеграции не открылись');
  assert(r.intHash.includes('tab=integrations'), 'вкладка не сохранилась в hash: ' + r.intHash);
  assert(r.switchedZona.setting === 'zona' && r.switchedZona.provider === 'zona' && r.switchedZona.active,
    'переключатель Zona не сработал: ' + JSON.stringify(r.switchedZona));
  assert(/Zona/.test(r.switchedZona.status) && /Zona/.test(r.switchedZona.chip),
    'статус источника/чип аккаунта не переключились на Zona: ' + JSON.stringify(r.switchedZona));
  assert(r.switchedBack.setting === 'lift' && r.switchedBack.provider === 'lift' && r.switchedBack.active && /Lift/.test(r.switchedBack.status),
    'переключатель не вернулся к Lift: ' + JSON.stringify(r.switchedBack));
  assert(r.player.join() === 'player' && r.discordInPlayer, 'вкладка Плеер не открылась');
  return `${r.tabs.join(' / ')}; источник Lift/Zona переключается и сохраняется, аккаунты в Интеграциях`;
});

await check('тумблер Discord Rich Presence сохраняется и модули загружены', async () => {
  const r = await ev(`(async () => {
    location.hash = '#/settings?tab=player';
    for (let i = 0; i < 60 && !(document.querySelector('[data-settings-panel="player"]:not([hidden]) [data-toggle="discordRpc"]')); i++) {
      await new Promise(r => setTimeout(r, 50));
    }
    const btn = document.querySelector('[data-settings-panel="player"] [data-toggle="discordRpc"]');
    if (!btn) return { error: 'нет переключателя Discord Rich Presence' };
    const before = window.NitrateStore.settings().discordRpc;
    const onBefore = btn.classList.contains('on');
    btn.click();
    await new Promise(r => setTimeout(r, 120));
    const after = window.NitrateStore.settings().discordRpc;
    const onAfter = btn.classList.contains('on');
    btn.click();
    await new Promise(r => setTimeout(r, 120));
    return {
      error: null, before, onBefore, after, onAfter,
      restored: window.NitrateStore.settings().discordRpc,
      hasMeta: !!window.NitrateEpisodeMeta, hasPresence: !!window.NitratePresence
    };
  })()`);
  assert(!r.error, r.error || '');
  assert(r.before === true && r.onBefore, 'RPC включён по умолчанию');
  assert(r.after === false && !r.onAfter, 'тумблер выключает RPC');
  assert(r.restored === true, 'RPC включается обратно');
  assert(r.hasMeta && r.hasPresence, 'модули метаданных и присутствия не загрузились');
  return 'вкл → выкл → вкл, модули на месте';
});

await check('темы не влияют на фон', async () => {
  const rows = await ev(`(async () => {
    const out = [];
    for (const t of ['contrast','graphite','warm','cool']) {
      window.NitrateStore.patchSettings({ theme: t });
      await new Promise(r => setTimeout(r, 80));
      out.push({ t, attr: document.documentElement.getAttribute('data-theme'),
                 bg: getComputedStyle(document.body).backgroundColor });
    }
    return out;
  })()`);
  for (const r of rows) {
    assert(r.attr === r.t, `тема ${r.t} не применилась`);
    assert(!!r.bg && r.bg !== 'rgba(0, 0, 0, 0)', `фон для ${r.t} пустой`);
  }
  return rows.map((r) => `${r.t}:${r.bg}`).join(' ');
});

await check('все эффекты рисуются в контрастной теме', async () => {
  const rows = await ev(`(async () => {
    window.NitrateStore.patchSettings({ theme:'contrast', bgIntensity:100 });
    const c = document.getElementById('bgfx');
    const out = [];
    for (const mode of ['triangles','grid','dots','waves','stars','aurora','orbits','scan','none']) {
      window.NitrateStore.patchSettings({ bgEffect: mode });
      await new Promise(r => setTimeout(r, 220));
      let painted = 0;
      if (mode !== 'none') {
        const d = c.getContext('2d').getImageData(0,0,c.width,c.height).data;
        for (let i=3;i<d.length;i+=4) if (d[i]>0) painted++;
      }
      out.push({ mode, on: c.classList.contains('on'), painted });
    }
    return out;
  })()`);
  for (const r of rows) {
    if (r.mode === 'none') assert(!r.on, 'эффект не выключился');
    else {
      assert(r.on, `${r.mode}: канва не активна`);
      /* Stars are sparse points, not a filled field: at 1440×900 their 144
         sparks cover ~800 px, so the dense-effect floor would never hold. */
      const floor = r.mode === 'stars' ? 250 : 1000;
      assert(r.painted > floor, `${r.mode}: почти нет нарисованных пикселей (${r.painted})`);
    }
  }
  return rows.map((r) => `${r.mode}=${r.painted}`).join(' ');
});

await check('фон синхронизирован с поверхностью', async () => {
  const r = await ev(`(async () => {
    /* Home data can be slow or throttled, so the surface is placed by the test
       itself: it exercises the same [data-fx-surface] pipeline the hero uses. */
    const host = document.createElement('div');
    host.className = 'fx-host';
    host.setAttribute('data-fx-surface', '');
    host.style.cssText = 'position:fixed;left:160px;top:200px;width:320px;height:180px;z-index:0;pointer-events:none';
    document.body.appendChild(host);
    window.NitrateStore.patchSettings({ theme:'contrast', bgEffect:'grid', bgIntensity:100 });
    for (let i = 0; i < 40 && !(host.querySelector('.fx-surface') && host.querySelector('.fx-surface').width); i++) {
      await new Promise(r => setTimeout(r, 100));
    }
    await new Promise(r => setTimeout(r, 480));
    /* Force one synchronous blit so both canvases are read from the same frame. */
    document.getElementById('view').dispatchEvent(new Event('scroll'));
    const surf = host.querySelector('.fx-surface');
    const bg = document.getElementById('bgfx');
    if (!surf || !surf.width || !bg.width) { host.remove(); return { error: 'нет поверхности' }; }
    const rect = host.getBoundingClientRect();
    const dpr = bg.width / window.innerWidth;
    const w = Math.min(160, surf.width, bg.width);
    const h = Math.min(100, surf.height, bg.height);
    const x0 = Math.round(rect.left * dpr);
    const y0 = Math.round(rect.top * dpr);
    const src = bg.getContext('2d').getImageData(x0, y0, w, h).data;
    const dst = surf.getContext('2d').getImageData(0, 0, w, h).data;
    let painted = 0;
    let diff = 0;
    for (let i = 0; i < src.length; i += 4) {
      if (src[i + 3] > 0) painted++;
      diff += Math.abs(src[i] - dst[i]) + Math.abs(src[i + 3] - dst[i + 3]);
    }
    const on = host.classList.contains('fx-on');
    host.remove();
    return { error: null, on, painted, diff, w, h };
  })()`);
  assert(!r.error, r.error || '');
  assert(r.on, 'поверхность не активна');
  assert(r.painted > 0, 'в области поверхности нет эффекта');
  assert(r.diff <= r.w * r.h * 4, `пиксели расходятся: ${JSON.stringify(r)}`);
  return `${r.w}×${r.h}, ${r.painted} px, Δ${r.diff}`;
});

await check('эффект накладывается на карточки настроек', async () => {
  const rows = await ev(`(async () => {
    location.hash = '#/settings?cards=1';
    for (let i = 0; i < 60 && !document.querySelector('[data-settings-tab]'); i++) {
      await new Promise(r => setTimeout(r, 120));
    }
    const out = [];
    for (const tab of ['design', 'player', 'integrations', 'data']) {
      const btn = document.querySelector('[data-settings-tab="' + tab + '"]');
      if (!btn) continue;
      btn.click();
      const panel = document.querySelector('[data-settings-panel="' + tab + '"]');
      window.NitrateStore.patchSettings({ theme:'contrast', bgEffect:'grid', bgIntensity:100 });
      for (let i = 0; i < 40 && !(panel && panel.querySelector('.setting-card .fx-surface') &&
          [...panel.querySelectorAll('.setting-card')].every((card) => {
            const c = card.querySelector('.fx-surface');
            return c && c.width > 0 && c.height > 0 && card.classList.contains('fx-on');
          })); i++) {
        await new Promise(r => setTimeout(r, 100));
      }
      await new Promise(r => setTimeout(r, 450));
      const cards = panel ? [...panel.querySelectorAll('.setting-card')] : [];
      cards.forEach((card) => {
        const c = card.querySelector('.fx-surface');
        const top = Math.round(card.getBoundingClientRect().top);
        if (!c || !c.width || !c.height) { out.push({ tab, canvas: false, on: card.classList.contains('fx-on'), painted: 0, top }); return; }
        const d = c.getContext('2d').getImageData(0, 0, Math.min(90, c.width), Math.min(60, c.height)).data;
        let painted = 0;
        for (let i = 3; i < d.length; i += 4) if (d[i] > 0) painted++;
        out.push({ tab, canvas: true, on: card.classList.contains('fx-on'), painted, top });
      });
    }
    return out;
  })()`);
  assert(rows.length >= 6, `карточек настроек: ${rows.length}`);
  assert(rows.every((r) => r.canvas && r.on), 'не на всех карточках есть активная поверхность');
  assert(rows.some((r) => r.top < 900 && r.painted > 20), 'на видимых карточках нет нарисованного эффекта');
  return `${rows.length} карточек, ${rows.filter((r) => r.painted > 0).length} с эффектом`;
});

await check('сайдбар получает эффект', async () => {
  const r = await ev(`(async () => {
    location.hash = '#/home';
    await new Promise(r => setTimeout(r, 600));
    window.NitrateStore.patchSettings({ theme:'contrast', bgEffect:'grid', bgIntensity:100 });
    for (let i = 0; i < 40 && !document.querySelector('#sidebar > .fx-surface'); i++) {
      await new Promise(r => setTimeout(r, 100));
    }
    await new Promise(r => setTimeout(r, 450));
    /* Force one synchronous blit so both canvases are read from the same frame;
       otherwise the 30 FPS clock can advance between the two reads. */
    document.getElementById('view').dispatchEvent(new Event('scroll'));
    const side = document.getElementById('sidebar');
    const cv = side && side.querySelector(':scope > .fx-surface');
    if (!cv || !cv.width) return { error: 'нет поверхности сайдбара' };
    const bg = document.getElementById('bgfx');
    const dpr = bg.width / window.innerWidth;
    const cr = cv.getBoundingClientRect();
    const w = Math.min(90, cv.width, bg.width);
    const h = Math.min(60, cv.height, bg.height);
    const src = bg.getContext('2d').getImageData(Math.round(cr.left * dpr), Math.round(cr.top * dpr), w, h).data;
    const dst = cv.getContext('2d').getImageData(0, 0, w, h).data;
    let painted = 0;
    let diff = 0;
    for (let i = 0; i < src.length; i += 4) {
      if (src[i + 3] > 0) painted++;
      diff += Math.abs(src[i] - dst[i]) + Math.abs(src[i + 3] - dst[i + 3]);
    }
    return { error: null, on: side.classList.contains('fx-on'), painted, diff, w, h };
  })()`);
  assert(!r.error, r.error || '');
  assert(r.on, 'сайдбар не активен');
  assert(r.painted > 20, 'на сайдбаре нет эффекта');
  assert(r.diff <= r.w * r.h * 4, `сайдбар расходится с фоном: ${JSON.stringify(r)}`);
  return `${r.w}×${r.h}, ${r.painted} px, Δ${r.diff}`;
});

await check('загрузочные блоки пропускают эффект', async () => {
  const r = await ev(`(async () => {
    const sk = document.createElement('div');
    sk.className = 'skeleton';
    sk.style.cssText = 'position:fixed;left:320px;top:320px;width:200px;height:100px;z-index:0';
    document.body.appendChild(sk);
    await new Promise(r => setTimeout(r, 80));
    const img = getComputedStyle(sk).backgroundImage;
    sk.remove();
    const alpha = parseFloat((img.split('/')[1] || '1').trim()) || 1;
    return { img, alpha };
  })()`);
  assert(r.alpha < 1, `фон скелетона непрозрачный: ${r.img}`);
  return `прозрачность ${r.alpha}`;
});

await check('эффект не отстаёт при прокрутке', async () => {
  const r = await ev(`(async () => {
    location.hash = '#/settings?scrollfx=1';
    for (let i = 0; i < 60 && !document.querySelector('.setting-card .fx-surface'); i++) {
      await new Promise(r => setTimeout(r, 120));
    }
    window.NitrateStore.patchSettings({ theme:'contrast', bgEffect:'grid', bgIntensity:100 });
    await new Promise(r => setTimeout(r, 500));
    const view = document.getElementById('view');
    const bg = document.getElementById('bgfx');
    /* Keep the card clear of the top bar and the bottom edge, but scale the
       margin with the window: a saved 1024×640 window cannot fit a 365 px card
       between fixed 140 px insets even though the card is fully visible. */
    const pad = Math.max(60, Math.min(140, Math.round(innerHeight * 0.12)));
    const sample = () => {
      const card = [...document.querySelectorAll('.setting-card')].find((c) => {
        const cv = c.querySelector('.fx-surface');
        const b = c.getBoundingClientRect();
        return cv && cv.width && b.top > pad && b.bottom < innerHeight - pad;
      });
      if (!card) return { error: 'нет видимой карточки', scroll: Math.round(view.scrollTop) };
      const cv = card.querySelector('.fx-surface');
      const cr = cv.getBoundingClientRect();
      const dpr = bg.width / window.innerWidth;
      const w = Math.min(80, cv.width, bg.width);
      const h = Math.min(50, cv.height, bg.height);
      const src = bg.getContext('2d').getImageData(Math.round(cr.left * dpr), Math.round(cr.top * dpr), w, h).data;
      const dst = cv.getContext('2d').getImageData(0, 0, w, h).data;
      let diff = 0;
      for (let i = 0; i < src.length; i += 4) diff += Math.abs(src[i] - dst[i]) + Math.abs(src[i + 3] - dst[i + 3]);
      return { error: null, diff, w, h, scroll: Math.round(view.scrollTop) };
    };
    const before = sample();
    view.scrollTop = Math.min(view.scrollHeight - view.clientHeight, view.scrollTop + 240);
    await new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
    const after = sample();
    view.scrollTop = 0;
    await new Promise((res) => requestAnimationFrame(res));
    return { before, after };
  })()`);
  assert(!r.before.error && !r.after.error, r.before.error || r.after.error || '');
  assert(r.after.scroll > r.before.scroll, 'страница не прокрутилась');
  assert(r.after.diff <= r.after.w * r.after.h, `эффект отстал от прокрутки: ${JSON.stringify(r)}`);
  return `Δ${r.after.diff} после прокрутки на ${r.after.scroll - r.before.scroll}px`;
});

await check('селекторы открывают собственное меню', async () => {
  const r = await ev(`(async () => {
    location.hash = '#/catalog/films';
    /* Facets hit the live API on a cold cache; a slow link must not count as
       a missing selector. */
    for (let i = 0; i < 300 && !document.querySelector('.filters .dd'); i++) {
      await new Promise(r => setTimeout(r, 150));
    }
    const dd = document.querySelector('.filters .dd');
    if (!dd) return { error: 'нет кастомного селектора' };
    const btn = dd.querySelector('.dd-btn');
    btn.click();
    await new Promise(r => setTimeout(r, 80));
    const open = dd.classList.contains('open') && !dd.querySelector('.dd-menu').hidden;
    const opt = dd.querySelectorAll('.dd-opt')[1];
    const valueBefore = dd.querySelector('input').value;
    if (opt) opt.click();
    await new Promise(r => setTimeout(r, 80));
    return {
      error: null,
      open,
      closed: !dd.classList.contains('open'),
      changed: dd.querySelector('input').value !== valueBefore,
      label: dd.querySelector('.dd-value').textContent
    };
  })()`);
  assert(!r.error, r.error || '');
  assert(r.open, 'меню не открылось');
  assert(r.closed, 'меню не закрылось после выбора');
  assert(r.changed, 'значение не изменилось');
  return `выбрано: ${r.label}`;
});

await check('история удаляется по одной карточке', async () => {
  const r = await ev(`(async () => {
    window.NitrateStore.addHistory({ id: 'smoke-h1', title: 'Smoke One', poster: '', year: 2020, type: 1 });
    window.NitrateStore.addHistory({ id: 'smoke-h2', title: 'Smoke Two', poster: '', year: 2021, type: 1 });
    location.hash = '#/library?tab=history';
    for (let i = 0; i < 40 && !document.querySelector('.card[data-id="smoke-h1"] [data-action="forget-history"]'); i++) {
      await new Promise(r => setTimeout(r, 120));
    }
    const before = document.querySelectorAll('.card[data-id^="smoke-h"]').length;
    const btn = document.querySelector('.card[data-id="smoke-h1"] [data-action="forget-history"]');
    if (!btn) return { error: 'карточка истории не появилась' };
    btn.click();
    await new Promise(r => setTimeout(r, 300));
    const after = document.querySelectorAll('.card[data-id^="smoke-h"]').length;
    document.querySelectorAll('.card[data-id^="smoke-h"] [data-action="forget-history"]').forEach((b) => b.click());
    await new Promise(r => setTimeout(r, 300));
    return { error: null, before, after };
  })()`);
  assert(!r.error, r.error || '');
  assert(r.before >= 2 && r.after === r.before - 1, `было ${r.before}, стало ${r.after}`);
  return `${r.before} → ${r.after}`;
});

await check('крестик удаления виден только при наведении', async () => {
  const meta = await ev(`(async () => {
    window.NitrateStore.addHistory({ id: 'smoke-h3', title: 'Smoke Three', poster: '', year: 2022, type: 1 });
    /* The previous check already sits on this tab, and setting the same hash
       fires no hashchange; bounce through home to force a re-render. */
    location.hash = '#/home';
    await new Promise(r => setTimeout(r, 250));
    location.hash = '#/library?tab=history';
    for (let i = 0; i < 40 && !document.querySelector('.card[data-id="smoke-h3"] .card-x'); i++) {
      await new Promise(r => setTimeout(r, 120));
    }
    await new Promise(r => setTimeout(r, 250));
    const btn = document.querySelector('.card[data-id="smoke-h3"] .card-x');
    if (!btn) return { error: 'нет крестика' };
    const card = btn.closest('.card');
    const rect = card.getBoundingClientRect();
    const cs = getComputedStyle(btn);
    return { error: null, x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 3),
             opacity: cs.opacity, events: cs.pointerEvents,
             icon: (btn.querySelector('use') || {}).getAttribute?.('href') || '' };
  })()`);
  assert(!meta.error, meta.error || '');
  assert(meta.icon.endsWith('i-close'), `иконка не крестик: ${meta.icon}`);
  assert(meta.opacity === '0', `крестик виден без наведения: opacity=${meta.opacity}`);
  assert(meta.events === 'none', 'крестик перехватывает клики без наведения');
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: meta.x, y: meta.y, button: 'none' });
  /* The fade is a CSS transition, so under load it can still be mid-way after
     a fixed wait; poll until it settles instead of racing the animation. */
  let hovered = 0;
  for (let i = 0; i < 20; i++) {
    await sleep(80);
    hovered = Number(await ev(`getComputedStyle(document.querySelector('.card[data-id="smoke-h3"] .card-x')).opacity`)) || 0;
    if (hovered > 0.9) break;
  }
  assert(hovered > 0.9, `при наведении крестик не появился: opacity=${hovered}`);
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 2, y: 2, button: 'none' });
  const cleaned = await ev(`(async () => {
    const btn = document.querySelector('.card[data-id="smoke-h3"] .card-x');
    if (btn) btn.click();
    await new Promise(r => setTimeout(r, 260));
    return !document.querySelector('.card[data-id="smoke-h3"]');
  })()`);
  assert(cleaned, 'временная запись истории не удалилась');
  return `скрыт → ${hovered}, иконка ${meta.icon.replace('#i-', '')}`;
});

await check('в избранном крестик вместо сердца', async () => {
  const r = await ev(`(async () => {
    location.hash = '#/library?tab=favorites';
    for (let i = 0; i < 60 && !document.querySelector('.grid .card'); i++) {
      await new Promise(r => setTimeout(r, 120));
    }
    await new Promise(r => setTimeout(r, 250));
    const cards = [...document.querySelectorAll('.grid .card')];
    return {
      cards: cards.length,
      crosses: cards.filter((c) => c.querySelector('.card-x[data-action="unfav"]')).length,
      hearts: cards.filter((c) => c.querySelector('.card-fav')).length,
      icon: cards[0] ? ((cards[0].querySelector('.card-x use') || {}).getAttribute?.('href') || '') : '',
      empty: !!document.querySelector('.empty')
    };
  })()`);
  if (r.empty || !r.cards) return 'избранное пусто — пропущено';
  assert(r.crosses === r.cards, `крестик не у всех карточек: ${r.crosses}/${r.cards}`);
  assert(r.hearts === 0, 'в избранном осталось сердце');
  assert(r.icon.endsWith('i-close'), `иконка не крестик: ${r.icon}`);
  return `${r.cards} карточек: крестик, без сердца`;
});

await check('новая тема применяется', async () => {
  const r = await ev(`(async () => {
    location.hash = '#/settings?theme=1';
    for (let i = 0; i < 40 && !document.querySelector('[data-settings-panel="design"]:not([hidden]) .chip[data-theme]'); i++) {
      await new Promise(r => setTimeout(r, 120));
    }
    window.NitrateStore.patchSettings({ theme: 'rose' });
    await new Promise(r => setTimeout(r, 120));
    const t = document.documentElement.getAttribute('data-theme');
    const cards = document.querySelectorAll('.chip[data-theme]').length;
    window.NitrateStore.patchSettings({ theme: 'contrast' });
    return { t, cards };
  })()`);
  assert(r.t === 'rose', `data-theme = ${r.t}`);
  assert(r.cards >= 8, `тем в списке: ${r.cards}`);
  return `тёмно-розовая тема, ${r.cards} тем в списке`;
});

await check('разделы меню и профиль настраиваются', async () => {
  const r = await ev(`(async () => {
    location.hash = '#/settings?nav=1';
    for (let i = 0; i < 40 && !document.getElementById('nav-config'); i++) {
      await new Promise(r => setTimeout(r, 120));
    }
    const toggle = document.querySelector('#nav-config [data-nav-toggle="cartoons"]');
    if (!toggle) return { error: 'нет переключателя разделов' };
    window.NitrateStore.patchSettings({ navHidden: ['cartoons', 'anime_films', 'tvshows'] });
    await new Promise(r => setTimeout(r, 160));
    const had = [...document.querySelectorAll('#nav .nav-item')].some((b) => b.dataset.navKey === 'cartoons');
    toggle.click();
    await new Promise(r => setTimeout(r, 180));
    const shown = [...document.querySelectorAll('#nav .nav-item')].some((b) => b.dataset.navKey === 'cartoons');
    toggle.click();
    await new Promise(r => setTimeout(r, 180));
    const hiddenAgain = ![...document.querySelectorAll('#nav .nav-item')].some((b) => b.dataset.navKey === 'cartoons');

    const input = document.getElementById('profile-name');
    input.value = 'Smoke Profile';
    document.getElementById('profile-save').click();
    await new Promise(r => setTimeout(r, 160));
    const chip = document.getElementById('nav-account-name').textContent;
    window.NitrateStore.patchSettings({ profileName: '' });
    return { error: null, had, shown, hiddenAgain, chip };
  })()`);
  assert(!r.error, r.error || '');
  assert(r.had === false && r.shown === true && r.hiddenAgain === true, `переключение не сработало: ${JSON.stringify(r)}`);
  assert(r.chip === 'Smoke Profile', `имя в чипе: ${r.chip}`);
  return 'раздел скрыт/показан, имя обновилось';
});

await check('пробел не активирует кнопку под фокусом', async () => {
  const r = await ev(`(() => {
    const p = document.getElementById('player');
    const wasHidden = p.hidden;
    p.hidden = false;
    const b = document.createElement('button');
    b.textContent = 'x';
    document.body.appendChild(b);
    b.focus();
    let clicked = 0;
    b.addEventListener('click', () => clicked++);
    const down = new KeyboardEvent('keydown', { key:' ', code:'Space', bubbles:true, cancelable:true });
    b.dispatchEvent(down);
    const up = new KeyboardEvent('keyup', { key:' ', code:'Space', bubbles:true, cancelable:true });
    b.dispatchEvent(up);
    b.remove();
    p.hidden = wasHidden;
    return { prevented: down.defaultPrevented, upPrevented: up.defaultPrevented, clicked };
  })()`);
  assert(r.prevented, 'keydown не отменён');
  assert(r.upPrevented, 'keyup не отменён');
  assert(r.clicked === 0, `кнопка нажалась ${r.clicked} раз`);
  return 'фокус на кнопке, Space перехвачен';
});

await check('вкладка «Актёры» берёт титры серии', async () => {
  const r = await ev(`(async () => {
    if (!window.NitrateCast) return { error: 'нет window.NitrateCast' };
    const infoRes = await window.nitrate.api('/info/454');
    if (!infoRes || !infoRes.ok || !infoRes.data) return { error: 'нет данных /info/454: ' + JSON.stringify({ ok: infoRes && infoRes.ok, status: infoRes && infoRes.status }) };
    const info = infoRes.data;
    const cast = info.people.actors.slice();
    const items = await window.NitrateCast.episodeCast({
      id: '454', title: 'Менталист', originName: 'The Mentalist', year: 2008,
      isSeries: true, season: 5, episode: 5, actors: cast
    });
    const vanPelt = (items || []).find((x) => x.role === 'Grace Van Pelt');
    const photos = (items || []).filter((x) => x.photo).length;
    const s6 = await window.NitrateCast.episodeCast({
      id: '454', title: 'Менталист', originName: 'The Mentalist', year: 2008,
      isSeries: true, season: 6, episode: 12, actors: []
    });
    const grace6 = (s6 || []).find((x) => /Ригетти/.test(x.name || '') || /Righetti/.test(x.name || ''));
    /* A throwaway id keeps the real progress of title 454 untouched. */
    const pl = {
      title: 'Менталист', video_domains: [],
      seasons: [{ season: 5, episodes: [
        { episode: 5, episode_label: '5', title: 'Red Dawn', duration: 2593, streams: { hls: '' } }
      ] }]
    };
    window.NitratePlayer.open({
      id: 'smoke-cast', title: 'Менталист', originName: 'The Mentalist',
      poster: '', year: 2008, type: 3, cast, playlist: pl, season: 5, episode: 5, position: 0
    }).catch(() => {});
    await new Promise((r) => setTimeout(r, 1600));
    document.getElementById('btn-settings').click();
    await new Promise((r) => setTimeout(r, 150));
    const tabs = [...document.querySelectorAll('.panel-tab')].map((b) => b.textContent);
    const tab = document.querySelector('[data-tab="cast"]');
    if (tab) tab.click();
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 200));
      const hint = (document.querySelector('.panel-hint') || {}).textContent || '';
      if (!/Собираем/.test(hint)) break;
    }
    const rows = document.querySelectorAll('.panel-cast-item').length;
    const head = (document.querySelector('.panel-section-head') || {}).textContent || '';
    const firstRole = (document.querySelector('.panel-cast-role') || {}).textContent || '';
    /* A lifted card must be a link: clicking the first catalogue-backed actor
       opens the person page and closes the player. */
    const clickable = document.querySelectorAll('.panel-cast-item[data-person]').length;
    const first = document.querySelector('.panel-cast-item[data-person]');
    const lifted = [...document.querySelectorAll('.panel-cast-item')]
      .filter((el) => el.classList.contains('is-link')).length;
    if (first) first.click();
    await new Promise((r) => setTimeout(r, 700));
    const afterClick = {
      hash: decodeURIComponent(location.hash),
      open: window.NitratePlayer.isOpen()
    };
    location.hash = '#/home';
    await new Promise((r) => setTimeout(r, 200));
    return {
      error: null, tabs, total: items ? items.length : 0,
      vanPelt: vanPelt ? { name: vanPelt.name, role: vanPelt.role } : null,
      photos, grace6: grace6 ? grace6.role : null,
      s6total: s6 ? s6.length : 0,
      rows, head, firstRole, clickable, lifted, afterClick,
      closed: !window.NitratePlayer.isOpen()
    };
  })()`);
  assert(!r.error, r.error || '');
  assert(r.tabs.includes('Актёры'), 'нет вкладки: ' + r.tabs.join(', '));
  assert(r.total >= 10 && r.total <= 80, 'актёров в серии: ' + r.total);
  /* The list is now the episode's billing block, so a credited regular is
     present even if the plot never names them. */
  assert(r.vanPelt, 'Грейс должна быть в титрах S5E5');
  assert(r.grace6, 'у Грейс нет роли в S6E12');
  assert(r.s6total >= 10, 'актёров в S6E12: ' + r.s6total);
  assert(r.photos / r.total >= 0.5, `с портретом ${r.photos} из ${r.total}`);
  assert(/В серии/.test(r.head), 'заголовок: ' + r.head);
  assert(r.rows > 0 && /Patrick Jane/.test(r.firstRole), 'первая роль: ' + r.firstRole);
  assert(r.clickable > 0 && r.clickable === r.lifted,
    `кликабельных ${r.clickable}, с подъёмом ${r.lifted}`);
  assert(/^#\/person\/\d+/.test(r.afterClick.hash), 'карточка не открыла актёра: ' + r.afterClick.hash);
  assert(!r.afterClick.open, 'плеер остался поверх страницы актёра');
  assert(r.closed, 'плеер не закрылся');
  return `${r.total} актёров, ${r.photos} с портретом, ${r.clickable} кликабельных → ${r.afterClick.hash}`;
});

await check('просмотр сразу отмечает серию, ползунка прозрачности нет', async () => {
  const r = await ev(`(async () => {
    /* A real title page, so the episode cards exist exactly as the user sees
       them behind the player. */
    location.hash = '#/title/454';
    /* /info/454 is a ~600 KB response from the live API and can take tens of
       seconds on a cold connection. Wait for the rendered episode cards. */
    for (let i = 0; i < 300 && !document.querySelector('#ep-grid .ep[data-episode]'); i++) {
      await new Promise((res) => setTimeout(res, 200));
    }
    const cards = [...document.querySelectorAll('#ep-grid .ep[data-episode]')];
    if (!cards.length) return { error: 'нет карточек серий' };
    /* A card with no manual mark: an explicit “not watched” flag overrides the
       position heuristic, so it could never turn watched from progress alone. */
    const card = cards.find((el) => !el.classList.contains('watched') &&
      window.NitrateStore.watchedFlag('454', el.dataset.season, el.dataset.episode) === null);
    if (!card) return { error: 'нет серии без ручной отметки' };
    const season = Number(card.dataset.season);
    const episode = Number(card.dataset.episode);
    const key = '454:' + season + ':' + episode;
    window.NitrateStore.saveProgress(key, {
      id: '454', title: 'Менталист', poster: '', year: 2008, type: 3,
      season, episode, position: 1860, duration: 2400, updatedAt: Date.now()
    });
    await new Promise((res) => setTimeout(res, 250));
    /* 31 minutes watched must paint the card without leaving the page. */
    const watched = card.classList.contains('watched');
    const mark = !!card.querySelector('.ep-mark.on');
    window.NitrateStore.setEpisodeWatched('454', season, episode, false);

    await window.NitratePlayer.open({
      id: 'smoke-panel', title: 'Менталист', originName: 'The Mentalist',
      poster: '', year: 2008, type: 3, cast: [],
      playlist: { title: 'Менталист', video_domains: [], seasons: [{ season: 6, episodes: [
        { episode: 12, episode_label: '12', title: 'The Golden Hammer', duration: 2400, streams: { hls: '' } }
      ] }] },
      season: 6, episode: 12, position: 0
    }).catch(() => {});
    await new Promise((res) => setTimeout(res, 500));
    document.getElementById('btn-settings').click();
    await new Promise((res) => setTimeout(res, 300));
    const body = document.querySelector('.panel-body');
    const text = body ? body.textContent : '';
    const sections = [...document.querySelectorAll('.panel-section-head span')].map((x) => x.textContent);
    const pipBtn = document.getElementById('btn-pip');
    const seekBuf = getComputedStyle(document.getElementById('seek-buffer')).backgroundColor;
    window.NitratePlayer.close();
    await new Promise((res) => setTimeout(res, 150));
    /* Leave no panel chips behind: later checks look at the active chip. */
    const bodyLeft = document.querySelector('.panel-body');
    if (bodyLeft) bodyLeft.innerHTML = '';
    return { error: null, watched, mark, sections, hasOpacity: /Прозрачность меню/.test(text),
      hasBufferRow: /Буфер/.test(text), seekBuf,
      hasPip: !!pipBtn, pipTitle: pipBtn ? pipBtn.title : '' };
  })()`);
  assert(!r.error, r.error || '');
  assert(!r.error, r.error || '');
  assert(r.watched, 'серия не отметилась просмотренной после 31 минуты');
  assert(r.mark, 'галочка на карточке не включилась');
  assert(!r.hasOpacity, 'ползунок «Прозрачность меню» остался в настройках');
  assert(!r.hasBufferRow, 'строка «Буфер» осталась в меню плеера');
  const bufRgb = (r.seekBuf.match(/\d+(\.\d+)?/g) || []).map(Number);
  assert(bufRgb.length >= 3 && bufRgb[1] > bufRgb[0] && bufRgb[1] > bufRgb[2],
    'полоса буфера не зелёная: ' + r.seekBuf);
  assert(!r.sections.includes('Интерфейс'), 'секция «Интерфейс» осталась: ' + r.sections.join(', '));
  assert(r.hasPip, 'кнопки «Картинка в картинке» нет в плеере');
  return 'карточка серии обновилась сразу, буфер ' + r.seekBuf + ', секции: ' + r.sections.join(' / ') + ', PiP: ' + r.pipTitle;
});


await check('масштаб по осям, скорость в «×», автосерия в «Серии»', async () => {
  const r = JSON.parse(await ev(`(async () => {
    await window.NitratePlayer.open({
      id: 'scale-panel', title: 'Менталист', originName: '', poster: '', year: 2008, type: 3, cast: [],
      playlist: { title: 'Менталист', video_domains: [], seasons: [{ season: 6, episodes: [
        { episode: 12, episode_label: '12', title: 'The Golden Hammer', duration: 2400, streams: {} },
        { episode: 13, episode_label: '13', title: 'Black Helicopters', duration: 2400, streams: {} }
      ] }] },
      season: 6, episode: 12, position: 0
    }).catch(() => {});
    for (let i = 0; i < 40 && !window.NitratePlayer.isOpen(); i++) await new Promise((res) => setTimeout(res, 150));
    await new Promise((res) => setTimeout(res, 350));
    document.getElementById('btn-settings').click();
    await new Promise((res) => setTimeout(res, 300));

    const body = document.querySelector('.panel-body');
    const chips = [...body.querySelectorAll('[data-fit]')].map((b) => b.textContent);
    const scaleSection = [...body.querySelectorAll('.panel-section')]
      .find((s) => /Масштаб/.test(s.textContent));
    const scaleHead = scaleSection ? scaleSection.querySelector('.panel-section-head') : null;
    const scaleX = body.querySelector('#scale-x');
    const scaleY = body.querySelector('#scale-y');
    const speedVal = (body.querySelector('#speed-val') || {}).textContent || '';
    const marks = [...body.querySelectorAll('.speed-marks span')].map((s) => s.textContent);
    const autoInVideo = !!body.querySelector('[data-autonext]');

    if (scaleX) { scaleX.value = '50'; scaleX.dispatchEvent(new Event('input')); }
    if (scaleY) { scaleY.value = '-20'; scaleY.dispatchEvent(new Event('input')); }
    const transform = document.getElementById('video').style.transform;
    const outX = (body.querySelector('#scale-x-val') || {}).textContent || '';
    const outY = (body.querySelector('#scale-y-val') || {}).textContent || '';
    const activeCustom = (body.querySelector('[data-fit].active') || {}).textContent || '';
    const chipsAfter = [...body.querySelectorAll('[data-fit]')].map((b) => b.textContent);

    body.querySelector('[data-fit="fill"]').click();
    await new Promise((res) => setTimeout(res, 250));
    const resetTransform = document.getElementById('video').style.transform;
    const outXAfter = (document.querySelector('#scale-x-val') || {}).textContent || '';
    const activeAfter = (document.querySelector('[data-fit].active') || {}).textContent || '';

    document.querySelector('.panel-tab[data-tab="episodes"]').click();
    await new Promise((res) => setTimeout(res, 250));
    const autoInEpisodes = !!document.querySelector('.panel-body [data-autonext]');

    window.NitratePlayer.close();
    await new Promise((res) => setTimeout(res, 250));
    return JSON.stringify({
      chips, hasEm: !!(scaleHead && scaleHead.querySelector('em')),
      hasScaleX: !!scaleX, hasScaleY: !!scaleY, transform,
      outX, outY, activeCustom, chipsAfter, resetTransform, outXAfter, activeAfter,
      speedVal, marks, autoInVideo, autoInEpisodes
    });
  })()`));
  assert(r.hasScaleX && r.hasScaleY, 'ползунков масштаба по осям нет');
  assert(r.chips.join(' / ') === 'По размеру / Убрать полосы / Растянуть',
    'названия масштаба: ' + r.chips.join(' / '));
  assert(!r.hasEm, 'техническая подпись (contain/fill) осталась у масштаба');
  assert(/scale\(1\.5, 0\.8\)/.test(r.transform), 'ползунки не растянули видео: ' + r.transform);
  assert(r.outX === '+50%' && r.outY === '−20%', 'ползунки показывают не смещение: ' + r.outX + ' / ' + r.outY);
  assert(r.activeCustom === 'Своё', 'масштаб ползунками не включил режим «Своё»: ' + r.activeCustom);
  assert(r.chipsAfter.join(' / ') === 'По размеру / Убрать полосы / Растянуть / Своё',
    'чипы после ползунков: ' + r.chipsAfter.join(' / '));
  assert(!r.resetTransform, 'смена режима не сбросила смещение: ' + r.resetTransform);
  assert(r.outXAfter === '0%' && r.activeAfter === 'Растянуть',
    'после «Растянуть»: ' + r.outXAfter + ' / ' + r.activeAfter);
  assert(/×$/.test(r.speedVal), 'скорость не в «×»: ' + r.speedVal);
  assert(r.marks.join(' ') === '0,25× 1× 3×', 'подписи скорости: ' + r.marks.join(' '));
  assert(!r.autoInVideo, '«Следующая серия» осталась во вкладке «Видео»');
  assert(r.autoInEpisodes, '«Следующая серия» не переехала во вкладку «Серии»');
  return `чипы ${r.chips.join('/')}, скорость ${r.speedVal}, видео ${r.transform}`;
});


await check('цвет субтитров применяется к living-стилю', async () => {
  const r = await ev(`(async () => {
    const s = window.NitrateStore.settings();
    window.NitratePlayer.setSettings({ ...s, subtitleColor:'#ffd76a' });
    await new Promise(r => setTimeout(r, 120));
    const box = document.getElementById('subs-box');
    return { hi: box.style.getPropertyValue('--sub-hi'),
             lo: box.style.getPropertyValue('--sub-lo'),
             color: getComputedStyle(box).color };
  })()`);
  assert(r.hi === '#ffd76a', `--sub-hi = ${r.hi}`);
  assert(r.color === 'rgb(255, 215, 106)', `color = ${r.color}`);
  return `${r.hi} / ${r.color}`;
});

await check('караоке-заполнение управляет шириной', async () => {
  const r = await ev(`(() => {
    /* The real #subs-box lives inside a hidden player, so it has no layout box.
       Recreate the same DOM in a visible off-screen host to measure the CSS. */
    const host = document.createElement('div');
    host.style.cssText = 'position:fixed;left:-9999px;top:0;font-size:22px;font-family:"Segoe UI",sans-serif';
    host.innerHTML = '<div class="subs-box"><span class="sub-line">' +
      '<span class="sub-word" style="--fill:0.5"><span class="sub-base">Проверка</span>' +
      '<span class="sub-fill" data-text="Проверка"></span></span></span></div>';
    document.body.appendChild(host);
    const w = host.querySelector('.sub-word');
    const f = host.querySelector('.sub-fill');
    const ww = parseFloat(getComputedStyle(w).width);
    const fw = parseFloat(getComputedStyle(f).width);
    host.remove();
    return { ww, fw, ratio: ww ? fw / ww : 0 };
  })()`);
  assert(r.ww > 0, 'слово не имеет ширины');
  assert(r.ratio > 0.42 && r.ratio < 0.58, `коэффициент заполнения ${r.ratio}`);
  return `fill 50% → ${(r.ratio * 100).toFixed(1)}% ширины`;
});

await check('слайдеры субтитров обновляют значение справа', async () => {
  const r = JSON.parse(await ev(`(async () => {
    await window.NitratePlayer.open({
      id: 'sub-range', title: 'Менталист', originName: '', poster: '', year: 2008, type: 3, cast: [],
      playlist: { title: 'Менталист', video_domains: [], seasons: [{ season: 6, episodes: [
        { episode: 12, episode_label: '12', title: 'The Golden Hammer', duration: 2400, streams: {} }
      ] }] },
      season: 6, episode: 12, position: 0
    }).catch(() => {});
    for (let i = 0; i < 40 && !window.NitratePlayer.isOpen(); i++) {
      await new Promise((res) => setTimeout(res, 150));
    }
    document.getElementById('btn-settings').click();
    await new Promise((res) => setTimeout(res, 250));
    const tab = document.querySelector('.panel-tab[data-tab="subs"]');
    if (!tab) return JSON.stringify({ error: 'нет вкладки «Субтитры»' });
    tab.click();
    await new Promise((res) => setTimeout(res, 250));
    const sliders = [...document.querySelectorAll('[data-subrange]')];
    if (!sliders.length) return JSON.stringify({ error: 'нет слайдеров' });
    const errorsBefore = (window.__smokeErrors || []).length;
    const rows = [];
    for (const input of sliders) {
      const key = input.dataset.subrange;
      const out = document.getElementById('sub-' + key + '-val');
      const before = out ? out.textContent : '';
      const min = Number(input.min);
      const max = Number(input.max);
      const value = Number(input.value) < max ? max : min;
      input.value = String(value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((res) => setTimeout(res, 40));
      rows.push({ key, before, after: out ? out.textContent : '', value });
    }
    await new Promise((res) => setTimeout(res, 350));
    const persisted = window.NitrateStore.settings();
    const errorsAfter = (window.__smokeErrors || []).length;
    window.NitratePlayer.close();
    await new Promise((res) => setTimeout(res, 200));
    /* Leave no chips from the subtitle panel behind: later checks look at the
       active chip in the catalogue and would match the hidden font chip. */
    const panelLeft = document.querySelector('.panel-body');
    if (panelLeft) panelLeft.innerHTML = '';
    return JSON.stringify({
      error: null, rows, errorsBefore, errorsAfter,
      persisted: {
        subtitleBg: persisted.subtitleBg,
        subtitlePad: persisted.subtitlePad,
        subtitleSize: persisted.subtitleSize,
        subtitleDelay: persisted.subtitleDelay,
        subtitleWeight: persisted.subtitleWeight,
        subtitleSat: persisted.subtitleSat,
        subtitleOutline: persisted.subtitleOutline,
        subtitlePosPct: persisted.subtitlePosPct,
        subtitleWidth: persisted.subtitleWidth,
        subtitleLine: persisted.subtitleLine
      }
    });
  })()`));
  assert(!r.error, r.error || '');
  assert(r.rows.length >= 6, 'слайдеров: ' + r.rows.length);
  const stale = r.rows.filter((row) => !row.after || row.after === row.before);
  assert(stale.length === 0, 'подпись не обновилась: ' + stale.map((row) => `${row.key}: ${row.before}`).join(', '));
  assert(r.errorsAfter === r.errorsBefore, 'движение слайдера дало ошибку в консоли');
  /* `persistSubSoon` debounces globally, so the last moved slider is the one
     that lands; the label fix must not break that save path. */
  const last = r.rows[r.rows.length - 1];
  assert(Number(r.persisted[last.key]) === last.value,
    `значение ${last.key} не сохранилось: ` + JSON.stringify(r.persisted));
  return `${r.rows.length} слайдеров, ${r.rows.map((row) => row.key + '→' + row.after).join(', ')}`;
});

await check('компактное окно: поверх всех, оси независимы, пин работает', async () => {
  const r = await ev(`(async () => {
    await window.NitratePlayer.open({
      id: 'pip-smoke', title: 'Менталист', originName: 'The Mentalist',
      poster: '', year: 2008, type: 3, cast: [],
      playlist: { title: 'Менталист', video_domains: [], seasons: [{ season: 6, episodes: [
        { episode: 12, episode_label: '12', title: 'The Golden Hammer', duration: 2400, streams: {} }
      ] }] },
      season: 6, episode: 12, position: 0
    }).catch(() => {});
    for (let i = 0; i < 40 && !window.NitratePlayer.isOpen(); i++) await new Promise((res) => setTimeout(res, 150));
    await new Promise((res) => setTimeout(res, 400));
    const before = [outerWidth, outerHeight];
    document.getElementById('btn-pip').click();
    for (let i = 0; i < 30 && !document.body.classList.contains('pip-mode'); i++) {
      await new Promise((res) => setTimeout(res, 150));
    }
    const state = await window.nitrate.pip.state();
    const small = [outerWidth, outerHeight];
    /* Mouse motion anywhere must keep the bar hidden; only a click wakes it. */
    const idleProbe = await (async () => {
      const pl = document.getElementById('player');
      pl.classList.add('idle');
      pl.dispatchEvent(new MouseEvent('mousemove', { clientY: Math.round(innerHeight / 2), bubbles: true }));
      await new Promise((res) => setTimeout(res, 120));
      const middle = pl.classList.contains('idle');
      pl.dispatchEvent(new MouseEvent('mousemove', { clientY: innerHeight - 10, bubbles: true }));
      pl.dispatchEvent(new MouseEvent('mousemove', { clientY: 6, bubbles: true }));
      await new Promise((res) => setTimeout(res, 120));
      const edges = pl.classList.contains('idle');
      pl.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await new Promise((res) => setTimeout(res, 160));
      const click = !pl.classList.contains('idle');
      return { middle, edges, click };
    })();
    /* Only the width is changed: the height must stay exactly as it was. */
    window.resizeTo(620, small[1]);
    await new Promise((res) => setTimeout(res, 600));
    const free = [outerWidth, outerHeight];
    /* The opacity slider belongs to the compact mode only. */
    const slider = document.getElementById('opacity');
    const wrap = document.querySelector('.opacity-wrap');
    const wrapBox = wrap.getBoundingClientRect();
    slider.value = '60';
    slider.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise((res) => setTimeout(res, 350));
    const opacity = await window.nitrate.pip.state();
    const sliderInfo = {
      visible: getComputedStyle(wrap).display !== 'none',
      fits: wrapBox.width > 40 && wrapBox.right <= innerWidth + 1,
      value: slider.value
    };
    document.getElementById('btn-pin').click();
    await new Promise((res) => setTimeout(res, 500));
    const unpinned = await window.nitrate.pip.state();
    /* Leave the mode and come back: the size and the unpinned state must stick. */
    document.getElementById('btn-pip').click();
    for (let i = 0; i < 30 && document.body.classList.contains('pip-mode'); i++) {
      await new Promise((res) => setTimeout(res, 150));
    }
    await new Promise((res) => setTimeout(res, 300));
    document.getElementById('btn-pip').click();
    for (let i = 0; i < 30 && !document.body.classList.contains('pip-mode'); i++) {
      await new Promise((res) => setTimeout(res, 150));
    }
    await new Promise((res) => setTimeout(res, 400));
    const again = await window.nitrate.pip.state();
    const againSize = [outerWidth, outerHeight];
    document.getElementById('btn-pin').click();
    await new Promise((res) => setTimeout(res, 500));
    const pinned = await window.nitrate.pip.state();
    document.getElementById('btn-pip').click();
    for (let i = 0; i < 30 && document.body.classList.contains('pip-mode'); i++) {
      await new Promise((res) => setTimeout(res, 150));
    }
    await new Promise((res) => setTimeout(res, 300));
    const after = [outerWidth, outerHeight];
    const pipMode = document.body.classList.contains('pip-mode');
    const sliderAfter = getComputedStyle(document.querySelector('.opacity-wrap')).display;
    window.NitratePlayer.close();
    await new Promise((res) => setTimeout(res, 300));
    return { error: null, before, small, free, state, idleProbe, opacity, sliderInfo, unpinned, again, againSize, pinned, after, pipMode, sliderAfter };
  })()`);
  assert(!r.error, r.error || '');
  assert(r.idleProbe.middle && r.idleProbe.edges && r.idleProbe.click,
    'бар реагирует на движение мыши: ' + JSON.stringify(r.idleProbe));
  assert(r.sliderInfo.visible && r.sliderInfo.fits, 'ползунок прозрачности не виден или не влезает: ' + JSON.stringify(r.sliderInfo));
  assert(Math.abs(r.opacity.opacity - 0.6) <= 0.02, 'прозрачность не применилась: ' + r.opacity.opacity);
  assert(r.state && r.state.active && r.state.alwaysOnTop, 'окно не закрепилось поверх всех');
  assert(r.small[0] < r.before[0] && r.small[1] < r.before[1], 'окно не сжалось: ' + r.small.join('x'));
  assert(Math.abs(r.free[0] - 620) <= 20, 'ширина не применилась: ' + r.free[0]);
  assert(Math.abs(r.free[1] - r.small[1]) <= 2, 'высота поехала вместе с шириной: ' + r.small[1] + ' → ' + r.free[1]);
  assert(r.unpinned && !r.unpinned.alwaysOnTop, 'пин не отключается');
  assert(r.again && !r.again.alwaysOnTop, 'открепление не запомнилось после выхода и повторного входа');
  assert(Math.abs(r.againSize[0] - 620) <= 20, 'ширина не запомнилась: ' + r.againSize[0]);
  assert(r.pinned && r.pinned.alwaysOnTop, 'пин не включается обратно');
  assert(!r.pipMode, 'режим не выключился');
  assert(r.sliderAfter === 'none', 'ползунок прозрачности остался вне PiP: ' + r.sliderAfter);
  assert(Math.abs(r.after[0] - r.before[0]) <= 2 && Math.abs(r.after[1] - r.before[1]) <= 2,
    'окно не вернулось к прежнему размеру: ' + r.before.join('x') + ' → ' + r.after.join('x'));
  let saved = 'файл не проверялся';
  if (process.env.NITRATE_USER_DATA) {
    const file = path.join(process.env.NITRATE_USER_DATA, 'pip-state.json');
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert(Math.abs(data.rect.width - r.againSize[0]) <= 4, 'pip-state.json: ширина ' + data.rect.width);
    assert(data.alwaysOnTop === true, 'pip-state.json: пин не сохранился');
    assert(Math.abs(data.opacity - 0.6) <= 0.02, 'pip-state.json: прозрачность ' + data.opacity);
    saved = `${data.rect.width}x${data.rect.height}, пин ${data.alwaysOnTop}, прозрачность ${data.opacity}`;
  }
  return `480→${r.small.join('x')}, бар только по клику, прозрачность ${r.opacity.opacity}, ширина 620 при той же высоте, пин вкл/выкл, повторный вход держит размер и пин, возврат ${r.after.join('x')} (${saved})`;
});

await check('вход в компакт из развёрнутого окна не раздувает его', async () => {
  const r = await ev(`(async () => {
    window.nitrate.win.toggleMaximize();
    await new Promise((res) => setTimeout(res, 900));
    const before = [outerWidth, outerHeight];
    const t0 = performance.now();
    await window.nitrate.pip.enter();
    const enterMs = Math.round(performance.now() - t0);
    await new Promise((res) => setTimeout(res, 800));
    const small = [outerWidth, outerHeight];
    const pos = [screenX, screenY];
    await window.nitrate.pip.exit();
    await new Promise((res) => setTimeout(res, 900));
    const after = [outerWidth, outerHeight];
    window.nitrate.win.toggleMaximize();
    await new Promise((res) => setTimeout(res, 700));
    return { error: null, before, enterMs, small, pos, after };
  })()`);
  assert(!r.error, r.error || '');
  assert(r.enterMs <= 300, 'вход в компакт занял ' + r.enterMs + ' мс');
  assert(r.small[0] < r.before[0] - 40 && r.small[1] < r.before[1] - 40,
    'компакт открылся размером с развёрнутое окно: ' + r.small.join('x') + ' при ' + r.before.join('x'));
  assert(r.small[0] <= 1100, 'компакт слишком широкий: ' + r.small[0]);
  assert(Math.abs(r.after[0] - r.before[0]) <= 4, 'развёрнутое окно не вернулось: ' + r.after.join('x'));
  return `вход ${r.enterMs} мс: развёрнуто ${r.before.join('x')} → компакт ${r.small.join('x')} @ ${r.pos.join(',')} → обратно ${r.after.join('x')}`;
});

await check('полный экран и компакт выключают друг друга', async () => {
  const setFull = async (on) => {
    await ev(`window.nitrate.win.fullscreen(${on})`);
    await sleep(1100);
  };
  const opened = JSON.parse(await ev(`(async () => {
    await window.NitratePlayer.open({
      id: 'pip-f11', title: 'Менталист', originName: '', poster: '', year: 2008, type: 3, cast: [],
      playlist: { title: 'Менталист', video_domains: [], seasons: [{ season: 6, episodes: [
        { episode: 12, episode_label: '12', title: 'The Golden Hammer', duration: 2400, streams: {} }
      ] }] },
      season: 6, episode: 12, position: 0
    }).catch(() => {});
    for (let i = 0; i < 40 && !window.NitratePlayer.isOpen(); i++) await new Promise((res) => setTimeout(res, 150));
    await new Promise((res) => setTimeout(res, 400));
    document.getElementById('btn-pip').click();
    for (let i = 0; i < 30 && !document.body.classList.contains('pip-mode'); i++) {
      await new Promise((res) => setTimeout(res, 120));
    }
    await new Promise((res) => setTimeout(res, 500));
    return JSON.stringify({
      pipMode: document.body.classList.contains('pip-mode'),
      active: (await window.nitrate.pip.state()).active,
      size: [outerWidth, outerHeight]
    });
  })()`));
  assert(opened.pipMode && opened.active && opened.size[0] < 1200, 'компакт не включился: ' + JSON.stringify(opened));

  await setFull(true);
  const fromF11 = JSON.parse(await ev(`(async () => JSON.stringify({
    pipMode: document.body.classList.contains('pip-mode'),
    active: (await window.nitrate.pip.state()).active,
    size: [outerWidth, outerHeight]
  }))()`));
  assert(!fromF11.pipMode && !fromF11.active, 'F11 не выключил компакт: ' + JSON.stringify(fromF11));
  assert(fromF11.size[0] >= 1400 && fromF11.size[1] >= 1000, 'F11 не развернул окно: ' + fromF11.size.join('x'));

  /* Second F11 leaves fullscreen for the normal window: the compact mode must
     not come back on its own. */
  await setFull(false);
  const backRound = JSON.parse(await ev(`(async () => JSON.stringify({
    pipMode: document.body.classList.contains('pip-mode'),
    active: (await window.nitrate.pip.state()).active,
    size: [outerWidth, outerHeight]
  }))()`));
  assert(!backRound.pipMode && !backRound.active, 'F11 вернул компакт: ' + JSON.stringify(backRound));
  assert(backRound.size[1] < 1000, 'окно осталось на весь экран: ' + backRound.size.join('x'));

  /* The opposite direction: entering the compact window from fullscreen. */
  await setFull(true);
  const backToPip = JSON.parse(await ev(`(async () => {
    document.getElementById('btn-pip').click();
    for (let i = 0; i < 30 && !document.body.classList.contains('pip-mode'); i++) {
      await new Promise((res) => setTimeout(res, 120));
    }
    await new Promise((res) => setTimeout(res, 700));
    return JSON.stringify({
      pipMode: document.body.classList.contains('pip-mode'),
      active: (await window.nitrate.pip.state()).active,
      size: [outerWidth, outerHeight]
    });
  })()`));
  assert(backToPip.pipMode && backToPip.active && backToPip.size[0] < 1200,
    'компакт не выключил полный экран: ' + JSON.stringify(backToPip));

  /* Leaving the compact that came from fullscreen brings the big screen back. */
  const exited = JSON.parse(await ev(`(async () => {
    document.getElementById('btn-pip').click();
    for (let i = 0; i < 30 && document.body.classList.contains('pip-mode'); i++) {
      await new Promise((res) => setTimeout(res, 120));
    }
    await new Promise((res) => setTimeout(res, 900));
    return JSON.stringify({
      active: (await window.nitrate.pip.state()).active,
      size: [outerWidth, outerHeight]
    });
  })()`));
  assert(!exited.active, 'компакт не выключился');
  await setFull(false);
  const home = JSON.parse(await ev(`(async () => {
    window.NitratePlayer.close();
    await new Promise((res) => setTimeout(res, 400));
    return JSON.stringify({ pipMode: document.body.classList.contains('pip-mode'), size: [outerWidth, outerHeight] });
  })()`));
  assert(!home.pipMode && home.size[1] < 1000, 'окно не вернулось в оконный режим: ' + home.size.join('x'));
  return `компакт ${opened.size.join('x')} → F11 ${fromF11.size.join('x')} → второй F11 ${backRound.size.join('x')} → из полного ${backToPip.size.join('x')} → оконный ${home.size.join('x')}`;
});


await check('клавиши F и C в компактном окне', async () => {
  const opened = JSON.parse(await ev(`(async () => {
    await window.NitratePlayer.open({
      id: 'pip-keys', title: 'Менталист', originName: '', poster: '', year: 2008, type: 3, cast: [],
      playlist: { title: 'Менталист', video_domains: [], seasons: [{ season: 6, episodes: [
        { episode: 12, episode_label: '12', title: 'The Golden Hammer', duration: 2400, streams: {} }
      ] }] },
      season: 6, episode: 12, position: 0
    }).catch(() => {});
    for (let i = 0; i < 40 && !window.NitratePlayer.isOpen(); i++) await new Promise((res) => setTimeout(res, 150));
    await new Promise((res) => setTimeout(res, 400));
    document.getElementById('btn-pip').click();
    for (let i = 0; i < 30 && !document.body.classList.contains('pip-mode'); i++) {
      await new Promise((res) => setTimeout(res, 120));
    }
    await new Promise((res) => setTimeout(res, 500));
    /* C must not open the drawer over the mini player. */
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', bubbles: true }));
    await new Promise((res) => setTimeout(res, 300));
    return JSON.stringify({
      pipMode: document.body.classList.contains('pip-mode'),
      panelHidden: document.getElementById('player-panel').hidden
    });
  })()`));
  assert(opened.pipMode, 'компакт не включился');
  assert(opened.panelHidden, 'C открыла меню поверх компактного окна');

  /* F is the same fullscreen as F11: it leaves the compact window. */
  await ev(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', bubbles: true }))`);
  await sleep(1200);
  const withF = JSON.parse(await ev(`(async () => JSON.stringify({
    pipMode: document.body.classList.contains('pip-mode'),
    active: (await window.nitrate.pip.state()).active,
    full: document.body.classList.contains('is-fullscreen'),
    size: [outerWidth, outerHeight]
  }))()`));
  assert(!withF.pipMode && !withF.active, 'F не выключила компакт: ' + JSON.stringify(withF));
  assert(withF.full && withF.size[1] >= 1000, 'F не включила полный экран: ' + JSON.stringify(withF));

  await ev(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', bubbles: true }))`);
  await sleep(1200);
  const home = JSON.parse(await ev(`(async () => {
    window.NitratePlayer.close();
    await new Promise((res) => setTimeout(res, 400));
    return JSON.stringify({
      full: document.body.classList.contains('is-fullscreen'),
      pipMode: document.body.classList.contains('pip-mode'),
      size: [outerWidth, outerHeight]
    });
  })()`));
  assert(!home.full && !home.pipMode && home.size[1] < 1000, 'F не вернула оконный режим: ' + JSON.stringify(home));
  return `C не открыла меню, F ${withF.size.join('x')} → ${home.size.join('x')}`;
});


await check('без входа в Lift нет поддельного профиля', async () => {
  const r = JSON.parse(await ev(`(async () => {
    location.hash = '#/settings?tab=integrations';
    await new Promise((res) => setTimeout(res, 900));
    const card = document.getElementById('account-card');
    return JSON.stringify({
      hasForm: !!document.getElementById('acc-login'),
      hasLogout: !!document.getElementById('acc-logout'),
      hasIntegrations: !!document.querySelector('[data-settings-panel="integrations"]:not([hidden])'),
      cardVisible: !!(card && card.closest('.settings-panel') && !card.closest('.settings-panel').hidden),
      localNote: !!document.querySelector('.account-local'),
      chip: (document.getElementById('nav-account-name') || {}).textContent,
      sub: (document.getElementById('nav-account-sub') || {}).textContent
    });
  })()`));
  assert(r.hasForm, 'формы входа нет');
  assert(r.hasIntegrations && r.cardVisible, 'карточка аккаунта Lift не на вкладке Интеграции');
  assert(!r.hasLogout, 'показана кнопка «Выйти» без входа в Lift');
  assert(!r.localNote, 'лишняя пометка о локальных данных');
  assert(r.chip === 'Войти' && r.sub === 'вход в Lift',
    'значок аккаунта притворяется входом: ' + r.chip + ' / ' + r.sub);
  return `форма без «Выйти», значок «${r.chip} · ${r.sub}»`;
});


await check('подборка «Шедевр» собирается из каталога', async () => {
  const r = await ev(`(async () => {
    location.hash = '#/home';
    await new Promise((r) => setTimeout(r, 250));
    location.hash = '#/catalog/films';
    for (let i = 0; i < 60 && !document.querySelector('[data-filter="genre"]'); i++) {
      await new Promise((r) => setTimeout(r, 150));
    }
    const chip = [...document.querySelectorAll('.chips .chip')].find((b) => b.textContent.trim() === 'Шедевр');
    if (!chip) return { error: 'нет чипа «Шедевр», hash=' + decodeURIComponent(location.hash) };
    chip.click();
    /* The shelf resolves 65 names on a cold cache and paints batch by batch. */
    for (let i = 0; i < 200; i++) {
      await new Promise((r) => setTimeout(r, 200));
      if (document.querySelectorAll('.mp-block .card').length >= 30) break;
    }
    const sections = [...document.querySelectorAll('.mp-block')].map((b) => ({
      title: (b.querySelector('.section-title') || {}).textContent,
      count: b.querySelectorAll('.card').length
    }));
    const titles = [...document.querySelectorAll('.mp-block .card-title')].map((e) => e.textContent);
    const out = {
      error: null,
      hash: decodeURIComponent(location.hash),
      sections,
      total: titles.length,
      hasDexter: titles.some((t) => t.includes('Декстер')),
      hasMentalist: titles.some((t) => t.includes('Менталист')),
      active: [...document.querySelectorAll('.chips .chip.active')].map((b) => b.textContent.trim()),
      genre: (document.querySelector('[data-filter="genre"]') || {}).value
    };
    location.hash = '#/home';
    await new Promise((r) => setTimeout(r, 200));
    return out;
  })()`);
  assert(!r.error, r.error || '');
  assert(/genre=Шедевр/.test(r.hash), 'hash: ' + r.hash);
  assert(r.sections.length === 2, 'разделов: ' + r.sections.length);
  assert(r.total >= 30, 'карточек: ' + r.total);
  assert(r.hasDexter && r.hasMentalist, 'нет Декстера или Менталиста');
  assert(r.active.join() === 'Шедевр', 'активный чип: ' + r.active.join(', '));
  assert(r.genre === 'Шедевр', 'жанр в селекторе: ' + r.genre);
  return `${r.total} карточек, разделы ${r.sections.map((s) => s.title + ' ' + s.count).join(' / ')}`;
});

await check('В ролях на странице фильма — те же карточки, что в плеере', async () => {
  const r = await ev(`(async () => {
    if (window.NitratePlayer && window.NitratePlayer.isOpen()) {
      window.NitratePlayer.close();
      await new Promise((res) => setTimeout(res, 600));
    }
    location.hash = '#/title/454';
    for (let i = 0; i < 400 && !document.querySelector('.cast-row .cast-card'); i++) {
      await new Promise((res) => setTimeout(res, 200));
    }
    const cards = [...document.querySelectorAll('.cast-row .cast-card')];
    if (!cards.length) return { error: 'нет карточек «В ролях»' };
    const first = cards[0];
    const wrap = first.querySelector('.cast-photo-wrap');
    const wr = wrap ? wrap.getBoundingClientRect() : { width: 0, height: 0 };
    const id = first.dataset.id;
    const radius = getComputedStyle(first).borderRadius;
    const ratio = wr.width ? wr.height / wr.width : 0;
    const initials = !!first.querySelector('.cast-initials');
    const hasRole = !!first.querySelector('.cast-role');
    first.click();
    await new Promise((res) => setTimeout(res, 500));
    const hash = location.hash;
    location.hash = '#/home';
    await new Promise((res) => setTimeout(res, 250));
    return {
      error: null,
      total: cards.length,
      linked: cards.filter((c) => c.dataset.action === 'person' && /^\\d+$/.test(c.dataset.id || '')).length,
      initials,
      ratio,
      radius,
      hasRole,
      id,
      hash
    };
  })()`);
  assert(!r.error, r.error || '');
  assert(r.total >= 6, 'карточек «В ролях»: ' + r.total);
  assert(r.linked === r.total, `со ссылкой ${r.linked} из ${r.total}`);
  assert(r.ratio > 1.25 && r.ratio < 1.45, 'портрет не 3:4, отношение ' + r.ratio.toFixed(2));
  assert(/^12px/.test(r.radius), 'радиус карточки: ' + r.radius);
  assert(r.hasRole, 'у карточки нет роли');
  assert(r.hash === '#/person/' + r.id, 'карточка ведёт в ' + r.hash);
  return `${r.total} карточек, портрет 3:4, → ${r.hash}`;
});

await check('«Лучшее» листается по горизонтали', async () => {
  const r = await ev(`(async () => {
    const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
    location.hash = '#/person/13679';
    /* The profile paints from /person/{id}, then resolves Wikidata credits and
       matches up to 70 catalogue titles. On a cold, slow connection that can
       take minutes; the check itself is about the shelf, not the wait. */
    for (let i = 0; i < 720 && !document.querySelector('#person-best .card'); i++) await sleep(250);
    const best = document.querySelector('#person-best');
    const scroll = best && best.querySelector('.row-scroll');
    if (!scroll) {
      return {
        error: 'нет полки «Лучшее»: ' + JSON.stringify({
          page: !!document.querySelector('.person-page'),
          sub: (document.querySelector('#person-projects-sub') || {}).textContent || '',
          empty: (document.querySelector('.empty-title') || {}).textContent || '',
          skeleton: !!document.querySelector('.skeleton')
        }),
        page: !!document.querySelector('.person-page'),
        sub: (document.querySelector('#person-projects-sub') || {}).textContent || '',
        empty: (document.querySelector('.empty-title') || {}).textContent || '',
        skeleton: !!document.querySelector('.skeleton')
      };
    }
    const wrap = scroll.parentElement;
    const next = wrap.querySelector('.row-nav.next');
    const cards = [...scroll.querySelectorAll('.card')];
    const tops = cards.map((c) => Math.round(c.getBoundingClientRect().top));
    const view = document.getElementById('view');
    const pageBefore = view.scrollTop;
    const leftBefore = scroll.scrollLeft;
    const max = scroll.scrollWidth - scroll.clientWidth;
    if (!next) return { error: 'у полки нет стрелки', wrapped: wrap.classList.contains('row-wrap') };
    next.click();
    await sleep(700);
    const last = cards[cards.length - 1].getBoundingClientRect();
    const box = scroll.getBoundingClientRect();
    return {
      error: null,
      cards: cards.length,
      wrapped: wrap.classList.contains('row-wrap'),
      singleRow: tops.every((top) => top === tops[0]),
      overflow: max > 20,
      leftBefore, leftAfter: Math.round(scroll.scrollLeft), max: Math.round(max),
      lastVisible: last.right <= box.right + 1 && last.bottom <= box.bottom + 1,
      pageBefore, pageAfter: view.scrollTop
    };
  })()`);
  assert(!r.error, r.error || '');
  assert(r.wrapped, 'полка не в .row-wrap');
  assert(r.cards >= 3, 'карточек «Лучшее»: ' + r.cards);
  assert(r.singleRow, 'карточки идут не одной строкой');
  assert(r.overflow, 'полка не переполнена по горизонтали — нечего листать');
  assert(r.leftAfter > r.leftBefore + 100, `стрелка не пролистала: ${r.leftBefore} → ${r.leftAfter}`);
  assert(r.leftAfter >= r.max - 2, `полка не доехала до конца: ${r.leftAfter} из ${r.max}`);
  assert(r.lastVisible, 'последняя карточка осталась за краем');
  assert(r.pageAfter === r.pageBefore, `полка дёрнула страницу по вертикали: ${r.pageBefore} → ${r.pageAfter}`);
  return `${r.cards} карточек, ${r.leftBefore}→${r.leftAfter} из ${r.max}, страница на месте`;
});

await check('нет ошибок в консоли', async () => {
  const errs = await ev(`JSON.stringify(window.__smokeErrors || [])`);
  const list = JSON.parse(errs);
  assert(list.length === 0, list.join('; '));
});

// Restore whatever the user had selected before the test.
await ev(`window.NitrateStore.patchSettings(${JSON.stringify(JSON.parse(original))})`);
await cleanup();

const failed = results.filter((r) => !r.ok).length;
console.log(`\nИтого: ${results.length - failed}/${results.length} проверок пройдено`);
process.exit(failed ? 1 : 0);
