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

// path.isAbsolute зависит от ОС: windows-путь C:\... под Linux не абсолютный.
const isAbsoluteAny = (value: string) => /^[A-Za-z]:[\\/]/.test(value) || /^[\\/]/.test(value);
const isWindowsPath = (value: string) => /^[A-Za-z]:[\\/]/.test(value);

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

export type CaseIssue = { file: string; note: string; detail?: string };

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
  const resolveStored = (target: string) => {
    if (!isAbsoluteAny(target)) return path.resolve(dir, target);
    // windows-путь под posix осмысленно не разрешается: дальше работаем
    // со строкой напрямую (миграция и проверки путей)
    if (isWindowsPath(target) && path.sep !== '\\') return target;
    return path.resolve(target);
  };
  const toStored = (target: string) => {
    const full = resolveStored(target);
    const rel = path.relative(dir, full);
    if (!rel || rel.startsWith('..') || isAbsoluteAny(rel)) return target;
    return rel.split(path.sep).join('/');
  };

  // приватный каталог временных операций: туда и только туда уходят
  // переименования при удалении, уборка трогает только его
  type Tx = { name: string; original: string; kind: 'case' | 'file'; caseId: string };
  const tmp = () => path.join(dir, 'tmp');
  const journalFile = () => path.join(tmp(), 'journal.json');
  const journalBackup = () => path.join(tmp(), 'journal.bak.json');
  const isTx = (tx: unknown): tx is Tx =>
    Boolean(tx) && typeof tx === 'object' &&
    typeof (tx as Tx).name === 'string' && typeof (tx as Tx).original === 'string' &&
    typeof (tx as Tx).caseId === 'string' && ((tx as Tx).kind === 'case' || (tx as Tx).kind === 'file');
  const parseTxFile = (file: string): { txs: Tx[]; broken: boolean } => {
    if (!fs.existsSync(file)) return { txs: [], broken: false };
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!Array.isArray(parsed)) return { txs: [], broken: true };
      const txs = parsed.filter(isTx).map((tx) => ({ name: tx.name, original: tx.original, kind: tx.kind, caseId: tx.caseId }));
      return { txs, broken: txs.length !== parsed.length };
    } catch {
      return { txs: [], broken: true };
    }
  };
  let journalUncertain = false;
  const readJournal = (): Tx[] => {
    // журналов два: основной и резервная копия предыдущего состояния.
    // Битый основной не превращается в «пустой»: берём резервный, а уборку
    // неизвестных объектов блокируем, пока журнал не восстановлен
    const main = parseTxFile(journalFile());
    const backup = parseTxFile(journalBackup());
    journalUncertain = main.broken || backup.broken;
    if (main.txs.length) return main.txs;
    return backup.txs;
  };
  // старые журналы хранили абсолютные пути: при загрузке переводим в относительные,
  // чтобы перенос папки данных не рвал связь между журналом и базой (Н5)
  let journal: Tx[] = readJournal().map((tx) => ({ ...tx, original: toStored(tx.original) }));
  const saveJournal = () => {
    fs.mkdirSync(tmp(), { recursive: true });
    const staged = journalFile() + '.tmp';
    fs.writeFileSync(staged, JSON.stringify(journal, null, 2), 'utf8');
    try {
      if (fs.existsSync(journalFile())) fs.copyFileSync(journalFile(), journalBackup());
    } catch {
      /* копия — подстраховка, её сбой не отменяет основную запись */
    }
    fs.renameSync(staged, journalFile());
  };
  const dropTx = (name: string) => {
    journal = journal.filter((entry) => entry.name !== name);
    try {
      saveJournal();
    } catch {
      /* лишняя запись безвредна: уборка решает по состоянию базы */
    }
  };
  // откладываем файл/папку в tmp: каталог создаётся эксклюзивно, поэтому два
  // удаления в одну миллисекунду не перезаписывают и не теряют чужие данные;
  // сам объект уходит внутрь каталога под постоянным именем data
  const park = (original: string, caseId: string, kind: 'case' | 'file') => {
    fs.mkdirSync(tmp(), { recursive: true });
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const name = `${Date.now().toString(36)}-${crypto.randomBytes(6).toString('hex')}`;
      const container = path.join(tmp(), name);
      const target = path.join(container, 'data');
      try {
        fs.mkdirSync(container);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
        throw error;
      }
      journal.push({ name, original: toStored(original), kind, caseId });
      try {
        saveJournal();
      } catch (error) {
        journal.pop();
        try {
          fs.rmdirSync(container);
        } catch {
          /* ignore */
        }
        throw error;
      }
      try {
        fs.renameSync(original, target);
      } catch (error) {
        journal.pop();
        try {
          saveJournal();
        } catch {
          /* оригинал на месте, незанесённая запись безвредна */
        }
        throw error;
      }
      return { name, target };
    }
    throw new Error('no unique tmp dir');
  };
  // Чтение базы различает три состояния: «корректная база», «файла ещё нет» и
  // «недоступна/повреждена». Повреждённую базу нельзя считать пустой: на этом
  // раньше строилось удаление отложенных файлов, и оно теряло данные (Н2)
  const readBase = (): { state: 'ok'; rows: unknown[] } | { state: 'missing' } | { state: 'uncertain' } => {
    let exists = false;
    try {
      exists = fs.existsSync(file());
    } catch {
      return { state: 'uncertain' };
    }
    if (exists) {
      try {
        const parsed: unknown = JSON.parse(fs.readFileSync(file(), 'utf8'));
        return Array.isArray(parsed) ? { state: 'ok', rows: parsed } : { state: 'uncertain' };
      } catch {
        return { state: 'uncertain' };
      }
    }
    // store мог увести повреждённую базу в .corrupt-*: содержимое нам недоступно
    try {
      if (fs.readdirSync(dir).some((name) => name.startsWith('cases.json.corrupt-'))) return { state: 'uncertain' };
    } catch (error) {
      // нет самой папки данных — база просто ещё не создана
      return (error as NodeJS.ErrnoException).code === 'ENOENT' ? { state: 'missing' } : { state: 'uncertain' };
    }
    return { state: 'missing' };
  };
  // одна операция — одно чтение базы: readBase() уже разбирает cases.json,
  // второй синхронный разбор в list() на больших базах занимал половину времени
  const rowsFromBase = (base: ReturnType<typeof readBase>) => (base.state === 'ok' ? base.rows : undefined);
  const refuse = (base: ReturnType<typeof readBase>) =>
    base.state === 'uncertain' ? { ok: false as const, error: 'cases unavailable' } : null;

  // содержимое отложенного объекта: файл или целое дерево папки. Одинаковое
  // имя ничего не доказывает — сравниваем фактическое содержимое (1.2)
  const hashTree = (target: string): string | null => {
    // lstat вместо stat: неожиданные симлинки — отдельный факт о дереве,
    // а не проход к чужому месту за его пределами (В2)
    const stat = fs.lstatSync(target);
    if (stat.isFile()) return 'f:' + crypto.createHash('sha256').update(fs.readFileSync(target)).digest('hex');
    if (stat.isSymbolicLink()) return 'l:' + fs.readlinkSync(target);
    if (!stat.isDirectory()) return null;
    const parts: string[] = [];
    const walk = (current: string, prefix: string) => {
      for (const entry of fs.readdirSync(current).sort()) {
        const full = path.join(current, entry);
        const rel = prefix ? `${prefix}/${entry}` : entry;
        const info = fs.lstatSync(full);
        if (info.isDirectory()) {
          // пустой каталог — тоже часть структуры: удаление временного дерева
          // не должно стирать пустые папки оригинала (В2)
          parts.push(`${rel}/`);
          walk(full, rel);
        } else if (info.isSymbolicLink()) {
          parts.push(`${rel}>link:${fs.readlinkSync(full)}`);
        } else {
          parts.push(`${rel}:${crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex')}`);
        }
      }
    };
    walk(target, '');
    return 'd:' + parts.join('|');
  };
  const sameContent = (left: string, right: string) => {
    try {
      const a = hashTree(left);
      const b = hashTree(right);
      return a !== null && a === b;
    } catch {
      return false;
    }
  };
  const uniqueSibling = (target: string) => {
    const ext = path.extname(target);
    const stem = target.slice(0, target.length - ext.length) || target;
    for (let index = 1; ; index += 1) {
      const candidate = `${stem}.restored-${index}${ext}`;
      if (!fs.existsSync(candidate)) return candidate;
    }
  };

  // запись всё ещё ссылается на отложенный файл/дело? тогда откат — restore,
  // иначе база уже обновлена и tmp-копию нужно только удалить
  const stillReferenced = (tx: Tx, rows: unknown[], candidates: string[]) =>
    rows.some((row) => {
      const item = row as Partial<LegalCase>;
      if (!item || item.id !== tx.caseId) return false;
      if (tx.kind === 'case') return true;
      return (
        Array.isArray(item.files) &&
        item.files.some((entry) => candidates.includes(resolveStored(String(entry?.path ?? ''))))
      );
    });

  // старые вложения хранили абсолютные пути: после переноса базы они указывают
  // мимо. Пробуем найти файл в той же структуре внутри новой папки данных.
  const legacyCandidate = (target: string) => {
    if (!isAbsoluteAny(target)) return null;
    // последнее вхождение: сам профиль может лежать в папке cases, тогда
    // первый маркер указывает мимо настоящей папки дел
    const marker = /[\\/]cases[\\/]/gi;
    let found: RegExpExecArray | null = null;
    let match: RegExpExecArray | null;
    while ((match = marker.exec(target))) found = match;
    if (!found) return null;
    const rest = target.slice(found.index + found[0].length).split(/[\\/]+/);
    const id = rest.shift() ?? '';
    if (!ID_RE.test(id)) return null;
    // rest может быть пустым: в журнале отложено целое дело — назначение
    // восстанавливается в корень новой папки дел (Н5)
    return path.join(root(), id, ...rest);
  };

  const suffixOf = (name: string) => {
    const match = /\.deleting-([0-9A-Za-z-]+)$/.exec(name);
    return match ? name.slice(0, match.index) : null;
  };
  // остатки старых версий двух форматов: до 1.0.9 временные копии оставались
  // рядом с делами и вложениями — и как префикс .deleting-*, и как реальный
  // суффикс вида doc.txt.deleting-<время>-<случайное>. Восстанавливаем только
  // то, на что ещё ссылается целая база, остальное не трогаем и сообщаем (Н6, 1.3)
  const migrateLegacyDeleting = () => {
    const base = readBase();
    let entries: string[];
    try {
      entries = fs.existsSync(root()) ? fs.readdirSync(root()) : [];
    } catch {
      return;
    }
    const caseRow = (id: string) =>
      base.state === 'ok' ? base.rows.find((row) => (row as Partial<LegalCase>)?.id === id) : undefined;
    for (const entry of entries) {
      const parkedPath = path.join(root(), entry);
      if (entry.startsWith('.deleting-')) {
        const id = entry.slice('.deleting-'.length);
        const originalCase = path.join(root(), id);
        if (ID_RE.test(id) && caseRow(id) && !fs.existsSync(originalCase)) {
          try {
            fs.renameSync(parkedPath, originalCase);
            onIssue?.({ file: originalCase, note: 'restored' });
            continue;
          } catch {
            /* оставляем как есть и сообщаем ниже */
          }
        }
        onIssue?.({ file: parkedPath, note: 'legacyLeftover' });
        continue;
      }
      const caseBase = suffixOf(entry);
      if (!caseBase) continue;
      const originalCase = path.join(root(), caseBase);
      if (ID_RE.test(caseBase) && caseRow(caseBase) && !fs.existsSync(originalCase)) {
        try {
          fs.renameSync(parkedPath, originalCase);
          onIssue?.({ file: originalCase, note: 'restored' });
          continue;
        } catch {
          /* оставляем как есть и сообщаем ниже */
        }
      }
      onIssue?.({ file: parkedPath, note: 'legacyLeftover' });
    }
    for (const id of entries.filter((name) => ID_RE.test(name) && fs.existsSync(path.join(root(), name)))) {
      const caseDir = path.join(root(), id);
      let files: string[];
      try {
        files = fs.readdirSync(caseDir);
      } catch {
        continue;
      }
      const row = caseRow(id) as Partial<LegalCase> | undefined;
      for (const entry of files) {
        const parkedPath = path.join(caseDir, entry);
        const referenced = (original: string) =>
          base.state === 'ok' &&
          Boolean(row) &&
          Array.isArray(row?.files) &&
          row!.files.some((f) => resolveStored(String(f?.path ?? '')) === original);
        if (entry.startsWith('.deleting-')) {
          const original = path.join(caseDir, entry.slice('.deleting-'.length));
          if (referenced(original) && !fs.existsSync(original)) {
            try {
              fs.renameSync(parkedPath, original);
              onIssue?.({ file: original, note: 'restored' });
              continue;
            } catch {
              /* оставляем как есть и сообщаем ниже */
            }
          }
          onIssue?.({ file: parkedPath, note: 'legacyLeftover' });
          continue;
        }
        const fileBase = suffixOf(entry);
        if (!fileBase) continue;
        const original = path.join(caseDir, fileBase);
        // В1: кандидат сам может быть действующим вложением (legacy-формат и
        // новый формат называли файлы по-разному, маска не различает их).
        // Переименование живого вложения по маске молча рвёт вторую запись базы
        if (referenced(original) && !fs.existsSync(original) && referenced(parkedPath)) {
          onIssue?.({ file: parkedPath, note: 'legacyAmbiguous' });
          continue;
        }
        if (referenced(original) && !fs.existsSync(original)) {
          try {
            fs.renameSync(parkedPath, original);
            onIssue?.({ file: original, note: 'restored' });
            continue;
          } catch {
            /* оставляем как есть и сообщаем ниже */
          }
        }
        onIssue?.({ file: parkedPath, note: 'legacyLeftover' });
      }
    }
  };

  // путь отложенного объекта: журнал старых версий хранит абсолютный путь
  // старого профиля. После переноса userData ищем ту же структуру в новой
  // папке — иначе проверка ссылки сравнивает несравнимые пути (Н5)
  // варианты пути отложенного объекта: журнал старых версий хранит абсолютный
  // путь старого профиля. После переноса userData та же структура ищется в
  // новой папке, иначе проверка ссылки сравнивает несравнимые пути (Н5).
  // Первым идёт путь в текущем профиле — туда и восстанавливаем
  const txPaths = (tx: Tx) => {
    const direct = resolveStored(tx.original);
    if (!isAbsoluteAny(tx.original)) return [direct];
    const legacy = legacyCandidate(direct);
    return legacy && legacy !== direct ? [legacy, direct] : [direct];
  };

  const sweep = () => {
    for (const tx of [...journal]) {
      const candidates = txPaths(tx);
      const original = candidates[0];
      const target = path.join(tmp(), tx.name, 'data');
      try {
        const existing = candidates.find((item) => fs.existsSync(item));
        if (existing) {
          if (fs.existsSync(target)) {
            if (sameContent(target, existing)) {
              fs.rmSync(target, { recursive: true, force: true });
            } else {
              // по пути уже лежит другой файл, а в tmp — единственная копия
              // прежнего содержимого: сохраняем обе версии, не выбирая молча (1.2)
              const restored = uniqueSibling(existing);
              fs.mkdirSync(path.dirname(restored), { recursive: true });
              fs.renameSync(target, restored);
              onIssue?.({ file: existing, note: 'conflict', detail: restored });
            }
          }
          dropTx(tx.name);
          continue;
        }
        if (fs.existsSync(target)) {
          const base = readBase();
          if (base.state !== 'ok') {
            // нет базы или она повреждена: отсутствие cases.json не доказывает,
            // что удаление подтверждено, — состояние неопределённое, копию храним (1.1)
            onIssue?.({ file: original, note: 'deferred' });
            continue;
          }
          if (stillReferenced(tx, base.rows, candidates)) {
            fs.mkdirSync(path.dirname(original), { recursive: true });
            fs.renameSync(target, original);
            onIssue?.({ file: original, note: 'restored' });
          } else {
            fs.rmSync(target, { recursive: true, force: true });
            onIssue?.({ file: original, note: 'stale' });
          }
        }
        dropTx(tx.name);
      } catch {
        /* не блокируем запуск: недоубранное останется до следующего старта */
      }
    }
    let orphans: string[];
    try {
      orphans = fs.existsSync(tmp()) ? fs.readdirSync(tmp()) : [];
    } catch {
      return;
    }
    if (journalUncertain) {
      // журнал не читается: среди «сирот» могут оказаться контейнеры с данными,
      // поэтому аварийную уборку не проводим до восстановления журнала (Н1)
      onIssue?.({ file: journalFile(), note: 'journalUncertain' });
      return;
    }
    const known = new Set([...journal.map((tx) => tx.name), 'journal.json', 'journal.bak.json', 'journal.json.tmp', 'quarantine']);
    // пустой каталог в tmp не несёт данных (например, остаток конфликта):
    // карантин для него — ложная тревога, просто убираем
    const unknown = orphans.filter((name) => {
      if (known.has(name)) return false;
      try {
        const full = path.join(tmp(), name);
        return !(fs.statSync(full).isDirectory() && fs.readdirSync(full).length === 0);
      } catch {
        return true;
      }
    });
    for (const name of orphans) {
      if (known.has(name)) continue;
      try {
        const full = path.join(tmp(), name);
        if (fs.statSync(full).isDirectory() && fs.readdirSync(full).length === 0) fs.rmdirSync(full);
      } catch {
        continue;
      }
    }
    if (!unknown.length) return;
    if (!fs.existsSync(journalFile()) && !fs.existsSync(journalBackup())) {
      // обоих журналов нет, а в tmp что-то лежит: состояние неопределённое,
      // удалять нельзя — показываем путь и ждём безопасного восстановления (1.4)
      onIssue?.({ file: journalFile(), note: 'journalMissing' });
      return;
    }
    // В3: пустой журнал — не доказательство, что неизвестные контейнеры лишние:
    // это могут быть остатки частичной или внешней миграции, неполного
    // восстановления. Карантин вместо удаления, решение за пользователем
    const quarantineDir = path.join(tmp(), 'quarantine');
    let quarantined = 0;
    for (const name of unknown) {
      try {
        fs.mkdirSync(quarantineDir, { recursive: true });
        const destination = path.join(quarantineDir, name);
        if (fs.existsSync(destination)) continue;
        fs.renameSync(path.join(tmp(), name), destination);
        onIssue?.({ file: destination, note: 'unknownQuarantined' });
        quarantined += 1;
      } catch {
        // переместить не удалось: сам объект остаётся нетронутым на месте (В3)
        onIssue?.({ file: path.join(tmp(), name), note: 'unknownUntouched' });
      }
    }
  };
  migrateLegacyDeleting();
  sweep();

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

  const list = (presetRows?: unknown[]) => {
    const saved = presetRows ?? store.read<unknown>('cases.json', []);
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
            if (isAbsoluteAny(entry.path)) {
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
    const base = readBase();
    const blocked = refuse(base);
    if (blocked) return blocked;
    const items = list(rowsFromBase(base));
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
    const base = readBase();
    const blocked = refuse(base);
    if (blocked) return blocked;
    const items = list(rowsFromBase(base));
    const next = items.filter((entry) => entry.id !== id);
    if (next.length === items.length) return { ok: false as const, error: 'not found' };
    // Папку сначала переименовываем в приватный tmp: если запись базы
    // упадёт, дело можно вернуть, а не потерять вместе с файлами.
    const exists = fs.existsSync(folder(id));
    let parked: { name: string; target: string } | null = null;
    try {
      if (exists) parked = park(folder(id), id, 'case');
    } catch (error) {
      return { ok: false as const, error: error instanceof Error ? error.message : 'files not removed' };
    }
    try {
      store.write('cases.json', next);
    } catch (error) {
      if (parked) {
        let restored = false;
        try {
          fs.renameSync(parked.target, folder(id));
          restored = true;
        } catch {
          // откат не удался: запись журнала сохраняется, tmp-копия остаётся
          // и не удаляется до успешного восстановления (Н3)
          onIssue?.({ file: path.join(tmp(), parked.name, 'data'), note: 'rollbackFailed' });
        }
        if (restored) dropTx(parked.name);
      }
      return { ok: false as const, error: error instanceof Error ? error.message : 'cases not saved' };
    }
    if (parked) {
      dropTx(parked.name);
      try {
        fs.rmSync(parked.target, { recursive: true, force: true });
        fs.rmdirSync(path.join(tmp(), parked.name));
      } catch {
        /* запись уже консистентна: остаток уберёт уборка, без восстановления */
      }
    }
    return { ok: true as const };
  };

  const appendNote = (id: string, text: string) => {
    if (!ID_RE.test(id)) return { ok: false as const, error: 'bad id' };
    const base = readBase();
    const blocked = refuse(base);
    if (blocked) return blocked;
    const items = list(rowsFromBase(base));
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
    const base = readBase();
    const blocked = refuse(base);
    if (blocked) return { ...blocked, files: [] as CaseFile[] };
    const items = list(rowsFromBase(base));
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
    const base = readBase();
    const blocked = refuse(base);
    if (blocked) return blocked;
    const items = list(rowsFromBase(base));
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
    // Файл откладываем в приватный tmp: если база не запишется, вернём его на место.
    const exists = fs.existsSync(full);
    let parked: { name: string; target: string } | null = null;
    try {
      if (exists) parked = park(full, id, 'file');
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
        let restored = false;
        try {
          fs.renameSync(parked.target, full);
          restored = true;
        } catch {
          // откат не удался: журнал не трогаем, путь копии уходит пользователю (Н3)
          onIssue?.({ file: path.join(tmp(), parked.name, 'data'), note: 'rollbackFailed' });
        }
        if (restored) dropTx(parked.name);
      }
      return { ok: false as const, error: error instanceof Error ? error.message : 'cases not saved' };
    }
    if (parked) {
      dropTx(parked.name);
      try {
        fs.rmSync(parked.target, { force: true });
        fs.rmdirSync(path.join(tmp(), parked.name));
      } catch {
        /* запись уже консистентна: остаток уберёт уборка, без восстановления */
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
