import fs from 'node:fs';
import path from 'node:path';

const KEEP = 3;
const MAX_CASE_BYTES = 256 * 1024 * 1024;

export type BackupSkip = { path: string; error: string };

export type BackupResult = {
  ok: boolean;
  backup?: string;
  bytes?: number;
  casesSkipped?: boolean;
  // перечень файлов, которые скопировать не удалось: пустой бэкап не считается успешным,
  // а неполный — перестаёт прикрываться общим ok: true
  skipped?: BackupSkip[];
  complete?: boolean;
  reason?: string;
};

export type BackupDecision = { level: 'none' | 'failed' | 'incomplete'; skippedCount: number; casesSkipped: boolean };

// решение по итогам копии: нужное ли подтверждение перед установкой обновления.
// Вынесено отдельно, чтобы логика была проверяемой без Electron (Б3)
export const backupConfirmDecision = (result: BackupResult): BackupDecision => {
  const skippedCount = result.skipped?.length ?? 0;
  if (!result.ok) return { level: 'failed', skippedCount, casesSkipped: true };
  // complete === false означает: есть файлы, скопировать которые не удалось —
  // такой сценарий не остаётся тихим «ok: true» (Б3)
  if (result.complete === false || result.casesSkipped || skippedCount > 0) {
    return { level: 'incomplete', skippedCount, casesSkipped: Boolean(result.casesSkipped) };
  }
  return { level: 'none', skippedCount: 0, casesSkipped: false };
};

const dirBytes = (dir: string, exclude?: string): number => {
  let total = 0;
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const target = path.join(dir, entry.name);
    // предыдущие копии — это не «данные, для которых запасаем место»:
    // без исключения оценка места росла с каждой копией и со временем
    // ложно блокировала новые копии
    if (exclude && entry.name === exclude) continue;
    try {
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) total += dirBytes(target);
      else total += fs.statSync(target).size;
    } catch {
      continue;
    }
  }
  return total;
};

// «свежий профиль» — не отсутствие одного settings.json, а отсутствие любых
// пользовательских данных: настройки могли не сохраниться, а дела/заметки — occupied
const profileHasContent = (profile: string): boolean => {
  for (const name of ['cases', 'laws-user', 'tmp']) {
    try {
      if (fs.existsSync(path.join(profile, name)) && fs.readdirSync(path.join(profile, name)).length > 0) return true;
    } catch {
      return true;
    }
  }
  for (const name of ['cases.json', 'chat.json', 'import.seq']) {
    if (fs.existsSync(path.join(profile, name))) return true;
  }
  try {
    return fs.readdirSync(profile).some((name) => name.startsWith('settings.json.corrupt-'));
  } catch {
    return true;
  }
};

// отсутствие источника — норма (файла могло не быть), ошибка копирования —
// фиксируется и далее видна в результате и manifest (Б3).
// Размер берём по источнику: сверка с целевым размером после копии ловит
// «полускопированные» файлы, за которые иначе выдала бы настоящий размер (Б3)
const copyFile = (source: string, target: string, skipped: BackupSkip[]): number | null => {
  let size = 0;
  try {
    size = fs.statSync(source).size;
  } catch {
    return null;
  }
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(source, target);
    const copied = fs.statSync(target).size;
    if (copied !== size) throw new Error(`copied ${copied} of ${size} bytes`);
    return size;
  } catch (error) {
    skipped.push({ path: source, error: error instanceof Error ? error.message : String(error) });
    return null;
  }
};

const copyTree = (
  source: string,
  target: string,
  skipped: BackupSkip[],
  files?: Record<string, number>,
  prefix?: string
): number => {
  let bytes = 0;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(source, { withFileTypes: true });
  } catch (error) {
    skipped.push({ path: source, error: error instanceof Error ? error.message : String(error) });
    return 0;
  }
  try {
    fs.mkdirSync(target, { recursive: true });
  } catch (error) {
    skipped.push({ path: target, error: error instanceof Error ? error.message : String(error) });
    return 0;
  }
  for (const entry of entries) {
    const from = path.join(source, entry.name);
    const to = path.join(target, entry.name);
    if (entry.isSymbolicLink()) {
      skipped.push({ path: from, error: 'symbolic link' });
      continue;
    }
    if (entry.isDirectory()) bytes += copyTree(from, to, skipped, files, prefix ? `${prefix}/${entry.name}` : entry.name);
    else {
      const size = copyFile(from, to, skipped);
      if (size !== null) {
        // размер каждого вложенного файла попадает в manifest: verifyFiles()
        // сверяет его уже пофайлово, а не только верхний уровень дерева
        if (files && prefix) files[`${prefix}/${entry.name}`] = size;
        bytes += size;
      }
    }
  }
  return bytes;
};

// проверка итоговой копии: manifest не гарантирует полноту, поэтому каждый
// записанный файл существует в копии и совпадает по размеру (Б3)
export const verifyFiles = (target: string, files: Record<string, number>): string[] => {
  const bad: string[] = [];
  for (const [relative, size] of Object.entries(files)) {
    if (relative.endsWith('/')) continue;
    try {
      if (fs.statSync(path.join(target, relative)).size !== size) bad.push(relative);
    } catch {
      bad.push(relative);
    }
  }
  return bad;
};

const prune = (root: string, keep: number): void => {
  let names: string[] = [];
  try {
    names = fs.readdirSync(root)
      .filter((name) => name.startsWith('b-'));
  } catch {
    return;
  }
  names.sort((a, b) => b.localeCompare(a));
  for (const name of names.slice(keep)) {
    try {
      fs.rmSync(path.join(root, name), { recursive: true, force: true });
    } catch {
      continue;
    }
  }
};

export type StartupBackup = { ran: boolean; result?: BackupResult; reason?: string };

// Б4: copyProfile() вызывается только кнопкой установки — миграции же стартуют
// при первом запуске новой версии. Фиксируем старый профиль до первых миграций:
// один раз на версию (маркер), не на свежем профиле, с проверкой места на диске
export const backupOnVersionChange = (
  profile: string,
  version: string,
  opts?: { keep?: number; maxCaseBytes?: number }
): StartupBackup => {
  if (!profile || !fs.existsSync(profile)) return { ran: false, reason: 'no profile' };
  if (!profileHasContent(profile)) return { ran: false, reason: 'fresh profile' };
  const markerFile = path.join(profile, '.backup', 'last-version.json');
  let last = '';
  try {
    last = JSON.parse(fs.readFileSync(markerFile, 'utf8')).version ?? '';
  } catch {
    last = '';
  }
  if (last === version) return { ran: false, reason: 'already backed up for this version' };
  try {
    const stats = fs.statfsSync(profile);
    const free = stats.bavail * stats.bsize;
    const need = dirBytes(profile, '.backup') + 64 * 1024 * 1024;
    if (free < need) return { ran: false, reason: `not enough disk space: ${free} < ${need}` };
  } catch {
    /* statfs недоступен — копируем без предварительной оценки */
  }
  const result = backupProfile(profile, opts?.keep, opts?.maxCaseBytes);
  // маркер «уже скопировано для этой версии» ставится только на полной копии:
  // неполная копия при следующем запуске повторится, иначе дыра навсегда
  if (result.ok && result.complete) {
    try {
      fs.mkdirSync(path.join(profile, '.backup'), { recursive: true });
      fs.writeFileSync(markerFile, JSON.stringify({ version, stamp: new Date().toISOString() }), 'utf8');
    } catch {
      /* маркер не критичен: без него следующая версия просто повторит копию */
    }
  }
  return { ran: true, result };
};

export function backupProfile(
  profile: string,
  keep: number = KEEP,
  maxCaseBytes: number = MAX_CASE_BYTES,
  stampArg?: string
): BackupResult {
  const skipped: BackupSkip[] = [];
  if (!profile || !fs.existsSync(profile)) {
    return { ok: false, reason: 'profile not found', skipped };
  }
  // Б5: имя копии уникально — миллисекунды и случайный хвост, иначе две копии
  // в одну секунду писали в один каталог и смешивали состояния. Перемешивание
  // исключается staging-каталогом: пишем в отдельное место и лишь после
  // проверки переставляем в финальное имя; ротации предшествует проверка копии
  const stamp = stampArg ?? (() => {
    const d = new Date();
    const p = (value: number, width = 2) => String(value).padStart(width, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}-${p(d.getMilliseconds(), 3)}-${Math.random().toString(36).slice(2, 6)}`;
  })();
  const root = path.join(profile, '.backup');
  try {
    fs.mkdirSync(root, { recursive: true });
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error), skipped };
  }
  for (const name of fs.readdirSync(root)) {
    // зависший staging от прерванного процесса старше часа — мусор, не состояние
    if (!name.endsWith('.staging')) continue;
    try {
      const mtime = fs.statSync(path.join(root, name)).mtimeMs;
      if (Date.now() - mtime > 60 * 60 * 1000) fs.rmSync(path.join(root, name), { recursive: true, force: true });
    } catch {
      continue;
    }
  }
  let stagingPath = '';
  let finalPath = '';
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const suffix = attempt > 0 ? `-${attempt}` : '';
    const tryStaging = path.join(root, `b-${stamp}${suffix}.staging`);
    const tryFinal = path.join(root, `b-${stamp}${suffix}`);
    try {
      fs.mkdirSync(tryStaging);
      stagingPath = tryStaging;
      finalPath = tryFinal;
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        return { ok: false, reason: error instanceof Error ? error.message : String(error), skipped };
      }
    }
  }
  if (!stagingPath) return { ok: false, reason: 'no unique backup dir', skipped };
  const target = stagingPath;
  const files: Record<string, number> = {};
  let bytes = 0;
  // settings.json.corrupt-* и tmp/journal.bak.json — часть состояния профиля:
  // их отсутствие в копии ломало бы восстановление «каталогом целиком»
  for (const relative of ['settings.json', 'settings.json.corrupt-*', 'cases.json', 'cases.json.corrupt-*', 'import.seq']) {
    if (relative.includes('*')) {
      const dir = path.join(profile, path.dirname(relative));
      const base = path.basename(relative);
      let candidates: string[] = [];
      try {
        candidates = fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => n.startsWith(base.slice(0, base.indexOf('*')))) : [];
      } catch {
        candidates = [];
      }
      for (const name of candidates) {
        const size = copyFile(path.join(dir, name), path.join(target, path.dirname(relative), name), skipped);
        if (size !== null) {
          files[path.dirname(relative) === '.' ? name : path.join(path.dirname(relative), name)] = size;
          bytes += size;
        }
      }
      continue;
    }
    const size = copyFile(path.join(profile, relative), path.join(target, relative), skipped);
    if (size !== null) {
      files[relative] = size;
      bytes += size;
    }
  }
  // пользовательские пакеты целиком, включая реестр порядка: копия на своих
  // исходных местах, чтобы восстановление каталогом возвращало профиль точно
  const lawsDir = path.join(profile, 'laws-user');
  if (fs.existsSync(lawsDir)) {
    let packNames: string[] = [];
    try {
      packNames = fs.readdirSync(lawsDir).filter((name) => name.endsWith('.json'));
    } catch {
      packNames = [];
    }
    for (const name of packNames) {
      const size = copyFile(path.join(lawsDir, name), path.join(target, 'laws-user', name), skipped);
      if (size !== null) {
        files[`laws-user/${name}`] = size;
        bytes += size;
      }
    }
  }
  const chatSize = copyFile(path.join(profile, 'chat.json'), path.join(target, 'chat.json'), skipped);
  if (chatSize !== null) {
    files['chat.json'] = chatSize;
    bytes += chatSize;
  }
  let casesSkipped = false;
  const casesDir = path.join(profile, 'cases');
  if (fs.existsSync(casesDir)) {
    // лимит проверяется по каждому делу отдельно: превышение одного крупного
    // дела не должно прятать вложения всех остальных (Б3)
    let caseEntries: fs.Dirent[] = [];
    try {
      caseEntries = fs.readdirSync(casesDir, { withFileTypes: true });
    } catch (error) {
      skipped.push({ path: casesDir, error: error instanceof Error ? error.message : String(error) });
    }
    const backupCases = path.join(target, 'cases');
    for (const entry of caseEntries) {
      const from = path.join(casesDir, entry.name);
      if (entry.isSymbolicLink()) {
        skipped.push({ path: from, error: 'symbolic link' });
        continue;
      }
      const size = entry.isDirectory() ? dirBytes(from) : (() => {
        try {
          return fs.statSync(from).size;
        } catch {
          return -1;
        }
      })();
      if (size < 0) {
        skipped.push({ path: from, error: 'stat failed' });
        continue;
      }
      if (size > maxCaseBytes) {
        casesSkipped = true;
        skipped.push({ path: from, error: `size ${size} exceeds limit ${maxCaseBytes}` });
        continue;
      }
      if (entry.isDirectory()) {
        const copied = copyTree(from, path.join(backupCases, entry.name), skipped, files, `cases/${entry.name}`);
        files[`cases/${entry.name}/`] = copied;
        bytes += copied;
      } else {
        const copied = copyFile(from, path.join(backupCases, entry.name), skipped);
        if (copied !== null) {
          files[`cases/${entry.name}`] = copied;
          bytes += copied;
        }
      }
    }
  }
  // журнал и контейнеры отложенных операций — в копии на своих местах (tmp/),
  // восстановление каталогом целиком возвращает профиль в исходное состояние
  const tmpDir = path.join(profile, 'tmp');
  const backupTmp = path.join(target, 'tmp');
  const journalSize = copyFile(path.join(tmpDir, 'journal.json'), path.join(backupTmp, 'journal.json'), skipped);
  if (journalSize !== null) {
    files['tmp/journal.json'] = journalSize;
    bytes += journalSize;
  }
  const journalBakSize = copyFile(path.join(tmpDir, 'journal.bak.json'), path.join(backupTmp, 'journal.bak.json'), skipped);
  if (journalBakSize !== null) {
    files['tmp/journal.bak.json'] = journalBakSize;
    bytes += journalBakSize;
  }
  const pendingNames = (() => {
    try {
      return fs.existsSync(tmpDir) ? fs.readdirSync(tmpDir).filter((name) => !name.startsWith('journal')) : [];
    } catch {
      return [];
    }
  })();
  for (const name of pendingNames) {
    const from = path.join(tmpDir, name);
    // контейнер отложенной операции — каталог с data внутри (park() в cases.ts):
    // копировать его как файл нельзя, иначе бэкап падает и обновление идёт без копии
    const isDir = (() => {
      try {
        return fs.statSync(from).isDirectory();
      } catch {
        return false;
      }
    })();
    if (isDir) {
      const copied = copyTree(from, path.join(backupTmp, name), skipped, files, `tmp/${name}`);
      files[`tmp/${name}/`] = copied;
      bytes += copied;
      continue;
    }
    const size = copyFile(from, path.join(backupTmp, name), skipped);
    if (size !== null) {
      files[`tmp/${name}`] = size;
      bytes += size;
    }
  }
  const missing = verifyFiles(target, files);
  for (const relative of missing) {
    skipped.push({ path: relative, error: 'verification failed' });
  }
  const complete = skipped.length === 0;
  try {
    fs.writeFileSync(
      path.join(target, 'manifest.json'),
      JSON.stringify(
        {
          created: new Date().toISOString(),
          casesSkipped,
          bytes,
          files,
          skipped,
          complete,
          // точный состав копии: Local Storage (черновики документов) средствами
          // приложения не копируется — директория открытого рантайма
          limits: ['Local Storage: черновики документов не входят в копию']
        },
        null,
        2
      ),
      'utf8'
    );
  } catch {
    // manifest — вспомогательный файл: без него копия остаётся полной
  }
  if (missing.length) {
    // проверка не прошла: staging остаётся на месте для разбора, а ротация
    // старых копий не трогается — копия не признана пригодной (Б5)
    return { ok: false, backup: target, bytes, casesSkipped, skipped, complete: false, reason: 'verification failed' };
  }
  let renamed = '';
  for (let attempt = 0; attempt < 8 && !renamed; attempt += 1) {
    const suffix = attempt > 0 ? `-${attempt}` : '';
    const candidate = path.join(root, `b-${stamp}${suffix}`);
    try {
      fs.renameSync(stagingPath, candidate);
      renamed = candidate;
    } catch {
      /* имя занято: пробуем следующий суффикс */
    }
  }
  if (!renamed) {
    return { ok: false, reason: 'backup rename failed', skipped, backup: stagingPath };
  }
  prune(root, keep);
  return { ok: true, backup: renamed, bytes, casesSkipped, skipped, complete };
}
