import { createRequire } from 'node:module';
import fs from 'node:fs';
// В7: под обычным Node пакет 'electron' отдаёт путь к исполняемому файлу, а не
// API — скрипт требует настоящий Electron: запуск через `npm run icon`
let electronModule;
try {
  electronModule = createRequire(import.meta.url)('electron');
} catch (e) {
  console.error('Generation requires Electron API: run npm run icon (electron scripts/icon-render.mjs), plain node cannot work.');
  process.exit(1);
}
if (typeof electronModule === 'string' || !electronModule || typeof electronModule.app !== 'object') {
  console.error('Генерация иконки требует Electron API: запускайте `npm run icon` (electron scripts/icon-render.mjs), напрямую node работать не может.');
  process.exit(1);
}
const { app, BrowserWindow } = electronModule;
import path from 'node:path';

const root = path.resolve(path.dirname(process.argv[1] ?? '.'), '..');
const buildDir = path.join(root, 'build');
// исходник логотипа лежит в репозитории: генерация должна повторяться в любой среде (1.11)
const logoPath = path.join(root, 'resources', 'icon.svg');
const sizes = [512, 256, 128, 64, 48, 32, 24, 16];

if (!fs.existsSync(logoPath)) {
  console.error(`не найден исходник логотипа: ${logoPath}`);
  process.exit(1);
}
const svg = fs.readFileSync(logoPath, 'utf8')
  .replace(/width="\d+"/, 'width="100%"')
  .replace(/height="\d+"/, 'height="100%"');

const page = (px) => `<html><body style="margin:0;padding:0;background:transparent;overflow:hidden">
<div style="width:${px}px;height:${px}px">${svg}</div>
</body></html>`;

const run = async () => {
  await app.whenReady();
  const win = new BrowserWindow({ show: false, frame: false, transparent: true, width: 512, height: 512 });
  const pngs = new Map();
  for (const size of sizes) {
    win.setContentSize(size, size);
    await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(page(size)));
    await new Promise((r) => setTimeout(r, 120));
    const image = await win.capturePage();
    pngs.set(size, image.toPNG());
    fs.writeFileSync(path.join(buildDir, size === 512 ? 'icon.png' : `icon-${size}.png`), image.toPNG());
    console.log(`icon ${size}px готов`);
  }
  win.destroy();

  const entries = sizes.filter((s) => s < 512).map((size) => ({ size, data: pngs.get(size) }));
  const count = entries.length;
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(count, 4);
  const dir = Buffer.alloc(16 * count);
  let offset = 6 + 16 * count;
  entries.forEach((e, i) => {
    const o = i * 16;
    dir[o] = e.size === 256 ? 0 : e.size;
    dir[o + 1] = e.size === 256 ? 0 : e.size;
    dir[o + 2] = 0;
    dir[o + 3] = 0;
    dir.writeUInt16LE(1, o + 4);
    dir.writeUInt16LE(32, o + 6);
    dir.writeUInt32LE(e.data.length, o + 8);
    dir.writeUInt32LE(offset, o + 12);
    offset += e.data.length;
  });
  fs.writeFileSync(path.join(buildDir, 'icon.ico'), Buffer.concat([header, dir, ...entries.map((e) => e.data)]));
  console.log('icon.ico собран:', count, 'размеров');
  app.quit();
};

void run();
