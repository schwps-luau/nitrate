/* Renders the Nitrate app icon (an eclipsed sun — "blackout" solar system)
   with Chromium itself, then writes assets/icon.png and assets/icon.ico.

   Run:  npx electron tools/make-icon.js

   Small sizes get a simplified variant: at 16 px the soft corona and the
   hairline orbit turn to mush, so they are dropped and the rim is thickened. */

const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

const SIZE = 1024;
const ROOT = path.join(__dirname, '..');

const defs = `
  <defs>
    <linearGradient id="rim" x1="30%" y1="12%" x2="78%" y2="92%">
      <stop offset="0" stop-color="#ffffff" stop-opacity=".10"/>
      <stop offset=".42" stop-color="#ffffff" stop-opacity=".52"/>
      <stop offset="1" stop-color="#ffffff" stop-opacity="1"/>
    </linearGradient>
    <radialGradient id="hole" cx="42%" cy="34%" r="78%">
      <stop offset="0" stop-color="#0c0e13"/>
      <stop offset="1" stop-color="#020305"/>
    </radialGradient>
    <filter id="glow" x="-45%" y="-45%" width="190%" height="190%">
      <feGaussianBlur stdDeviation="8"/>
    </filter>
  </defs>`;

/* 48 px and up: soft corona, thin orbit, planet on the path. */
const svgFull = `<svg viewBox="0 0 256 256" xmlns="http://www.w3.org/2000/svg" style="display:block;width:100%;height:100%">
  ${defs}
  <circle cx="128" cy="128" r="97" fill="none" stroke="#ffffff" stroke-opacity=".10" stroke-width="1.6"/>
  <circle cx="128" cy="128" r="66" fill="none" stroke="#ffffff" stroke-opacity=".30" stroke-width="12" filter="url(#glow)"/>
  <circle cx="128" cy="128" r="58" fill="url(#hole)"/>
  <circle cx="128" cy="128" r="63.5" fill="none" stroke="url(#rim)" stroke-width="9"/>
  <circle cx="202" cy="67" r="9" fill="#f2f4f7"/>
</svg>`;

/* 32 px and below: one thick rim, a black core, a readable planet. */
const svgSmall = `<svg viewBox="0 0 256 256" xmlns="http://www.w3.org/2000/svg" style="display:block;width:100%;height:100%">
  ${defs}
  <circle cx="128" cy="128" r="64" fill="none" stroke="url(#rim)" stroke-width="24"/>
  <circle cx="128" cy="128" r="52" fill="#04050a"/>
  <circle cx="205" cy="63" r="17" fill="#f2f4f7"/>
</svg>`;

function buildIco(items) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);          // 1 = icon
  header.writeUInt16LE(items.length, 4);
  const dir = Buffer.alloc(16 * items.length);
  let offset = 6 + dir.length;
  items.forEach((item, i) => {
    const b = i * 16;
    dir.writeUInt8(item.size >= 256 ? 0 : item.size, b + 0);
    dir.writeUInt8(item.size >= 256 ? 0 : item.size, b + 1);
    dir.writeUInt8(0, b + 2);          // palette
    dir.writeUInt8(0, b + 3);          // reserved
    dir.writeUInt16LE(1, b + 4);       // planes
    dir.writeUInt16LE(32, b + 6);      // bits per pixel
    dir.writeUInt32LE(item.png.length, b + 8);
    dir.writeUInt32LE(offset, b + 12);
    offset += item.png.length;
  });
  return Buffer.concat([header, dir, ...items.map((i) => i.png)]);
}

app.disableHardwareAcceleration();

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    x: -4000,
    y: -4000,
    width: SIZE,
    height: SIZE,
    show: true,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    useContentSize: true,
    skipTaskbar: true,
    focusable: false,
    webPreferences: { backgroundThrottling: false }
  });
  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(
    '<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;padding:0;background:transparent;overflow:hidden}</style></head><body></body></html>'
  ));

  const shot = async (size, svg) => {
    const radius = Math.round(size * 0.225);
    await win.webContents.executeJavaScript(`
      document.body.innerHTML = '<div style="width:${size}px;height:${size}px;border-radius:${radius}px;overflow:hidden;' +
        'background:radial-gradient(115% 115% at 28% 16%, #22262e 0%, #111419 46%, #07080b 100%)">' +
        ${JSON.stringify(svg)} + '</div>';
    `);
    await new Promise((r) => setTimeout(r, 140));
    const img = await win.webContents.capturePage({ x: 0, y: 0, width: size, height: size });
    const png = img.toPNG();
    if (!png || !png.length) throw new Error('пустой снимок иконки ' + size);
    return png;
  };

  const big = await shot(SIZE, svgFull);
  fs.writeFileSync(path.join(ROOT, 'assets', 'icon.png'), big);

  const items = [];
  for (const size of [256, 128, 64, 48]) items.push({ size, png: await shot(size, svgFull) });
  for (const size of [32, 24, 16]) items.push({ size, png: await shot(size, svgSmall) });

  fs.writeFileSync(path.join(ROOT, 'assets', 'icon.ico'), buildIco(items));

  console.log('icon.png', big.length, 'bytes');
  console.log('icon.ico', items.map((i) => i.size).join('/'), 'written');
  win.destroy();
  app.quit();
}).catch((err) => {
  console.error(err);
  app.exit(1);
});
