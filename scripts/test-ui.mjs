import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const uiOut = fs.mkdtempSync(path.join(os.tmpdir(), 'nl-ui-'));
// entry живёт внутри root: сборке нужно резолвить react из node_modules проекта,
// а временные каталоги вне корня для esbuild невидимы
const entryDir = fs.mkdtempSync(path.join(root, 'node_modules', '.nl-ui-'));
const require = createRequire(import.meta.url);

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/', pretendToBeVisual: true });
const { window } = dom;
for (const key of ['window', 'document', 'localStorage', 'Element', 'Node', 'HTMLElement', 'HTMLInputElement', 'Event', 'FocusEvent', 'MouseEvent', 'KeyboardEvent']) {
  try {
    globalThis[key] = window[key];
  } catch {
    /* read-only global (например navigator в Node 22) — оставляем платформенный */
  }
}
globalThis.getComputedStyle = (el, pseudo) => window.getComputedStyle(el, pseudo);

after(() => {
  try {
    dom.window.close();
  } catch {
    /* уже закрыт */
  }
  try {
    fs.rmSync(entryDir, { recursive: true, force: true });
  } catch {
    /* мусор в node_modules не критичен */
  }
});

window.nexus = {
  keyInfo: async () => ({ encryption: false, persisted: 'plaintext', inMemory: true, unsaved: false })
};

const entry = path.join(entryDir, 'entry.tsx');
fs.writeFileSync(entry, [
  `import SettingsView from '${root.replace(/\\/g, '/')}/src/views/SettingsView.tsx';`,
  `import * as React from 'react';`,
  `import * as ReactCli from 'react-dom/client';`,
  `export { SettingsView, React, ReactCli };`,
  ''
].join('\n'));

const bundle = path.join(uiOut, 'settings-ui.cjs');
await build({
  entryPoints: [entry],
  outfile: bundle,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  jsx: 'automatic',
  logLevel: 'silent'
});

const { SettingsView, React, ReactCli } = require(bundle);

const flush = () => new Promise((resolve) => setTimeout(resolve, 30));
const until = async (probe) => {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    const hit = probe();
    if (hit) return hit;
    await flush();
  }
  throw new Error('UI-условие не наступило');
};

const baseSettings = {
  baseUrl: 'http://127.0.0.1:11434/v1',
  model: 'test',
  apiKey: 'SECRET',
  temperature: 0.2,
  theme: 'midnight',
  channel: 'stable',
  language: 'ru',
  answerLanguage: 'ru',
  feedUrl: '',
  autoUpdate: false,
  country: 'RU'
};

let confirmLog = [];

async function mount(confirmResult) {
  confirmLog = [];
  window.confirm = () => {
    confirmLog.push('ask');
    return confirmResult;
  };
  const saved = [];
  const settings = { ...baseSettings };
  const props = {
    settings,
    countries: [],
    onSave: async (patch) => {
      saved.push(patch);
      return { ...settings, ...patch };
    },
    onCountry: async () => true,
    onTheme: () => {},
    onLanguage: () => {},
    info: null
  };
  const container = window.document.createElement('div');
  window.document.body.appendChild(container);
  const reactRoot = ReactCli.createRoot(container);
  reactRoot.render(React.createElement(SettingsView, props));
  const find = () => ({
    input: [...container.querySelectorAll('input')].find((el) => el.type === 'password'),
    button: container.querySelector('button[data-key-delete]')
  });
  await until(() => {
    const { input, button } = find();
    return input && button && input.value === 'SECRET' ? { input, button } : null;
  });
  return {
    saved,
    els: find,
    unmount: () => {
      reactRoot.unmount();
      container.remove();
    }
  };
}

const setValue = (input, value) => {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
  setter.call(input, value);
  input.dispatchEvent(new window.Event('input', { bubbles: true }));
};

const mouseClick = ({ input, button }) => {
  button.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true }));
  input.dispatchEvent(new window.FocusEvent('focusout', { bubbles: true, relatedTarget: button }));
  button.dispatchEvent(new window.FocusEvent('focusin', { bubbles: true }));
  button.dispatchEvent(new window.MouseEvent('mouseup', { bubbles: true }));
  button.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
};

test('В10: клик по кнопке удаления — blur и click дают один диалог, подтверждение стирает ключ', async () => {
  const app = await mount(true);
  try {
    setValue(app.els().input, '');
    mouseClick(app.els());
    assert.equal(confirmLog.length, 1, `диалогов: ${confirmLog.length}`);
    await flush();
    await flush();
    assert.equal(app.saved.length, 1, 'onSave не вызван');
    assert.deepEqual(app.saved[0], { apiKey: '' });
    assert.equal(app.els().input.value, '', 'ключ не стёрт из поля');
  } finally {
    app.unmount();
  }
});

test('В10: отмена в диалоге при клике не сохраняет пустой ключ и возвращает значение', async () => {
  const app = await mount(false);
  try {
    setValue(app.els().input, '');
    mouseClick(app.els());
    assert.equal(confirmLog.length, 1);
    await flush();
    await flush();
    assert.equal(app.saved.length, 0, 'отмена всё равно сохранила пустой ключ');
    assert.equal(app.els().input.value, 'SECRET', 'значение не восстановлено');
  } finally {
    app.unmount();
  }
});

test('В10: уход blur без relatedTarget (alt-tab) подтверждается один раз', async () => {
  const app = await mount(true);
  try {
    setValue(app.els().input, '');
    app.els().input.dispatchEvent(new window.FocusEvent('focusout', { bubbles: true, relatedTarget: null }));
    assert.equal(confirmLog.length, 1);
    await flush();
    await flush();
    assert.equal(app.saved.length, 1);
    assert.deepEqual(app.saved[0], { apiKey: '' });
  } finally {
    app.unmount();
  }
});

test('В10: mousedown без завершения клика (свод мыши в сторону) не спрашивает и не ломает следующий blur', async () => {
  const app = await mount(true);
  try {
    setValue(app.els().input, '');
    const { input, button } = app.els();
    button.dispatchEvent(new window.MouseEvent('mousedown', { bubbles: true }));
    input.dispatchEvent(new window.FocusEvent('focusout', { bubbles: true, relatedTarget: null }));
    assert.equal(confirmLog.length, 0, 'mousedown без click попросил подтверждение');
    const second = await mount(true);
    try {
      setValue(second.els().input, '');
      second.els().input.dispatchEvent(new window.FocusEvent('focusout', { bubbles: true, relatedTarget: null }));
      assert.equal(confirmLog.length, 1, 'последующий blur потерял подтверждение');
    } finally {
      second.unmount();
    }
  } finally {
    app.unmount();
  }
});

test('В10: клавиатура — Tab к кнопке и Enter дают один диалог', async () => {
  const app = await mount(true);
  try {
    setValue(app.els().input, '');
    const { input, button } = app.els();
    input.dispatchEvent(new window.FocusEvent('focusout', { bubbles: true, relatedTarget: button }));
    button.dispatchEvent(new window.FocusEvent('focusin', { bubbles: true }));
    button.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    button.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    assert.equal(confirmLog.length, 1);
    await flush();
    await flush();
    assert.equal(app.saved.length, 1);
    assert.deepEqual(app.saved[0], { apiKey: '' });
  } finally {
    app.unmount();
  }
});
