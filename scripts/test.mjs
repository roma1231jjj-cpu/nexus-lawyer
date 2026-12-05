import { build } from 'esbuild';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outdir = fs.mkdtempSync(path.join(os.tmpdir(), 'nl-tests-'));
const require = createRequire(import.meta.url);

async function load(entry, name) {
  const outfile = path.join(outdir, `${name}.cjs`);
  await build({
    entryPoints: [path.join(root, entry)],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    external: ['electron', 'electron-updater'],
    logLevel: 'silent'
  });
  return require(outfile);
}

const lawsModule = await load('electron/laws.ts', 'laws');
const aiModule = await load('electron/ai.ts', 'ai');

const bundled = path.join(root, 'resources', 'laws');
const makeLaws = (extraDir) => lawsModule.createLaws(bundled, extraDir);

const settings = {
  baseUrl: 'http://127.0.0.1:11434/v1',
  model: 'test',
  apiKey: '',
  temperature: 0.2,
  theme: 'midnight',
  channel: 'stable',
  language: 'ru',
  answerLanguage: 'ru',
  feedUrl: '',
  autoUpdate: false,
  country: 'RU'
};

test('встроенные пакеты читаются и дают все страны', () => {
  const laws = makeLaws(path.join(outdir, 'user-empty'));
  const total = laws.counts();
  assert.ok(total.articles > 150, `норм мало: ${total.articles}`);
  assert.ok(total.countries >= 10, `стран мало: ${total.countries}`);
  assert.equal(laws.search('', 'ALL', 5).total, 0, 'пустой запрос не должен ничего находить');
});

test('поиск по номеру статьи находит эту статью в топе', () => {
  const laws = makeLaws(path.join(outdir, 'user-num'));
  const result = laws.search('18', 'RU', 10);
  assert.ok(result.hits.length > 0, 'номер статьи не находится');
  const bare = (value) => value.toLowerCase().replace(/^ст\.?\s*/, '');
  assert.ok(
    result.hits.slice(0, 5).some((hit) => bare(hit.article.number) === '18'),
    `в топе нет статьи 18: ${result.hits.map((hit) => hit.article.number).join(', ')}`
  );
});

test('точный номер в составном запросе «статья 18» идёт первым', () => {
  const laws = makeLaws(path.join(outdir, 'user-exact'));
  const result = laws.search('статья 18', 'RU', 10);
  assert.ok(result.hits.length > 0, 'составной запрос ничего не нашёл');
  const bare = result.hits[0].article.number.toLowerCase().replace(/^ст\.?\s*/, '');
  assert.equal(bare, '18', `первым должен быть номер 18, а не ${result.hits[0].article.number}`);
});

test('пользовательские пакеты применяются в порядке импорта, а не по имени', () => {
  const userDir = path.join(outdir, 'user-order');
  fs.mkdirSync(userDir, { recursive: true });
  const article = (title) => ({
    id: 'same-1',
    country: 'KZ',
    code: 'ТК РК',
    codeShort: 'ТК РК',
    number: '1',
    title,
    text: 'Проверочная норма для порядка импорта.'
  });
  const oldFile = path.join(userDir, 'aaa-old.json');
  const newFile = path.join(userDir, 'zzz-new.json');
  fs.writeFileSync(oldFile, JSON.stringify({ articles: [article('Старая редакция')] }), 'utf8');
  fs.writeFileSync(newFile, JSON.stringify({ articles: [article('Новая редакция')] }), 'utf8');
  const stamp = Date.now() / 1000;
  fs.utimesSync(oldFile, stamp - 100, stamp - 100);
  fs.utimesSync(newFile, stamp, stamp);
  const laws = makeLaws(userDir);
  const found = laws.byCountry('KZ').find((item) => item.id === 'same-1');
  assert.equal(found?.title, 'Новая редакция');
});
test('поиск без страны идёт по всем пакетам', () => {
  const laws = makeLaws(path.join(outdir, 'user-all'));
  const all = laws.search('договор', 'ALL', 20);
  const ru = laws.search('договор', 'RU', 20);
  assert.ok(all.total >= ru.total, 'глобальный поиск не должен быть уже странового');
  assert.ok(all.hits.length > 0);
});

test('сортировка по номеру статьи идёт по частям номера', () => {
  const laws = makeLaws(path.join(outdir, 'user-sort'));
  const parts = (value) => value.toLowerCase().replace(/^ст\.?\s*/, '').split(/[.\-\s]+/).filter(Boolean);
  const cmp = (a, b) => {
    const left = parts(a);
    const right = parts(b);
    for (let i = 0; i < Math.max(left.length, right.length); i++) {
      if (left[i] === undefined) return -1;
      if (right[i] === undefined) return 1;
      const ln = Number(left[i].replace(/[^0-9]/g, ''));
      const rn = Number(right[i].replace(/[^0-9]/g, ''));
      if (Number.isFinite(ln) && Number.isFinite(rn) && ln !== rn) return ln - rn;
      if (left[i] !== right[i]) return left[i].localeCompare(right[i], 'ru');
    }
    return 0;
  };
  const groups = new Map();
  for (const article of laws.byCountry('RU')) {
    const list = groups.get(article.code) ?? [];
    list.push(article.number);
    groups.set(article.code, list);
  }
  let checked = 0;
  for (const [code, numbers] of groups) {
    if (numbers.length < 4) continue;
    for (let i = 1; i < numbers.length; i++) {
      assert.ok(cmp(numbers[i - 1], numbers[i]) <= 0, `нормы ${code}: ${numbers[i - 1]} стоит перед ${numbers[i]}`);
    }
    checked++;
  }
  assert.ok(checked > 0, 'не нашлось ни одного кодекса для проверки порядка');
});

test('byCountry("ALL") отдаёт нормы всех стран', () => {
  const laws = makeLaws(path.join(outdir, 'user-allcountry'));
  const all = laws.byCountry('ALL');
  const countries = new Set(all.map((article) => article.country));
  assert.ok(countries.size > 1, 'в режиме всех стран вернулась одна страна');
  assert.ok(laws.codesByCountry('ALL').length > 1);
});

test('битый пакет не ломает базу и возвращает ошибки', () => {
  const userDir = path.join(outdir, 'user-bad');
  const laws = makeLaws(userDir);
  const before = laws.counts().articles;
  const outcome = laws.importPack({ articles: [{ title: '', text: '' }, { number: '1' }] }, false);
  assert.equal(outcome.added, 0);
  assert.ok(outcome.errors.length > 0, 'ошибки валидации не вернулись');
  laws.reload();
  assert.equal(laws.counts().articles, before, 'количество норм изменилось после битого импорта');
});

test('валидный пакет импортируется и виден в поиске', () => {
  const userDir = path.join(outdir, 'user-good');
  const laws = makeLaws(userDir);
  const outcome = laws.importPack(
    {
      articles: [
        {
          id: 'test-1',
          country: 'KZ',
          code: 'ГК РК',
          codeShort: 'ГК РК',
          number: '999',
          title: 'Проверочная норма',
          text: 'Проверочный текст нормы для теста поиска.'
        }
      ]
    },
    true
  );
  assert.equal(outcome.added, 1, JSON.stringify(outcome.errors));
  const hit = laws.search('проверочная норма', 'KZ', 5);
  assert.equal(hit.hits[0]?.article.id, 'test-1');
});

test('системный промпт содержит страну, язык и нормы', () => {
  const laws = makeLaws(path.join(outdir, 'user-prompt'));
  const sources = aiModule.buildSources('неустойка', 'RU', laws, 3);
  const prompt = aiModule.buildSystemPrompt(sources, 'RU', 'Россия', 'ru');
  assert.match(prompt, /Россия/);
  assert.match(prompt, /неустойк/i);
  assert.ok(prompt.length > 200);
});

test('офлайн-ответ опирается на найденные нормы', () => {
  const laws = makeLaws(path.join(outdir, 'user-offline'));
  const sources = aiModule.buildSources('неустойка', 'RU', laws, 3);
  const answer = aiModule.offlineAnswer('неустойка', sources, 'Россия', 'ru');
  assert.ok(answer.includes(sources[0].code) || answer.includes(sources[0].number), 'офлайн-ответ не ссылается на нормы');
});

test('streamChat собирает SSE-поток', async () => {
  const restore = globalThis.fetch;
  const chunks = [
    'data: {"choices":[{"delta":{"content":"Привет"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":", мир"}}]}\n\n',
    'data: [DONE]\n\n'
  ];
  globalThis.fetch = async () => {
    const stream = new ReadableStream({
      start(controller) {
        const encoder = new TextEncoder();
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        controller.close();
      }
    });
    return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
  };
  const deltas = [];
  const result = await aiModule.streamChat({
    settings,
    messages: [{ role: 'user', content: 'привет' }],
    signal: new AbortController().signal,
    onDelta: (delta) => deltas.push(delta)
  });
  globalThis.fetch = restore;
  assert.equal(result.text, 'Привет, мир');
  assert.deepEqual(deltas, ['Привет', ', мир']);
  assert.equal(result.cancelled, undefined);
});

test('streamChat понимает сервер без SSE', async () => {
  const restore = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ choices: [{ message: { content: 'обычный json' } }] }), {
      headers: { 'content-type': 'application/json' }
    });
  const result = await aiModule.streamChat({
    settings,
    messages: [{ role: 'user', content: 'привет' }],
    signal: new AbortController().signal,
    onDelta: () => undefined
  });
  globalThis.fetch = restore;
  assert.equal(result.text, 'обычный json');
});

test('streamChat разбирает SSE даже с неверным content-type', async () => {
  const restore = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response('data: {"choices":[{"delta":{"content":"без типа"}}]}\n\ndata: [DONE]\n\n', {
      headers: { 'content-type': 'text/plain' }
    });
  const deltas = [];
  const result = await aiModule.streamChat({
    settings,
    messages: [{ role: 'user', content: 'привет' }],
    signal: new AbortController().signal,
    onDelta: (delta) => deltas.push(delta)
  });
  globalThis.fetch = restore;
  assert.equal(result.text, 'без типа');
  assert.deepEqual(deltas, ['без типа']);
});

test('streamChat отдаёт ошибку вместо пустоты при HTTP 500', async () => {
  const restore = globalThis.fetch;
  globalThis.fetch = async () => new Response('boom', { status: 500, headers: { 'content-type': 'text/plain' } });
  const result = await aiModule.streamChat({
    settings,
    messages: [{ role: 'user', content: 'привет' }],
    signal: new AbortController().signal,
    onDelta: () => undefined
  });
  globalThis.fetch = restore;
  assert.match(result.error ?? '', /500/);
});

test('остановка помечает ответ как cancelled', async () => {
  const restore = globalThis.fetch;
  const controller = new AbortController();
  globalThis.fetch = async (_url, init) => {
    const stream = new ReadableStream({
      start(streamController) {
        const encoder = new TextEncoder();
        streamController.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"нач"}}]}\n\n'));
        init.signal.addEventListener('abort', () => {
          const error = new Error('aborted');
          error.name = 'AbortError';
          streamController.error(error);
        });
      }
    });
    return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
  };
  const result = await aiModule.streamChat({
    settings,
    messages: [{ role: 'user', content: 'привет' }],
    signal: controller.signal,
    onDelta: () => controller.abort()
  });
  globalThis.fetch = restore;
  assert.equal(result.cancelled, true);
  assert.equal(result.text, 'нач');
});


const casesModule = await load('electron/cases.ts', 'cases');

test('вложения с одинаковым именем не перезаписывают друг друга', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nl-cases-'));
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const first = path.join(root, 'a', 'same.txt');
  const second = path.join(root, 'b', 'same.txt');
  fs.mkdirSync(path.dirname(first), { recursive: true });
  fs.mkdirSync(path.dirname(second), { recursive: true });
  fs.writeFileSync(first, 'first', 'utf8');
  fs.writeFileSync(second, 'second', 'utf8');
  let data = [];
  const store = { read: () => data, write: (_name, value) => { data = value; } };
  const cases = casesModule.createCases(dataDir, store);
  cases.save({ id: 'case-1', title: 'T', client: 'C', country: 'RU' });
  const result = cases.attach('case-1', [first, second]);
  assert.equal(result.ok, true);
  assert.equal(result.files.length, 2);
  assert.notEqual(result.files[0].path, result.files[1].path);
  assert.equal(fs.readFileSync(path.join(dataDir, result.files[0].path), 'utf8'), 'first');
  assert.equal(fs.readFileSync(path.join(dataDir, result.files[1].path), 'utf8'), 'second');
  fs.rmSync(root, { recursive: true, force: true });
});

test('id дела и путь вложения не выводят за папку дел', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nl-cases-'));
  const dataDir = path.join(root, 'data');
  fs.writeFileSync(path.join(root, 'secret.txt'), 'secret', 'utf8');
  let data = [{
    id: 'case-1', title: 'T', client: 'C', status: 'open', country: 'RU', summary: '',
    notes: [], files: [{ name: 'x', path: path.join(root, 'secret.txt'), size: 1, addedAt: new Date().toISOString() }],
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), version: 1
  }];
  const store = { read: () => data, write: (_name, value) => { data = value; } };
  const cases = casesModule.createCases(dataDir, store);
  assert.equal(cases.attach('../evil', []).ok, false);
  assert.equal(cases.inside(path.join(dataDir, 'cases', 'case-1', 'x.txt')), true);
  assert.equal(cases.inside(path.join(dataDir, 'token.txt')), false);
  assert.equal(cases.removeFile('case-1', path.join(root, 'secret.txt')).ok, false);
  assert.equal(fs.existsSync(path.join(root, 'secret.txt')), true);
  fs.rmSync(root, { recursive: true, force: true });
});

test('сбой записи базы не теряет удаляемое вложение и дело', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nl-cases-'));
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  const source = path.join(root, 'src', 'doc.txt');
  fs.writeFileSync(source, 'doc', 'utf8');
  let data = [];
  let failWrites = false;
  const store = {
    read: () => data,
    write: (_name, value) => {
      if (failWrites) throw new Error('disk full');
      data = value;
    }
  };
  const cases = casesModule.createCases(dataDir, store);
  cases.save({ id: 'case-1', title: 'T', client: 'C', country: 'RU' });
  const attached = cases.attach('case-1', [source]);
  const file = attached.files[0];
  const stored = path.join(dataDir, file.path);
  failWrites = true;
  const removedFile = cases.removeFile('case-1', file.path);
  assert.equal(removedFile.ok, false);
  assert.equal(fs.existsSync(stored), true, 'вложение должно остаться на месте');
  const removedCase = cases.remove('case-1');
  assert.equal(removedCase.ok, false);
  assert.equal(fs.existsSync(path.join(dataDir, 'cases', 'case-1')), true, 'папка дела должна остаться');
  assert.equal(cases.list().length, 1, 'дело не должно исчезнуть из базы');
  failWrites = false;
  assert.equal(cases.removeFile('case-1', file.path).ok, true);
  assert.equal(fs.existsSync(stored), false);
  assert.equal(cases.remove('case-1').ok, true);
  assert.equal(cases.list().length, 0);
  fs.rmSync(root, { recursive: true, force: true });
});

test('путь вложения относителен и переживает перенос папки данных', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nl-cases-'));
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const source = path.join(root, 'source.txt');
  fs.writeFileSync(source, 'relative', 'utf8');
  let data = [];
  const store = { read: () => data, write: (_name, value) => { data = value; } };
  const cases = casesModule.createCases(dataDir, store);
  cases.save({ id: 'case-1', title: 'T', client: 'C', country: 'RU' });
  const file = cases.attach('case-1', [source]).files[0];
  assert.equal(path.isAbsolute(file.path), false, 'в базе не должно быть абсолютного пути');
  const moved = path.join(root, 'moved');
  fs.renameSync(dataDir, moved);
  assert.equal(fs.readFileSync(path.join(moved, file.path), 'utf8'), 'relative');
  const reopened = casesModule.createCases(moved, store);
  assert.equal(reopened.list()[0].files[0].path, file.path);
  assert.equal(reopened.insideCase('case-1', path.join(moved, file.path)), true);
  fs.rmSync(root, { recursive: true, force: true });
});

test('дело не принимает больше 200 заметок и 200 файлов', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nl-cases-'));
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  let data = [];
  const store = { read: () => data, write: (_name, value) => { data = value; } };
  const cases = casesModule.createCases(dataDir, store);
  cases.save({ id: 'case-1', title: 'T', client: 'C', country: 'RU' });
  for (let i = 0; i < 200; i += 1) assert.equal(cases.appendNote('case-1', `note ${i}`).ok, true);
  assert.equal(cases.appendNote('case-1', 'overflow').ok, false);
  assert.equal(cases.list()[0].notes.length, 200);
  const tooMany = cases.save({ id: 'case-1', title: 'T', client: 'C', country: 'RU', notes: new Array(201).fill({ id: 'n', text: 'x', createdAt: new Date().toISOString() }) });
  assert.equal(tooMany.ok, false);
  assert.equal(cases.attach('case-1', new Array(201).fill('missing')).ok, false);
  fs.rmSync(root, { recursive: true, force: true });
});

test('удаление отсутствующего файла убирает запись без ошибки', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nl-cases-'));
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const source = path.join(root, 'src', 'doc.txt');
  fs.mkdirSync(path.dirname(source), { recursive: true });
  fs.writeFileSync(source, 'doc', 'utf8');
  let data = [];
  const store = { read: () => data, write: (_name, value) => { data = value; } };
  const cases = casesModule.createCases(dataDir, store);
  cases.save({ id: 'case-1', title: 'T', client: 'C', country: 'RU' });
  const file = cases.attach('case-1', [source]).files[0];
  fs.rmSync(path.join(dataDir, file.path), { force: true });
  const result = cases.removeFile('case-1', file.path);
  assert.equal(result.ok, true, `ошибка: ${result.error}`);
  assert.equal(result.item.files.length, 0);
  fs.rmSync(root, { recursive: true, force: true });
});

test('старые абсолютные пути мигрируют в относительные при переносе базы', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nl-cases-'));
  const oldDir = path.join(root, 'old-data');
  const newDir = path.join(root, 'new-data');
  fs.mkdirSync(path.join(oldDir, 'cases', 'case-1'), { recursive: true });
  fs.writeFileSync(path.join(oldDir, 'cases', 'case-1', 'doc.txt'), 'old', 'utf8');
  let data = [{
    id: 'case-1', title: 'T', client: 'C', status: 'open', country: 'RU', summary: '',
    notes: [], files: [{ name: 'doc.txt', path: path.join(oldDir, 'cases', 'case-1', 'doc.txt'), size: 3, addedAt: new Date().toISOString() }],
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), version: 1
  }];
  let persisted = [];
  const store = { read: () => data, write: (_name, value) => { persisted = value; data = value; } };
  const cases = casesModule.createCases(oldDir, store);
  assert.equal(cases.list()[0].files[0].path, 'cases/case-1/doc.txt');
  fs.renameSync(oldDir, newDir);
  const reopened = casesModule.createCases(newDir, store);
  const entry = reopened.list()[0].files[0];
  assert.equal(path.isAbsolute(entry.path), false, 'абсолютный путь не сконвертирован');
  assert.equal(entry.path, 'cases/case-1/doc.txt');
  assert.equal(persisted[0].files[0].path, 'cases/case-1/doc.txt', 'миграция не зафиксирована в базе');
  assert.equal(fs.readFileSync(path.join(newDir, entry.path), 'utf8'), 'old');
  assert.equal(reopened.insideCase('case-1', path.join(newDir, entry.path)), true);
  fs.rmSync(root, { recursive: true, force: true });
});

test('временные имена корзины уникальны даже в одну миллисекунду', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nl-cases-'));
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const sourceA = path.join(root, 'a.txt');
  const sourceB = path.join(root, 'b.txt');
  fs.writeFileSync(sourceA, 'a', 'utf8');
  fs.writeFileSync(sourceB, 'b', 'utf8');
  let data = [];
  const store = { read: () => data, write: (_name, value) => { data = value; } };
  const cases = casesModule.createCases(dataDir, store);
  cases.save({ id: 'case-1', title: 'T', client: 'C', country: 'RU' });
  const attached = cases.attach('case-1', [sourceA, sourceB]);
  const first = cases.removeFile('case-1', attached.files[0].path);
  assert.equal(first.ok, true);
  assert.equal(fs.existsSync(path.join(dataDir, attached.files[0].path)), false);
  assert.equal(fs.readFileSync(path.join(dataDir, attached.files[1].path), 'utf8'), 'b', 'второй файл затёрт');
  fs.rmSync(root, { recursive: true, force: true });
});

test('аварийные отложенные операции в tmp восстанавливаются при старте (pending)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nl-cases-'));
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(path.join(dataDir, 'cases'), { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'tmp', 'park-1'), { recursive: true });
  // для файла отложенный объект — сам файл внутри контейнера
  fs.writeFileSync(path.join(dataDir, 'tmp', 'park-1', 'data'), 'doc', 'utf8');
  fs.mkdirSync(path.join(dataDir, 'tmp', 'park-2', 'data'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'tmp', 'park-2', 'data', 'doc.txt'), 'doc2', 'utf8');
  fs.writeFileSync(path.join(dataDir, 'cases.json'), JSON.stringify([
    { id: 'case-1', title: 'T', files: [{ name: 'doc.txt', path: 'cases/case-1/doc.txt', size: 3, addedAt: '' }] },
    { id: 'case-2', title: 'T', files: [{ name: 'doc.txt', path: 'cases/case-2/doc.txt', size: 4, addedAt: '' }], notes: [] }
  ]), 'utf8');
  fs.writeFileSync(path.join(dataDir, 'tmp', 'journal.json'), JSON.stringify([
    { name: 'park-1', original: path.join(dataDir, 'cases', 'case-1', 'doc.txt'), kind: 'file', caseId: 'case-1' },
    { name: 'park-2', original: path.join(dataDir, 'cases', 'case-2'), kind: 'case', caseId: 'case-2' }
  ]), 'utf8');
  const notes = [];
  let data = JSON.parse(fs.readFileSync(path.join(dataDir, 'cases.json'), 'utf8'));
  const store = { read: () => data, write: (_name, value) => { data = value; } };
  casesModule.createCases(dataDir, store, (issue) => notes.push(issue));
  assert.equal(fs.readFileSync(path.join(dataDir, 'cases', 'case-1', 'doc.txt'), 'utf8'), 'doc', 'файл не восстановлен');
  assert.equal(fs.readFileSync(path.join(dataDir, 'cases', 'case-2', 'doc.txt'), 'utf8'), 'doc2', 'папка дела не восстановлена');
  assert.ok(notes.filter((issue) => issue.note === 'restored').length === 2, 'восстановления не зафиксированы');
  assert.equal(fs.existsSync(path.join(dataDir, 'tmp', 'park-1')), false, 'tmp-копия не убрана после восстановления');
  fs.rmSync(root, { recursive: true, force: true });
});

test('вложение с .deleting- в имени не трогается уборкой', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nl-cases-'));
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(path.join(dataDir, 'cases', 'case-1'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'cases', 'case-1', 'doc.txt'), 'doc', 'utf8');
  fs.writeFileSync(path.join(dataDir, 'cases', 'case-1', 'doc.txt.deleting-proof'), 'proof', 'utf8');
  let data = [{
    id: 'case-1', title: 'T', client: 'C', status: 'open', country: 'RU', summary: '',
    notes: [], files: [
      { name: 'doc.txt', path: 'cases/case-1/doc.txt', size: 3, addedAt: new Date().toISOString() },
      { name: 'doc.txt.deleting-proof', path: 'cases/case-1/doc.txt.deleting-proof', size: 5, addedAt: new Date().toISOString() }
    ],
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), version: 1
  }];
  const store = { read: () => data, write: (_name, value) => { data = value; } };
  const cases = casesModule.createCases(dataDir, store);
  const item = cases.list()[0];
  assert.equal(item.files.length, 2, 'уборка съела вложение с .deleting- в имени');
  assert.equal(fs.readFileSync(path.join(dataDir, 'cases', 'case-1', 'doc.txt.deleting-proof'), 'utf8'), 'proof', 'содержимое вложения потеряно');
  assert.equal(fs.readFileSync(path.join(dataDir, 'cases', 'case-1', 'doc.txt'), 'utf8'), 'doc');
  fs.rmSync(root, { recursive: true, force: true });
});

test('подтверждённое удаление не возвращается восстановлением после краша', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nl-cases-'));
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(path.join(dataDir, 'cases'), { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'tmp', 'park-1', 'data'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'tmp', 'park-1', 'data', 'doc.txt'), 'doc', 'utf8');
  fs.writeFileSync(path.join(dataDir, 'tmp', 'journal.json'), JSON.stringify([
    { name: 'park-1', original: path.join(dataDir, 'cases', 'case-1'), kind: 'case', caseId: 'case-1' }
  ]), 'utf8');
  let data = [];
  const store = { read: () => data, write: (_name, value) => { data = value; } };
  const notes = [];
  casesModule.createCases(dataDir, store, (issue) => notes.push(issue));
  assert.equal(fs.existsSync(path.join(dataDir, 'cases', 'case-1')), false, 'удалённое дело вернулось после подтверждённого удаления');
  assert.equal(fs.existsSync(path.join(dataDir, 'tmp', 'park-1')), false, 'tmp-копия не убрана');
  assert.ok(notes.some((issue) => issue.note === 'stale'), 'остаток не зафиксирован как убранный');
  fs.rmSync(root, { recursive: true, force: true });
});

test('обычное удаление паркует файл в приватный tmp, а не рядом с вложением', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nl-cases-'));
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  const source = path.join(root, 'src', 'doc.txt');
  fs.writeFileSync(source, 'doc', 'utf8');
  let data = [];
  const store = { read: () => data, write: (_name, value) => { data = value; } };
  const cases = casesModule.createCases(dataDir, store);
  cases.save({ id: 'case-1', title: 'T', client: 'C', country: 'RU' });
  const file = cases.attach('case-1', [source]).files[0];
  assert.equal(cases.removeFile('case-1', file.path).ok, true);
  const caseDir = path.join(dataDir, 'cases', 'case-1');
  const leftovers = fs.existsSync(caseDir) ? fs.readdirSync(caseDir) : [];
  assert.equal(leftovers.some((name) => name.includes('.deleting-')), false, 'в папке дела остались .deleting-* имена');
  assert.equal(fs.existsSync(path.join(dataDir, file.path)), false);
  fs.rmSync(root, { recursive: true, force: true });
});

test('путь старой базы внутри папки cases ищется по последнему вхождению', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nl-cases-'));
  const newDir = path.join(root, 'new-data');
  fs.mkdirSync(path.join(newDir, 'cases', 'case-1'), { recursive: true });
  fs.writeFileSync(path.join(newDir, 'cases', 'case-1', 'doc.txt'), 'old', 'utf8');
  const oldPath = path.join(root, 'cases', 'profile', 'old-data', 'cases', 'case-1', 'doc.txt');
  let data = [{
    id: 'case-1', title: 'T', client: 'C', status: 'open', country: 'RU', summary: '',
    notes: [], files: [{ name: 'doc.txt', path: oldPath, size: 3, addedAt: new Date().toISOString() }],
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), version: 1
  }];
  let persisted = [];
  const store = { read: () => data, write: (_name, value) => { persisted = value; data = value; } };
  const cases = casesModule.createCases(newDir, store);
  const entry = cases.list()[0].files[0];
  assert.equal(entry.path, 'cases/case-1/doc.txt', `миграция по последнему /cases/ не сработала: ${entry.path}`);
  assert.equal(persisted[0].files[0].path, 'cases/case-1/doc.txt');
  assert.equal(fs.readFileSync(path.join(newDir, entry.path), 'utf8'), 'old');
  fs.rmSync(root, { recursive: true, force: true });
});

test('windows-путь распознаётся как абсолютный и на posix', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nl-cases-'));
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  let data = [{
    id: 'case-1', title: 'T', client: 'C', status: 'open', country: 'RU', summary: '',
    notes: [], files: [{ name: 'doc.txt', path: 'C:\\base\\cases\\case-1\\doc.txt', size: 3, addedAt: new Date().toISOString() }],
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), version: 1
  }];
  const store = { read: () => data, write: (_name, value) => { data = value; } };
  const cases = casesModule.createCases(dataDir, store);
  const entry = cases.list()[0].files[0];
  assert.equal(path.isAbsolute(entry.path) || /^[A-Za-z]:[\\/]/.test(entry.path), true, 'windows-путь потерял абсолютность');
  assert.equal(entry.path.includes(path.join(dataDir, 'C:')), false, 'windows-путь склеен с папкой данных как относительный');
  fs.rmSync(root, { recursive: true, force: true });
});

// --- магазин настроек: требует заглушку electron ---
const electronStubDir = path.join(outdir, 'node_modules', 'electron');
fs.mkdirSync(electronStubDir, { recursive: true });
fs.writeFileSync(path.join(electronStubDir, 'package.json'), JSON.stringify({ name: 'electron', main: 'index.js' }), 'utf8');
fs.writeFileSync(path.join(electronStubDir, 'index.js'), 'module.exports = globalThis.__electronStub;', 'utf8');
// заглушка ставится до первой загрузки бандлов: node кэширует module.exports,
// поэтому свойства мутируем на месте, а не заменяем сам объект
const electronStub = {
  app: {
    isReady: () => false,
    requestSingleInstanceLock: () => true,
    isPackaged: false,
    getPath: () => '',
    getAppPath: () => '',
    whenReady: () => new Promise(() => undefined),
    on: () => undefined,
    setAppUserModelId: () => undefined,
    quit: () => undefined
  },
  BrowserWindow: class {},
  dialog: {},
  ipcMain: { handle: () => undefined },
  shell: { openPath: async () => '', openExternal: async () => undefined },
  safeStorage: {
    available: false,
    failEncrypt: false,
    isEncryptionAvailable() {
      return this.available;
    },
    encryptString(text) {
      if (this.failEncrypt) throw new Error('encrypt failed');
      return Buffer.from(`enc:${text}`, 'utf8');
    },
    decryptString(buffer) {
      const raw = Buffer.from(buffer.toString('base64'), 'base64').toString('utf8');
      if (!raw.startsWith('enc:')) throw new Error('bad block');
      return raw.slice(4);
    }
  }
};
globalThis.__electronStub = electronStub;
const updaterStubDir = path.join(outdir, 'node_modules', 'electron-updater');
fs.mkdirSync(updaterStubDir, { recursive: true });
fs.writeFileSync(path.join(updaterStubDir, 'package.json'), JSON.stringify({ name: 'electron-updater', main: 'index.js' }), 'utf8');
fs.writeFileSync(
  path.join(updaterStubDir, 'index.js'),
  'module.exports = { autoUpdater: { on() {}, setFeedURL() {}, checkForUpdates() {}, downloadUpdate() {}, quitAndInstall() {} } };',
  'utf8'
);

const storeModule = await load('electron/store.ts', 'store');

test('новый ключ при недоступном шифровании помечается как несохранённый', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nl-store-'));
  fs.writeFileSync(path.join(root, 'settings.json'), JSON.stringify({ apiKeyEnc: 'QUJDRA', theme: 'midnight' }), 'utf8');
  const store = storeModule.createStore(root);
  store.saveSettings({ apiKey: 'new-secret-key', theme: 'midnight' });
  const info = store.keyInfo();
  assert.equal(info.persisted, 'encrypted', 'старый блок на диске должен остаться');
  assert.equal(info.inMemory, true);
  assert.equal(info.unsaved, true, 'новый ключ не помечен как несохранённый');
  const onDisk = JSON.parse(fs.readFileSync(path.join(root, 'settings.json'), 'utf8'));
  assert.equal(onDisk.apiKeyEnc, 'QUJDRA', 'старый зашифрованный блок затёрт');
  assert.equal(onDisk.apiKey, undefined, 'новый ключ утёк на диск открытым текстом');
  assert.equal(store.getSettings().apiKey, 'new-secret-key');
  fs.rmSync(root, { recursive: true, force: true });
});

test('secureKey без шифрования не удаляет открытый ключ из файла', async () => {
  electronStub.app.isReady = () => true;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nl-store-'));
  fs.writeFileSync(path.join(root, 'settings.json'), JSON.stringify({ apiKey: 'plain-key' }), 'utf8');
  const store = storeModule.createStore(root);
  store.secureKey();
  const onDisk = JSON.parse(fs.readFileSync(path.join(root, 'settings.json'), 'utf8'));
  assert.equal(onDisk.apiKey, 'plain-key', 'открытый ключ стёрт из файла без доступного шифрования');
  assert.equal(store.getSettings().apiKey, 'plain-key');
  fs.rmSync(root, { recursive: true, force: true });
});

// --- дедупликация событий ошибок БД ---
const issuesModule = await load('src/issues.ts', 'issues');

test('несколько одновременных ошибок дедуплицируются и не затирают друг друга', () => {
  const first = { file: 'cases.json', blocked: true };
  const second = { file: 'chat.json', backup: 'chat.json.corrupt-1' };
  const note = { file: 'x', note: 'restored' };
  let merged = issuesModule.mergeIssues([], [first, first, second]);
  assert.equal(merged.length, 2, 'дубликат не отфильтрован');
  merged = issuesModule.mergeIssues(merged, [second, note]);
  assert.equal(merged.length, 3, 'важное событие потерялось при объединении');
  assert.deepEqual(merged.map(issuesModule.issueKind), ['blocked', 'recovered', 'note']);
  merged = issuesModule.dismissIssue(merged, first);
  assert.equal(merged.length, 2);
  assert.equal(merged.some((issue) => issue.file === 'cases.json'), false);
});

test('порядок импорта пакетов при равном времени решает счётчик, а не имя', () => {
  const userDir = path.join(outdir, 'user-seq');
  fs.mkdirSync(userDir, { recursive: true });
  const article = (title) => ({
    id: 'same-3', country: 'KZ', code: 'ТК РК', codeShort: 'ТК РК', number: '1', title,
    text: 'Проверочная норма для счётчика импорта.'
  });
  const t = Date.now().toString(36);
  const oldFile = path.join(userDir, `aaaaaaaaaa-${t}-z1-old.json`);
  const newFile = path.join(userDir, `aaaaaaaaaa-${t}-za-new.json`);
  fs.writeFileSync(oldFile, JSON.stringify({ articles: [article('Старая редакция')] }), 'utf8');
  fs.writeFileSync(newFile, JSON.stringify({ articles: [article('Новая редакция')] }), 'utf8');
  const stamp = Date.now() / 1000;
  fs.utimesSync(oldFile, stamp, stamp);
  fs.utimesSync(newFile, stamp, stamp);
  const laws = makeLaws(userDir);
  const found = laws.byCountry('KZ').find((item) => item.id === 'same-3');
  assert.equal(found?.title, 'Новая редакция', 'при равном времени победило имя файла, а не счётчик импорта');
});

// --- реальный порядок инициализации main.ts ---
test('sweep при старте main доходит до отчёта (trNow инициализирован до createCases)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nl-main-'));
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(path.join(dataDir, 'cases'), { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'tmp', 'park-1', 'data'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'tmp', 'park-1', 'data', 'doc.txt'), 'doc', 'utf8');
  fs.writeFileSync(path.join(dataDir, 'cases.json'), JSON.stringify([
    { id: 'case-1', title: 'T', client: 'C', status: 'open', country: 'RU', summary: '', notes: [], files: [],
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), version: 1 }
  ]), 'utf8');
  fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify({ autoUpdate: false }), 'utf8');
  fs.writeFileSync(path.join(dataDir, 'tmp', 'journal.json'), JSON.stringify([
    { name: 'park-1', original: path.join(dataDir, 'cases', 'case-1'), kind: 'case', caseId: 'case-1' }
  ]), 'utf8');
  const handlers = new Map();
  electronStub.app = {
    isReady: () => true,
    requestSingleInstanceLock: () => true,
    isPackaged: false,
    getVersion: () => '0.0.0-test',
    getPath: () => dataDir,
    getAppPath: () => root,
    whenReady: () => Promise.resolve(),
    on: () => undefined,
    setAppUserModelId: () => undefined,
    quit: () => undefined
  };
  electronStub.BrowserWindow = class {
    constructor() {
      this.webContents = {
        send: () => undefined,
        executeJavaScript: async () => undefined,
        capturePage: async () => ({ toPNG: () => Buffer.alloc(0) })
      };
    }
    once() {}
    on() {}
    loadFile() { return Promise.resolve(); }
    loadURL() { return Promise.resolve(); }
    show() {}
    isMaximized() { return false; }
    unmaximize() {}
    maximize() {}
    minimize() {}
    close() {}
    setTitleBarOverlay() {}
    setBackgroundColor() {}
  };
  electronStub.dialog = { showOpenDialog: async () => ({ canceled: true, filePaths: [] }), showSaveDialog: async () => ({ canceled: true }) };
  electronStub.ipcMain = { handle: (name, fn) => handlers.set(name, fn) };
  electronStub.shell = { openPath: async () => '', openExternal: async () => undefined };
  try {
    const mainModule = await load('electron/main.ts', 'main');
    assert.ok(mainModule, 'main не загрузился');
    await new Promise((resolve) => setTimeout(resolve, 100));
    const handler = handlers.get('app:info');
    assert.ok(handler, 'app:info не зарегистрирован');
    const info = await handler();
    assert.equal(
      fs.readFileSync(path.join(dataDir, 'cases', 'case-1', 'doc.txt'), 'utf8'),
      'doc',
      'pending-операция не восстановлена при старте main'
    );
    assert.ok(
      info.warnings.some((warning) => /Восстановлено|Restored/.test(warning.note ?? '')),
      `колбэк sweep не дошёл до отчёта: ${JSON.stringify(info.warnings)}`
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('порядок пакетов стабилен при одинаковом mtime', () => {
  const userDir = path.join(outdir, 'user-mtime');
  fs.mkdirSync(userDir, { recursive: true });
  const article = (title) => ({
    id: 'same-2',
    country: 'KZ',
    code: 'ТК РК',
    codeShort: 'ТК РК',
    number: '1',
    title,
    text: 'Проверочная норма для равного mtime.'
  });
  const stamp = Date.now() / 1000;
  const time = stamp - 50;
  const oldName = `0000000001-${Math.round(time * 1000).toString(36)}-old.json`;
  const newName = `0000000002-${Math.round(stamp * 1000).toString(36)}-new.json`;
  fs.writeFileSync(path.join(userDir, oldName), JSON.stringify({ articles: [article('Старая редакция')] }), 'utf8');
  fs.writeFileSync(path.join(userDir, newName), JSON.stringify({ articles: [article('Новая редакция')] }), 'utf8');
  fs.utimesSync(path.join(userDir, oldName), stamp, stamp);
  fs.utimesSync(path.join(userDir, newName), stamp, stamp);
  const laws = makeLaws(userDir);
  const found = laws.byCountry('KZ').find((item) => item.id === 'same-2');
  assert.equal(found?.title, 'Новая редакция', 'старая редакция перебила новую при равном mtime');
});


// --- Н1-Н6: журнал операций и битые базы ---
const caseRow = (id) => ({
  id,
  title: 'T',
  client: 'C',
  status: 'open',
  country: 'RU',
  summary: '',
  notes: [],
  files: [],
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  version: 1
});

test('повреждённый журнал: отложенные объекты и сироты не удаляются (Н1)', () => {
  const dataDir = path.join(outdir, `h1-${Date.now()}`);
  fs.mkdirSync(path.join(dataDir, 'tmp', 'park-1'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'tmp', 'park-1', 'data'), 'doc', 'utf8');
  fs.writeFileSync(path.join(dataDir, 'tmp', 'orphan-2'), 'x', 'utf8');
  fs.writeFileSync(path.join(dataDir, 'tmp', 'journal.json'), '{broken', 'utf8');
  const issues = [];
  casesModule.createCases(dataDir, { read: () => [], write: () => {} }, (issue) => issues.push(issue));
  assert.equal(fs.existsSync(path.join(dataDir, 'tmp', 'park-1', 'data')), true, 'отложенный объект удалён по повреждённому журналу');
  assert.equal(fs.existsSync(path.join(dataDir, 'tmp', 'orphan-2')), true, 'сирота удалена при повреждённом журнале');
  assert.ok(issues.some((issue) => issue.note === 'journalUncertain'), 'о повреждённом журнале не сообщено');
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('резервный журнал восстанавливает операцию при битом основном (Н1)', () => {
  const dataDir = path.join(outdir, `h1b-${Date.now()}`);
  const rows = [{ ...caseRow('case-1'), files: [{ name: 'doc.txt', path: 'cases/case-1/doc.txt', size: 3, addedAt: new Date().toISOString() }] }];
  fs.mkdirSync(path.join(dataDir, 'cases', 'case-1'), { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'tmp', 'park-1'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'tmp', 'park-1', 'data'), 'doc', 'utf8');
  fs.writeFileSync(path.join(dataDir, 'cases.json'), JSON.stringify(rows), 'utf8');
  fs.writeFileSync(path.join(dataDir, 'tmp', 'journal.json'), '{broken', 'utf8');
  fs.writeFileSync(
    path.join(dataDir, 'tmp', 'journal.bak.json'),
    JSON.stringify([{ name: 'park-1', original: 'cases/case-1/doc.txt', kind: 'file', caseId: 'case-1' }]),
    'utf8'
  );
  casesModule.createCases(dataDir, { read: () => rows, write: () => {} });
  assert.equal(fs.readFileSync(path.join(dataDir, 'cases', 'case-1', 'doc.txt'), 'utf8'), 'doc', 'резервный журнал не применился');
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('битая база: отложенный файл не удаляется, запись в базу заблокирована (Н2)', () => {
  const dataDir = path.join(outdir, `h2-${Date.now()}`);
  fs.mkdirSync(path.join(dataDir, 'tmp', 'park-1'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'cases.json'), '{broken', 'utf8');
  fs.writeFileSync(path.join(dataDir, 'tmp', 'park-1', 'data'), 'doc', 'utf8');
  fs.writeFileSync(
    path.join(dataDir, 'tmp', 'journal.json'),
    JSON.stringify([{ name: 'park-1', original: 'cases/case-1/doc.txt', kind: 'file', caseId: 'case-1' }]),
    'utf8'
  );
  const issues = [];
  const cases = casesModule.createCases(dataDir, { read: () => [], write: () => {} }, (issue) => issues.push(issue));
  assert.equal(fs.existsSync(path.join(dataDir, 'tmp', 'park-1', 'data')), true, 'отложенный файл удалён при битой базе');
  assert.ok(issues.some((issue) => issue.note === 'deferred'), 'о неопределённом состоянии не сообщено');
  assert.equal(cases.remove('case-1').ok, false, 'запись в битую базу не заблокирована');
  assert.equal(fs.existsSync(path.join(dataDir, 'tmp', 'park-1', 'data')), true);
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('неудачный откат сохраняет tmp-копию и запись журнала (Н3)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nl-h3-'));
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  const source = path.join(root, 'src', 'doc.txt');
  fs.writeFileSync(source, 'doc', 'utf8');
  let failWrites = false;
  const storeFile = path.join(dataDir, 'cases.json');
  const store = {
    read: () => {
      try {
        return JSON.parse(fs.readFileSync(storeFile, 'utf8'));
      } catch {
        return [];
      }
    },
    write: (_name, value) => {
      if (failWrites) throw new Error('disk full');
      fs.mkdirSync(path.dirname(storeFile), { recursive: true });
      fs.writeFileSync(storeFile, JSON.stringify(value, null, 2), 'utf8');
    }
  };
  const cases = casesModule.createCases(dataDir, store);
  cases.save({ id: 'case-1', title: 'T', client: 'C', country: 'RU' });
  const file = cases.attach('case-1', [source]).files[0];
  const stored = path.join(dataDir, file.path);
  failWrites = true;
  const realRename = fs.renameSync.bind(fs);
  fs.renameSync = (...args) => {
    if (args[1] === stored) throw new Error('rollback failed');
    return realRename(...args);
  };
  try {
    const result = cases.removeFile('case-1', file.path);
    assert.equal(result.ok, false);
  } finally {
    fs.renameSync = realRename;
  }
  const journal = JSON.parse(fs.readFileSync(path.join(dataDir, 'tmp', 'journal.json'), 'utf8'));
  assert.equal(journal.length, 1, 'запись журнала стёрта до успешного отката');
  assert.equal(fs.existsSync(path.join(dataDir, 'tmp', journal[0].name, 'data')), true, 'tmp-копия потеряна');
  failWrites = false;
  const issues = [];
  casesModule.createCases(dataDir, store, (issue) => issues.push(issue));
  assert.equal(fs.readFileSync(stored, 'utf8'), 'doc', 'копия не восстановлена при следующем старте');
  fs.rmSync(root, { recursive: true, force: true });
});

test('журнал со старым абсолютным путём восстанавливает дело в новом профиле (Н5)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nl-h5-'));
  const oldDir = path.join(root, 'old-data');
  fs.mkdirSync(path.join(oldDir, 'tmp', 'park-1', 'data'), { recursive: true });
  fs.writeFileSync(path.join(oldDir, 'tmp', 'park-1', 'data', 'doc.txt'), 'doc', 'utf8');
  fs.writeFileSync(path.join(oldDir, 'cases.json'), JSON.stringify([caseRow('case-1')]), 'utf8');
  fs.writeFileSync(
    path.join(oldDir, 'tmp', 'journal.json'),
    JSON.stringify([{ name: 'park-1', original: path.join(oldDir, 'cases', 'case-1'), kind: 'case', caseId: 'case-1' }]),
    'utf8'
  );
  const newDir = path.join(root, 'moved-data');
  fs.renameSync(oldDir, newDir);
  const storeFile = path.join(newDir, 'cases.json');
  const store = {
    read: () => {
      try {
        return JSON.parse(fs.readFileSync(storeFile, 'utf8'));
      } catch {
        return [];
      }
    },
    write: (_name, value) => fs.writeFileSync(storeFile, JSON.stringify(value, null, 2), 'utf8')
  };
  const issues = [];
  casesModule.createCases(newDir, store, (issue) => issues.push(issue));
  assert.equal(fs.existsSync(path.join(newDir, 'cases', 'case-1', 'doc.txt')), true, 'дело не восстановлено в новом профиле');
  assert.ok(issues.some((issue) => issue.note === 'restored'));
  fs.rmSync(root, { recursive: true, force: true });
});

test('остатки .deleting-* восстанавливаются по базе, лишние остаются с сообщением (Н6)', () => {
  const dataDir = path.join(outdir, `h6-${Date.now()}`);
  fs.mkdirSync(path.join(dataDir, 'cases', 'case-1'), { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'cases', '.deleting-case-2'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'cases', '.deleting-case-2', 'doc.txt'), 'doc', 'utf8');
  fs.writeFileSync(path.join(dataDir, 'cases', '.deleting-case-9'), 'x', 'utf8');
  fs.writeFileSync(path.join(dataDir, 'cases', 'case-1', '.deleting-doc.txt'), 'doc2', 'utf8');
  const rows = [
    { ...caseRow('case-1'), files: [{ name: 'doc.txt', path: 'cases/case-1/doc.txt', size: 4, addedAt: new Date().toISOString() }] },
    caseRow('case-2')
  ];
  fs.writeFileSync(path.join(dataDir, 'cases.json'), JSON.stringify(rows), 'utf8');
  const issues = [];
  casesModule.createCases(dataDir, { read: () => rows, write: () => {} }, (issue) => issues.push(issue));
  assert.equal(fs.existsSync(path.join(dataDir, 'cases', 'case-2', 'doc.txt')), true, 'дело не восстановлено из .deleting-остатка');
  assert.equal(fs.readFileSync(path.join(dataDir, 'cases', 'case-1', 'doc.txt'), 'utf8'), 'doc2', 'вложение не восстановлено');
  assert.equal(fs.existsSync(path.join(dataDir, 'cases', '.deleting-case-9')), true, 'непонятный остаток удалён без подтверждения');
  assert.ok(issues.some((issue) => issue.note === 'legacyLeftover'));
  fs.rmSync(dataDir, { recursive: true, force: true });
});

// --- Н7-Н11: ключи ---
const safeStorageStub = electronStub.safeStorage;

test('исключение encryptString помечает ключ как несохранённый (Н7)', async () => {
  safeStorageStub.available = true;
  safeStorageStub.failEncrypt = true;
  try {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nl-h7-'));
    fs.writeFileSync(path.join(root, 'settings.json'), JSON.stringify({ apiKeyEnc: 'QUJDRA', theme: 'midnight' }), 'utf8');
    const store = storeModule.createStore(root);
    store.saveSettings({ apiKey: 'NEW', theme: 'midnight' });
    const info = store.keyInfo();
    assert.equal(info.persisted, 'encrypted', 'старый блок на диске должен остаться');
    assert.equal(info.inMemory, true);
    assert.equal(info.unsaved, true, 'сбой шифрования не помечен как несохранённый');
    const onDisk = JSON.parse(fs.readFileSync(path.join(root, 'settings.json'), 'utf8'));
    assert.equal(onDisk.apiKeyEnc, 'QUJDRA');
    assert.equal(onDisk.apiKey, undefined, 'новый ключ утёк на диск открытым текстом');
    assert.equal(store.getSettings().apiKey, 'NEW');
    fs.rmSync(root, { recursive: true, force: true });
  } finally {
    safeStorageStub.available = false;
    safeStorageStub.failEncrypt = false;
  }
});

test('введённый ключ не подменяется расшифрованным старым (Н8)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nl-h8-'));
  const enc = Buffer.from('enc:OLD', 'utf8').toString('base64');
  fs.writeFileSync(path.join(root, 'settings.json'), JSON.stringify({ apiKeyEnc: enc, theme: 'midnight' }), 'utf8');
  const store = storeModule.createStore(root);
  store.saveSettings({ apiKey: 'NEW', theme: 'midnight' });
  assert.equal(store.getSettings().apiKey, 'NEW');
  assert.equal(store.keyInfo().unsaved, true);
  safeStorageStub.available = true;
  try {
    assert.equal(store.getSettings().apiKey, 'NEW', 'unlock заменил введённый ключ старым');
    assert.equal(store.keyInfo().inMemory, true);
  } finally {
    safeStorageStub.available = false;
  }
  fs.rmSync(root, { recursive: true, force: true });
});

test('после миграции ключ не пропадает при сохранении другой настройки (Н9)', async () => {
  safeStorageStub.available = true;
  try {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nl-h9-'));
    fs.writeFileSync(path.join(root, 'settings.json'), JSON.stringify({ apiKey: 'plain-key', theme: 'midnight' }), 'utf8');
    const store = storeModule.createStore(root);
    store.secureKey();
    const enc = Buffer.from('enc:plain-key', 'utf8').toString('base64');
    let onDisk = JSON.parse(fs.readFileSync(path.join(root, 'settings.json'), 'utf8'));
    assert.equal(onDisk.apiKeyEnc, enc, 'миграция не записала шифртекст');
    safeStorageStub.available = false;
    store.saveSettings({ theme: 'ivory' });
    onDisk = JSON.parse(fs.readFileSync(path.join(root, 'settings.json'), 'utf8'));
    assert.equal(onDisk.apiKeyEnc, enc, 'сохранение темы стёрло шифртекст');
    assert.equal(onDisk.apiKey, undefined);
    assert.equal(store.getSettings().apiKey, 'plain-key', 'ключ потерян в памяти');
    fs.rmSync(root, { recursive: true, force: true });
  } finally {
    safeStorageStub.available = false;
  }
});

test('keepAsIs не записывает новый ключ открытым текстом (Н11)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nl-h11-'));
  fs.writeFileSync(path.join(root, 'settings.json'), JSON.stringify({ apiKey: 'OLD-PLAIN', theme: 'midnight' }), 'utf8');
  const store = storeModule.createStore(root);
  store.saveSettings({ apiKey: 'NEW', theme: 'midnight' });
  const onDisk = JSON.parse(fs.readFileSync(path.join(root, 'settings.json'), 'utf8'));
  assert.equal(onDisk.apiKey, 'OLD-PLAIN', 'новый ключ записан открытым текстом');
  assert.equal(store.getSettings().apiKey, 'NEW');
  assert.equal(store.keyInfo().unsaved, true);
  fs.rmSync(root, { recursive: true, force: true });
});

// --- Н15-Н16: имена и порядок импорта ---
test('имя пакета 1.0.9 с дефисом не считается счётчиком (Н15)', () => {
  const t = Date.now();
  assert.deepEqual(lawsModule.parseImportName(`aaaaaaaaaa-${t.toString(36)}-my-old-pack.json`), { stamp: t, seq: 0 });
  assert.deepEqual(lawsModule.parseImportName(`aaaaaaaaaa-${t.toString(36)}-z5-pack.json`), { stamp: t, seq: 5 });
  assert.equal(lawsModule.parseImportName('случайный-файл.json'), null);
});

test('реестр порядка импорта держит монотонность при откате часов (Н16)', () => {
  const userDir = path.join(outdir, 'user-registry');
  fs.mkdirSync(userDir, { recursive: true });
  const article = (title) => ({
    id: 'same-reg', country: 'KZ', code: 'ТК РК', codeShort: 'ТК РК', number: '1', title,
    text: 'Проверочная норма для реестра порядка импорта.'
  });
  // pack-older импортирован РАНЬШЕ (seq 1), но в имени БОЛЬШАЯ метка времени;
  // pack-newer импортирован позже (seq 2), часы к этому моменту откатили
  fs.writeFileSync(path.join(userDir, 'pack-older.json'), JSON.stringify({ articles: [article('Старая редакция')] }), 'utf8');
  fs.writeFileSync(path.join(userDir, 'pack-newer.json'), JSON.stringify({ articles: [article('Новая редакция')] }), 'utf8');
  fs.writeFileSync(
    path.join(userDir, 'import-order.json'),
    JSON.stringify({ last: 2, files: { 'pack-older.json': 1, 'pack-newer.json': 2 } }),
    'utf8'
  );
  const laws = makeLaws(userDir);
  const found = laws.byCountry('KZ').find((item) => item.id === 'same-reg');
  assert.equal(found?.title, 'Новая редакция', 'порядок поплыл вопреки реестру импорта');
});

// --- Н12: трёхсторонний merge заметок ---
const notesModule = await load('src/notes.ts', 'notes');

test('merge заметок не возвращает удалённую локально и не теряет новые (Н12)', () => {
  const base = [
    { id: 'n1', text: 'первая', createdAt: 't1' },
    { id: 'n2', text: 'вторая', createdAt: 't2' }
  ];
  const local = [{ id: 'n1', text: 'первая', createdAt: 't1' }];
  const server = [
    { id: 'n1', text: 'первая', createdAt: 't1' },
    { id: 'n2', text: 'вторая', createdAt: 't2' },
    { id: 'n3', text: 'серверная', createdAt: 't3' }
  ];
  const merged = notesModule.mergeNotes(base, local, server);
  assert.deepEqual(merged.map((item) => item.id), ['n1', 'n3'], 'удалённая заметка вернулась или новая потерялась');
  const added = [{ id: 'n-local', text: 'локальная', createdAt: 't4' }];
  assert.deepEqual(
    notesModule.mergeNotes(base, [...base, ...added], server).map((item) => item.id),
    ['n1', 'n2', 'n3', 'n-local'],
    'локальное добавление потерялось'
  );
});
