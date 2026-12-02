import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export type CaseFile = { name: string; path: string; size: number; addedAt: string };
export type CaseNote = { id: string; text: string; createdAt: string };
export type LegalCase = {
  id: string;
  title: string;
  client: string;
  status: 'open' | 'work' | 'closed';
  country: string;
  summary: string;
  notes: CaseNote[];
  files: CaseFile[];
  createdAt: string;
  updatedAt: string;
  version?: number;
};

const now = () => new Date().toISOString();

const clean = (value: unknown, max: number) => String(value ?? '').slice(0, max);
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const safeId = (value: unknown) => clean(value, 64).replace(/[^A-Za-z0-9_-]/g, '');

const normalize = (item: Partial<LegalCase>): LegalCase => ({
  // id попадает в path.join: `..` и слэши не должны выводить за папку дел
  id: safeId(item.id),
  title: clean(item.title, 200),
  client: clean(item.client, 200),
  status: item.status === 'work' || item.status === 'closed' ? item.status : 'open',
  country: clean(item.country, 8),
  summary: clean(item.summary, 4000),
  notes: Array.isArray(item.notes)
    ? item.notes
        .filter((note) => note && typeof note.text === 'string')
        .map((note) => ({
          id: clean(note.id, 64),
          text: String(note.text).slice(0, 20000),
          createdAt: clean(note.createdAt, 40) || now()
        }))
    : [],
  files: Array.isArray(item.files)
    ? item.files
        .filter((file) => file && typeof file.path === 'string')
        .map((file) => ({
          name: clean(file.name, 200),
          path: String(file.path),
          size: Number(file.size) || 0,
          addedAt: clean(file.addedAt, 40) || now()
        }))
    : [],
  createdAt: clean(item.createdAt, 40) || now(),
  updatedAt: clean(item.updatedAt, 40) || now(),
  version: Number(item.version) || 1
});

export type CaseIssue = { file: string; note: string };

export function createCases(
  dir: string,
  store: { read: <T>(name: string, fallback: T) => T; write: (name: string, data: unknown) => void },
  onIssue?: (issue: CaseIssue) => void
) {
  const file = () => path.join(dir, 'cases.json');
  const root = () => path.join(dir, 'cases');
  const folder = (id: string) => {
    if (!ID_RE.test(id)) throw new Error('bad case id');
    return path.join(root(), id);
  };

  // Пути вложений храним относительно папки данных: перенос userData на
  // другой диск/компьютер не должен ломать открытие файлов.
  const resolveStored = (target: string) => (path.isAbsolute(target) ? path.resolve(target) : path.resolve(dir, target));
  const toStored = (target: string) => {
    const full = resolveStored(target);
    const rel = path.relative(dir, full);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return target;
    return rel.split(path.sep).join('/');
  };
  // уникальное имя корзины: два удаления в одну миллисекунду или совпадение
  // имён не должны перезаписать и потерять чужой файл
  const trashName = () => `.deleting-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;

  // аварийные остатки удаления: файл/папка остались под *.deleting-* после сбоя.
  // Если оригинал на месте — мусор удаляем, если нет — восстанавливаем.
  const sweepDeleting = () => {
    const walk = (base: string, depth: number) => {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(base, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const full = path.join(base, entry.name);
        const at = entry.name.indexOf('.deleting-');
        if (at <= 0) {
          if (entry.isDirectory() && depth > 0) walk(full, depth - 1);
          continue;
        }
        const original = path.join(base, entry.name.slice(0, at));
        try {
          if (fs.existsSync(original)) {
            fs.rmSync(full, { recursive: true, force: true });
            onIssue?.({ file: entry.name, note: 'stale' });
          } else {
            fs.renameSync(full, original);
            onIssue?.({ file: original, note: 'restored' });
          }
        } catch {
          /* не блокируем запуск: недоубранное останется до следующего старта */
        }
      }
    };
    walk(root(), 2);
  };
  sweepDeleting();

  // старые вложения хранили абсолютные пути: после переноса базы они указывают
  // мимо. Пробуем найти файл в той же структуре внутри новой папки данных.
  const legacyCandidate = (target: string) => {
    if (!path.isAbsolute(target)) return null;
    const marker = /[\\/]cases[\\/]/i.exec(target);
    if (!marker) return null;
    const rest = target.slice((marker.index ?? 0) + marker[0].length).split(/[\\/]+/);
    const id = rest.shift() ?? '';
    if (!ID_RE.test(id) || !rest.length) return null;
    return path.join(root(), id, ...rest);
  };

  const insideReal = (target: string, base: string) => {
    const full = path.resolve(target);
    const rootPath = path.resolve(base);
    if (full !== rootPath && !full.startsWith(rootPath + path.sep)) return false;
    try {
      const real = fs.realpathSync.native(full);
      const realRoot = fs.realpathSync.native(rootPath);
      return real === realRoot || real.startsWith(realRoot + path.sep);
    } catch {
      // для открытия/удаления файл уже должен существовать; несуществующий
      // путь сюда не попадает, а битая ссылка считается выходом наружу
      return false;
    }
  };

  const list = () => {
    const saved = store.read<unknown>('cases.json', []);
    const rows = Array.isArray(saved) ? saved : [];
    let migrated = false;
    const items = rows
      .filter((item): item is Partial<LegalCase> => Boolean(item) && typeof item === 'object')
      .map((item) => {
        const normalized = normalize(item);
        return {
          ...normalized,
          files: normalized.files.map((entry) => {
            let candidate = toStored(resolveStored(entry.path));
            if (path.isAbsolute(entry.path)) {
              const legacy = legacyCandidate(entry.path);
              if (legacy && fs.existsSync(legacy)) {
                candidate = toStored(legacy);
                migrated = true;
              }
            }
            return { ...entry, path: candidate };
          })
        };
      });
    // старые абсолютные пути переводим в относительные и сразу фиксируем в базе,
    // иначе перенос папки данных ломал доступ к вложениям
    if (migrated) {
      try {
        store.write('cases.json', items);
      } catch {
        /* конвертация повторится при следующем чтении */
      }
    }
    return items;
  };

  const save = (raw: Partial<LegalCase>) => {
    const items = list();
    // не обрезаем заметки/файлы молча: лучше честно отказать, чем потерять
    // часть данных при следующем сохранении
    if (Array.isArray(raw.notes) && raw.notes.length > 200) {
      return { ok: false as const, error: 'notes limit 200' };
    }
    if (Array.isArray(raw.files) && raw.files.length > 200) {
      return { ok: false as const, error: 'files limit 200' };
    }
    const next = normalize({ ...raw, updatedAt: now() });
    if (!next.id) next.id = `case-${Date.now().toString(36)}`;
    const index = items.findIndex((entry) => entry.id === next.id);
    if (index >= 0) {
      const current = items[index];
      const expected = Number(raw.version);
      if (Number.isFinite(expected) && expected > 0 && current.version && expected < current.version) {
        return { ok: false as const, error: 'stale', current };
      }
      next.version = (current.version ?? 1) + 1;
      next.createdAt = current.createdAt;
      items[index] = next;
    } else {
      next.version = 1;
      items.unshift(next);
    }
    store.write('cases.json', items);
    return { ok: true as const, item: next };
  };

  const remove = (id: string) => {
    if (!ID_RE.test(id)) return { ok: false as const, error: 'bad id' };
    const items = list();
    const next = items.filter((entry) => entry.id !== id);
    if (next.length === items.length) return { ok: false as const, error: 'not found' };
    // Папку сначала переименовываем в корзину рядом: если запись базы
    // упадёт, дело можно вернуть, а не потерять вместе с файлами.
    const trash = `${folder(id)}${trashName()}`;
    let parked = false;
    try {
      if (fs.existsSync(folder(id))) {
        fs.renameSync(folder(id), trash);
        parked = true;
      }
    } catch (error) {
      return { ok: false as const, error: error instanceof Error ? error.message : 'files not removed' };
    }
    try {
      store.write('cases.json', next);
    } catch (error) {
      if (parked) {
        try {
          fs.renameSync(trash, folder(id));
        } catch {
          /* файлы остались в корзине рядом с делом */
        }
      }
      return { ok: false as const, error: error instanceof Error ? error.message : 'cases not saved' };
    }
    if (parked) {
      try {
        fs.rmSync(trash, { recursive: true, force: true });
      } catch {
        /* удалим при следующей уборке, запись уже консистентна */
      }
    }
    return { ok: true as const };
  };

  const appendNote = (id: string, text: string) => {
    if (!ID_RE.test(id)) return { ok: false as const, error: 'bad id' };
    const items = list();
    const item = items.find((entry) => entry.id === id);
    if (!item) return { ok: false as const, error: 'not found' };
    if (item.notes.length >= 200) return { ok: false as const, error: 'notes limit 200' };
    item.notes = [...item.notes, { id: `note-${Date.now().toString(36)}`, text: String(text).slice(0, 20000), createdAt: now() }];
    item.updatedAt = now();
    item.version = (item.version ?? 1) + 1;
    store.write('cases.json', items);
    return { ok: true as const, item };
  };

  const attach = (id: string, sources: string[]) => {
    if (!ID_RE.test(id)) return { ok: false as const, error: 'bad id', files: [] as CaseFile[] };
    const items = list();
    const item = items.find((entry) => entry.id === id);
    if (!item) return { ok: false as const, error: 'not found', files: [] as CaseFile[] };
    if (item.files.length + sources.length > 200) {
      return { ok: false as const, error: 'files limit 200', files: item.files };
    }
    const target = folder(id);
    fs.mkdirSync(target, { recursive: true });
    const created: string[] = [];
    const added: CaseFile[] = [];
    const unique = (name: string) => {
      const ext = path.extname(name);
      const base = name.slice(0, name.length - ext.length) || 'file';
      let candidate = name;
      let index = 1;
      while (fs.existsSync(path.join(target, candidate))) candidate = `${base}-${index++}${ext}`;
      return candidate;
    };
    try {
      for (const source of sources) {
        if (!fs.statSync(source).isFile()) throw new Error('not a file');
        // одинаковые имена не перезаписывают предыдущее вложение
        const name = unique(path.basename(source));
        const copy = path.join(target, name);
        fs.copyFileSync(source, copy);
        created.push(copy);
        added.push({ name, path: toStored(copy), size: fs.statSync(copy).size, addedAt: now() });
      }
    } catch (error) {
      // откатываем частичное копирование, чтобы не оставлять бесхозные файлы
      for (const copy of created) {
        try {
          fs.rmSync(copy, { force: true });
        } catch {
          /* ignore */
        }
      }
      return { ok: false as const, error: error instanceof Error ? error.message : 'copy failed', files: item.files };
    }
    item.files = [...item.files, ...added];
    item.updatedAt = now();
    item.version = (item.version ?? 1) + 1;
    try {
      store.write('cases.json', items);
    } catch (error) {
      // копии уже на диске: убираем их, чтобы не оставлять файлы без записи
      for (const copy of created) {
        try {
          fs.rmSync(copy, { force: true });
        } catch {
          /* ignore */
        }
      }
      return { ok: false as const, error: error instanceof Error ? error.message : 'cases not saved', files: item.files };
    }
    return { ok: true as const, item, files: item.files };
  };

  const removeFile = (id: string, target: string) => {
    if (!ID_RE.test(id)) return { ok: false as const, error: 'bad id' };
    const items = list();
    const item = items.find((entry) => entry.id === id);
    if (!item) return { ok: false as const, error: 'not found' };
    const full = resolveStored(target);
    const file = item.files.find((entry) => resolveStored(entry.path) === full);
    if (!file) return { ok: false as const, error: 'file not found' };
    // путь должен оставаться в лексических пределах папки дела; realpath
    // проверяем только для существующего файла — удалённый вручную с диска
    // файл просто убираем из карточки без ошибки
    const casePath = path.resolve(folder(id));
    if (full !== casePath && !full.startsWith(casePath + path.sep)) return { ok: false as const, error: 'outside' };
    if (fs.existsSync(full) && !insideReal(full, folder(id))) return { ok: false as const, error: 'outside' };
    // Файл откладываем рядом: если база не запишется, вернём его на место.
    const trash = `${full}${trashName()}`;
    let parked = false;
    try {
      if (fs.existsSync(full)) {
        fs.renameSync(full, trash);
        parked = true;
      }
    } catch (error) {
      return { ok: false as const, error: error instanceof Error ? error.message : 'file not removed' };
    }
    item.files = item.files.filter((entry) => resolveStored(entry.path) !== full);
    item.updatedAt = now();
    item.version = (item.version ?? 1) + 1;
    try {
      store.write('cases.json', items);
    } catch (error) {
      if (parked) {
        try {
          fs.renameSync(trash, full);
        } catch {
          /* отложенный файл остаётся рядом, данные не потеряны */
        }
      }
      return { ok: false as const, error: error instanceof Error ? error.message : 'cases not saved' };
    }
    if (parked) {
      try {
        fs.rmSync(trash, { force: true });
      } catch {
        /* удалим при следующей уборке */
      }
    }
    return { ok: true as const, item };
  };

  const inside = (target: string) => {
    // открывать/удалять можно только вложения, а не любой файл внутри userData.
    // Для ещё не созданного пути достаточно лексической проверки; существующий
    // путь дополнительно проверяется через realpath (симлинки).
    const full = resolveStored(target);
    const caseRoot = path.resolve(root());
    const lexical = full === caseRoot || full.startsWith(caseRoot + path.sep);
    return lexical && (!fs.existsSync(full) || insideReal(full, caseRoot));
  };
  const insideCase = (id: string, target: string) => {
    if (!ID_RE.test(id)) return false;
    return insideReal(resolveStored(target), folder(id));
  };

  return { list, save, remove, appendNote, attach, removeFile, inside, insideCase, resolve: resolveStored, folder, file };
}

export type Cases = ReturnType<typeof createCases>;
