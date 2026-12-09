import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { createStore } from './store';
import { createLaws } from './laws';
import { buildSources, buildSystemPrompt, listModels, offlineAnswer, streamChat, type ChatMessage } from './ai';
import { getTemplates } from './docs';
import { createCases } from './cases';
import { acquireProfileLock, type LockResult } from './profile-lock';
import { backupOnVersionChange } from './backup';
import { createUpdater, REPO, type UpdateStatus } from './updater';
import { resolveLang, tr } from './i18n';

const isDev = Boolean(process.env.VITE_DEV_SERVER_URL);
const shotsArg = process.argv.find((arg) => arg.startsWith('--shots'));

let win: BrowserWindow | null = null;
const send = (channel: string, payload: unknown) => win?.webContents.send(channel, payload);
// проблемы баз, найденные после старта окна, уходят в UI событием,
// а до создания окна копятся и выдаются с app:info
const pendingIssues: { file: string; backup?: string; blocked?: boolean; note?: string }[] = [];
const reportIssue = (issue: { file: string; backup?: string; blocked?: boolean; note?: string }) => {
  pendingIssues.push(issue);
  send('store:issues', issue);
};

// межпроцессная блокировка профиля живёт в electron/profile-lock.ts (1.5):
// при отказе показываем диагностическое окно, а не закрываем программу молча
const showProfileLockDialog = (lock: Exclude<LockResult, { status: 'acquired' }>) => {
  const language = (() => {
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'settings.json'), 'utf8'));
      return parsed && typeof parsed === 'object' && (parsed as { language?: unknown }).language === 'en' ? 'en' : 'ru';
    } catch {
      return 'ru';
    }
  })();
  try {
    dialog.showMessageBoxSync({
      type: 'error',
      title: 'Nexus-Юрист / Nexus-Lawyer',
      message: tr(resolveLang(language), 'app.profileLockedTitle'),
      detail:
        lock.status === 'busy'
          ? tr(resolveLang(language), 'app.profileLockedBody', { file: lock.file, owner: lock.owner ?? '' })
          : tr(resolveLang(language), 'app.profileLockError', { file: lock.file, reason: lock.reason })
    });
  } catch {
    /* окружение без GUI: остаётся честное сообщение в консоли */
    console.error('profile lock failed:', lock.status, lock.file);
  }
};

let store: ReturnType<typeof createStore>;
let laws: ReturnType<typeof createLaws>;
let cases: ReturnType<typeof createCases>;
let updater: ReturnType<typeof createUpdater>;
let profileLock: { release: () => void } | null = null;
const trNow = (key: Parameters<typeof tr>[1], vars?: Record<string, string | number>) =>
  tr(resolveLang(store.getSettings().language), key, vars);

if (!app.requestSingleInstanceLock()) {
  // вторая копия: не трогаем профиль, просто уходим, а существующее окно
  // поднимает обработчик second-instance у владельца лока
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });
  profileLock = null;
  const lock = acquireProfileLock(app.getPath('userData'));
  if (lock.status === 'acquired') {
    profileLock = lock.lock;
    app.on('quit', () => profileLock?.release());
  } else {
    showProfileLockDialog(lock);
    app.quit();
  }
  if (profileLock) {
    // Б4: копия до первых миграций — createCases() ниже двигает дела и журнал,
    // а следующая копия создалась бы только кнопкой новой установки
    const startupBackup = backupOnVersionChange(app.getPath('userData'), app.getVersion());
    if (startupBackup.ran && startupBackup.result) {
      const result = startupBackup.result;
      if (!result.ok) {
        reportIssue({
          file: result.backup ?? path.join(app.getPath('userData'), '.backup'),
          note: tr(resolveLang('ru'), 'app.startupBackupFailed', { reason: result.reason ?? '' })
        });
      } else if (result.complete === false) {
        // неполная копия не остаётся невидимой: пользователь должен знать,
        // что вошло не всё и где лежит копия
        const skippedNames = (result.skipped ?? []).slice(0, 3).map((item) => path.basename(item.path)).join(', ');
        reportIssue({
          file: result.backup ?? path.join(app.getPath('userData'), '.backup'),
          note: tr(resolveLang('ru'), 'app.startupBackupPartial', {
            n: result.skipped?.length ?? 0,
            files: skippedNames
          })
        });
      }
    }
    store = createStore(app.getPath('userData'), reportIssue);
    // trNow объявлен на уровне модуля: sweep выполняется прямо при
    // создании cases и может отдать issue до готовности остальных обработчиков
    laws = createLaws(
      path.join(app.isPackaged ? process.resourcesPath : path.join(app.getAppPath(), 'resources'), 'laws'),
      path.join(app.getPath('userData'), 'laws-user'),
      {
        // счётчик импорта прежней версии: по его наличию разрешаем неоднозначность
        // имён 1.0.11 (hash-время-счётчик-имя) против 1.0.9 (1.10)
        legacySeq: path.join(app.getPath('userData'), 'import.seq'),
        onIssue: (issue) =>
          reportIssue({
            file: issue.file,
            note:
              issue.note === 'importOrderBroken'
                ? trNow('app.importOrderBroken', { file: path.basename(issue.file) })
                : trNow('app.importOrderAmbiguous', { file: path.basename(issue.file) })
          })
      }
    );
    cases = createCases(app.getPath('userData'), store, (issue) => {
      if (issue.note === 'restored') {
        reportIssue({ file: issue.file, note: trNow('app.caseRestored', { file: path.basename(issue.file) }) });
      } else if (issue.note === 'stale') {
        reportIssue({ file: issue.file, note: trNow('app.trashRemoved', { file: path.basename(issue.file) }) });
      } else if (issue.note === 'deferred') {
        reportIssue({ file: issue.file, note: trNow('app.caseDeferred', { file: path.basename(issue.file) }) });
      } else if (issue.note === 'journalUncertain') {
        reportIssue({ file: issue.file, note: trNow('app.journalUncertain', { file: path.basename(issue.file) }) });
      } else if (issue.note === 'rollbackFailed') {
        reportIssue({ file: issue.file, note: trNow('app.rollbackPending', { file: path.basename(issue.file) }) });
      } else if (issue.note === 'legacyLeftover') {
        reportIssue({ file: issue.file, note: trNow('app.legacyLeftover', { file: path.basename(issue.file) }) });
      } else if (issue.note === 'legacyAmbiguous') {
        reportIssue({ file: issue.file, note: trNow('app.legacyAmbiguous', { file: path.basename(issue.file) }) });
      } else if (issue.note === 'conflict') {
        reportIssue({
          file: issue.file,
          note: trNow('app.caseConflict', { file: path.basename(issue.file), copy: path.basename(issue.detail ?? '') })
        });
      } else if (issue.note === 'journalMissing') {
        reportIssue({ file: issue.file, note: trNow('app.journalMissing', { file: issue.file }) });
      } else if (issue.note === 'unknownQuarantined') {
        reportIssue({ file: issue.file, note: trNow('app.unknownQuarantined', { file: path.basename(issue.file) }) });
      } else if (issue.note === 'unknownUntouched') {
        reportIssue({ file: issue.file, note: trNow('app.unknownUntouched', { file: path.basename(issue.file) }) });
      }
    });
    updater = createUpdater(
      (status) => win?.webContents.send('update:status', status),
      () => store.getSettings().feedUrl,
      () => store.getSettings().channel,
      () => resolveLang(store.getSettings().language)
    );
  }
}


// пути вложений принимаем только из только что завершённого диалога выбора:
// renderer не должен уметь скопировать в дело произвольный читаемый файл
// токен одноразовый, привязан к операции выбора, окну-отправителю и TTL (Н14)
const PICK_TTL = 10 * 60 * 1000;
const pendingPicks = new Map<string, { paths: string[]; stamp: number; senderId: number }>();
const prunePicks = () => {
  const stamp = Date.now();
  for (const [token, pick] of pendingPicks) if (stamp - pick.stamp > PICK_TTL) pendingPicks.delete(token);
};
const rememberPick = (paths: string[], senderId: number) => {
  prunePicks();
  const token = crypto.randomUUID();
  pendingPicks.set(token, { paths, stamp: Date.now(), senderId });
  return token;
};
const takePickedPaths = (token: unknown, sources: unknown[], senderId: number) => {
  prunePicks();
  const key = typeof token === 'string' ? token : '';
  const pick = key ? pendingPicks.get(key) : undefined;
  if (!pick) return null;
  // токен действует только в окне, которое получило его у диалога выбора:
  // скомпрометированный renderer не переиспользует чужой выбор (Н14)
  if (pick.senderId !== senderId) return null;
  const allowed = sources.filter((item) => typeof item === 'string' && pick.paths.includes(item)) as string[];
  if (!allowed.length || allowed.length !== sources.length) return null;
  pendingPicks.delete(key);
  return allowed;
};
const revokePick = (token: unknown, senderId: number) => {
  if (typeof token !== 'string') return;
  const pick = pendingPicks.get(token);
  if (pick && pick.senderId === senderId) pendingPicks.delete(token);
};

// явный реестр порядка импорта: системные часы могут идти назад и совпадать,
// поэтому монотонность держит счётчик в файле, а не Date.now() (Н15, Н16)
type ImportRegistry = { last: number; files: Record<string, number> };
const importRegistryFile = (userDir: string) => path.join(userDir, 'import-order.json');
const emptyRegistry = (): ImportRegistry => ({ last: 0, files: {} });
const readImportRegistry = (userDir: string): { reg: ImportRegistry; broken: boolean } => {
  const target = importRegistryFile(userDir);
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(target, 'utf8'));
    const holder = parsed as Partial<ImportRegistry>;
    if (
      parsed && typeof parsed === 'object' && typeof holder.last === 'number' &&
      holder.files && typeof holder.files === 'object' && !Array.isArray(holder.files)
    ) {
      return { reg: parsed as ImportRegistry, broken: false };
    }
  } catch {
    /* реестра может не быть или он повреждён */
  }
  return { reg: emptyRegistry(), broken: fs.existsSync(target) };
};
const nextImportSeq = (userDir: string) => {
  const { reg } = readImportRegistry(userDir);
  let legacy = 0;
  try {
    legacy = Number.parseInt(fs.readFileSync(path.join(path.dirname(userDir), 'import.seq'), 'utf8').trim(), 10) || 0;
  } catch {
    /* прежний счётчик может отсутствовать */
  }
  return Math.max(reg.last, legacy, ...Object.values(reg.files), 0) + 1;
};
const rememberImport = (userDir: string, name: string, seq: number) => {
  const { reg } = readImportRegistry(userDir);
  reg.last = Math.max(reg.last, seq);
  reg.files[name] = seq;
  const staged = importRegistryFile(userDir) + '.tmp';
  fs.writeFileSync(staged, JSON.stringify(reg, null, 2), 'utf8');
  fs.renameSync(staged, importRegistryFile(userDir));
};
// повреждённый реестр нельзя молча сбрасывать: сохраняем копию и предупреждаем (1.9)
const quarantineImportRegistry = (userDir: string) => {
  const { broken } = readImportRegistry(userDir);
  if (!broken) return;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backup = `${importRegistryFile(userDir)}.corrupt-${stamp}`;
  try {
    fs.renameSync(importRegistryFile(userDir), backup);
    reportIssue({ file: 'laws-user/import-order.json', backup, note: trNow('app.importOrderBroken', { file: path.basename(backup) }) });
  } catch {
    reportIssue({ file: 'laws-user/import-order.json', blocked: true, note: trNow('app.importOrderBroken', { file: 'import-order.json' }) });
  }
};

const overlayColors: Record<string, { color: string; symbolColor: string }> = {
  midnight: { color: '#08070f', symbolColor: '#efeaff' },
  ivory: { color: '#eef2fb', symbolColor: '#152048' },
  aurum: { color: '#0b0a08', symbolColor: '#f6ecd8' }
};

const isWebUrl = (value: string) => /^https?:\/\//i.test(value) || /^mailto:/i.test(value);

async function createWindow() {
  win = new BrowserWindow({
    width: 1360,
    height: 880,
    minWidth: 1060,
    minHeight: 700,
    show: false,
    backgroundColor: '#08070f',
    titleBarStyle: 'hidden',
    titleBarOverlay: { ...overlayColors[store.getSettings().theme], height: 44 },
    icon: path.join(app.getAppPath(), 'build', 'icon.ico'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: true
    }
  });

  win.once('ready-to-show', () => win?.show());

  if (isDev) {
    await win.loadURL(process.env.VITE_DEV_SERVER_URL!);
  } else {
    await win.loadFile(path.join(app.getAppPath(), 'dist', 'index.html'));
  }

  if (store.getSettings().autoUpdate) {
    // решение об автопроверке принимаем в момент запуска таймера, а не до него
    setTimeout(() => {
      if (store.getSettings().autoUpdate) updater.checkSilent();
    }, 6000);
  }

  if (shotsArg) {
    await runScreenshots();
  }
}

async function runScreenshots() {
  const dir = isDev ? path.join(process.cwd(), 'screenshots') : path.join(app.getPath('userData'), 'screenshots');
  fs.mkdirSync(dir, { recursive: true });

  const shots: { theme: string; view: string; lang: string; file: string }[] = [
    { theme: 'midnight', view: 'chat', lang: 'en', file: 'en-midnight.png' },
    { theme: 'ivory', view: 'laws', lang: 'en', file: 'en-ivory.png' },
    { theme: 'aurum', view: 'documents', lang: 'en', file: 'en-aurum.png' },
    { theme: 'ivory', view: 'chat', lang: 'en', file: 'en-chat.png' },
    { theme: 'midnight', view: 'settings', lang: 'en', file: 'en-settings.png' },
    { theme: 'midnight', view: 'documents', lang: 'en', file: 'en-docs.png' },
    { theme: 'midnight', view: 'chat', lang: 'ru', file: 'ru-chat.png' },
    { theme: 'ivory', view: 'documents', lang: 'ru', file: 'ru-docs.png' },
    { theme: 'aurum', view: 'settings', lang: 'ru', file: 'ru-settings.png' }
  ];

  await new Promise((resolve) => setTimeout(resolve, 1500));

  for (const shot of shots) {
    await win?.webContents.executeJavaScript(
      `window.__nexusShots && window.__nexusShots.set('${shot.theme}','${shot.view}','${shot.lang}')`
    );
    await new Promise((resolve) => setTimeout(resolve, 1700));
    const image = await win!.webContents.capturePage();
    fs.writeFileSync(path.join(dir, shot.file), image.toPNG());
  }

  await win?.webContents.executeJavaScript(`window.__nexusShots && window.__nexusShots.set('midnight','chat')`);
  app.quit();
}

const ALLOWED_ANSWER = new Set(['ru', 'en', 'de']);

type StoredChat = {
  role: 'user' | 'assistant';
  text: string;
  sources?: { id: string; code: string; number: string; title: string; country: string; text: string }[];
  mode?: 'ai' | 'offline';
  error?: string;
  cancelled?: boolean;
  country?: string;
};

function sanitizeChat(list: unknown): { messages: StoredChat[]; dropped: number; truncated: number } {
  const source = Array.isArray(list) ? list : [];
  let truncated = 0;
  const messages = source
    .filter((item) => item && (item.role === 'user' || item.role === 'assistant') && typeof item.text === 'string')
    .slice(-60)
    .map((item) => {
      const text = String(item.text);
      if (text.length > 8000) truncated++;
      const sources = Array.isArray(item.sources)
        ? item.sources
            .filter((source: Record<string, unknown>) => Boolean(source) && typeof source === 'object')
            .slice(0, 12)
            .map((source: Record<string, unknown>) => {
              const body = String(source.text ?? '');
              if (body.length > 1200) truncated++;
              return {
                id: String(source.id ?? '').slice(0, 80),
                code: String(source.code ?? '').slice(0, 80),
                number: String(source.number ?? '').slice(0, 40),
                title: String(source.title ?? '').slice(0, 300),
                country: String(source.country ?? '').slice(0, 8),
                text: body.slice(0, 1200)
              };
            })
        : undefined;
      return {
        role: item.role as 'user' | 'assistant',
        text: text.slice(0, 8000),
        ...(sources && sources.length ? { sources } : {}),
        ...(item.mode === 'ai' || item.mode === 'offline' ? { mode: item.mode } : {}),
        ...(typeof item.error === 'string' && item.error ? { error: item.error.slice(0, 500) } : {}),
        ...(item.cancelled === true ? { cancelled: true } : {}),
        ...(typeof item.country === 'string' && item.country ? { country: item.country.slice(0, 8) } : {}),
      };
    });
  // Ограничения не должны срабатывать молча: вызывающая сторона показывает,
  // сколько сообщений/фрагментов не поместилось в файл истории.
  return { messages, dropped: Math.max(0, source.length - messages.length), truncated };
}

function registerIpc() {
  ipcMain.handle('app:info', () => {
    // читаем все локальные базы до выдачи предупреждений: иначе повреждение
    // cases.json/chat.json обнаруживалось уже после app:info и оставалось немым
    try {
      cases.list();
      store.read('chat.json', []);
    } catch {
      /* ошибки чтения уже попали в store.takeIssues() */
    }
    return {
      version: app.getVersion(),
      platform: process.platform,
      userData: app.getPath('userData'),
      packaged: app.isPackaged,
      build: !app.isPackaged
        ? 'dev'
        : process.env.PORTABLE_EXECUTABLE_FILE
          ? 'portable'
          : process.execPath.includes('win-unpacked')
            ? 'unpacked'
            : 'installer',
      shots: Boolean(shotsArg),
      electron: process.versions.electron,
      repo: REPO,
      // повреждённая база не должна выглядеть как пустая: показываем, что именно
      // восстановлено и куда сохранена копия
      warnings: [...store.takeIssues(), ...pendingIssues.splice(0, pendingIssues.length)]
    };
  });

  ipcMain.handle('settings:get', () => store.getSettings());
  ipcMain.handle('security:key', () => store.keyInfo());
  ipcMain.handle('settings:save', (_event, patch) => {
    const safe: Record<string, unknown> = { ...patch };
    if (typeof safe.country === 'string') {
      const known = laws.listCountries().some((item) => item.code === safe.country);
      if (!known && safe.country !== 'ALL') delete safe.country;
    }
    if (typeof safe.language === 'string' && !ALLOWED_ANSWER.has(safe.language)) delete safe.language;
    if (typeof safe.answerLanguage === 'string' && !ALLOWED_ANSWER.has(safe.answerLanguage)) delete safe.answerLanguage;
    if (typeof safe.temperature === 'number') safe.temperature = Math.min(1.5, Math.max(0, safe.temperature));
    const next = store.saveSettings(safe);
    if (patch.theme && overlayColors[patch.theme]) {
      win?.setTitleBarOverlay?.({ ...overlayColors[patch.theme], height: 44 });
      win?.setBackgroundColor(patch.theme === 'ivory' ? '#eef2fb' : patch.theme === 'aurum' ? '#0b0a08' : '#08070f');
    }
    return next;
  });

  ipcMain.handle('ai:models', (_event, settings) => listModels(settings ?? store.getSettings()));

  ipcMain.handle(
    'ai:chat',
    async (_event, payload: { requestId: string; messages: ChatMessage[]; query: string; country: string; sources: boolean }) => {
      const settings = store.getSettings();
      const country = payload.country || settings.country || 'ALL';
      const countryName =
        country === 'ALL' ? undefined : laws.listCountries().find((item) => item.code === country)?.name;
      const query = String(payload.query ?? '').trim();
      const sources = payload.sources === false ? [] : buildSources(query, country, laws, 5);
      const system = buildSystemPrompt(sources, country, countryName, settings.answerLanguage || settings.language);
      const history = (Array.isArray(payload.messages) ? payload.messages : []).filter(
        (item) => item && (item.role === 'user' || item.role === 'assistant') && typeof item.content === 'string' && item.content.trim()
      );
      // вопрос пользователя обязательно должен попасть в запрос — раньше он терялся
      const messages: ChatMessage[] = [{ role: 'system', content: system }, ...history, { role: 'user', content: query }];

      const controller = new AbortController();
      streams.set(payload.requestId, controller);
      const result = await streamChat({
        settings,
        messages,
        signal: controller.signal,
        onDelta: (delta) => send('ai:chunk', { requestId: payload.requestId, delta })
      });
      streams.delete(payload.requestId);

      if (result.cancelled) {
        return { text: result.text, sources, mode: 'ai', cancelled: true };
      }
      if (result.error || !result.text.trim()) {
        return {
          text: result.text || offlineAnswer(query, sources, countryName, settings.answerLanguage || settings.language),
          sources,
          error: result.error,
          mode: result.text ? 'ai' : 'offline'
        };
      }
      return { text: result.text, sources, mode: 'ai' };
    }
  );

  ipcMain.handle('ai:stop', (_event, requestId: string) => {
    streams.get(requestId)?.abort();
    streams.delete(requestId);
    return true;
  });

  ipcMain.handle('chat:load', () => {
    const saved = store.read<StoredChat[]>('chat.json', []);
    return sanitizeChat(saved);
  });
  ipcMain.handle('chat:save', (_event, list: unknown) => {
    const result = sanitizeChat(list);
    store.write('chat.json', result.messages);
    return { ok: true, dropped: result.dropped };
  });
  ipcMain.handle('chat:clear', () => {
    store.write('chat.json', []);
    return true;
  });

  ipcMain.handle('laws:overview', () => ({
    countries: laws.listCountries(),
    counts: laws.totalByCountry(),
    total: laws.counts()
  }));
  ipcMain.handle('laws:search', (_event, payload: { query: string; country?: string }) =>
    laws.search(payload.query, payload.country, 40)
  );
  ipcMain.handle('laws:country', (_event, country: string) => ({
    articles: laws.byCountry(country),
    codes: laws.codesByCountry(country)
  }));
  ipcMain.handle('laws:packs', () => laws.packs());
  ipcMain.handle('laws:pack-remove', (_event, name: string) => {
    const safe = path.basename(String(name ?? ''));
    const target = path.join(app.getPath('userData'), 'laws-user', safe);
    // реестр порядка импорта — служебный файл: его удаление ломает порядок норм (1.8)
    if (safe === 'import-order.json' || !safe.endsWith('.json') || !fs.existsSync(target)) return { ok: false };
    try {
      fs.rmSync(target, { force: true });
      laws.reload();
      return { ok: true };
    } catch {
      return { ok: false };
    }
  });
  ipcMain.handle('laws:import', async () => {
    const result = await dialog.showOpenDialog(win!, {
      title: trNow('dialog.importTitle'),
      filters: [{ name: trNow('dialog.importFilter'), extensions: ['json'] }],
      properties: ['openFile', 'multiSelections']
    });
    if (result.canceled) return { imported: 0, skipped: 0, failed: 0, canceled: true, files: [] };
    const dir = path.join(app.getPath('userData'), 'laws-user');
    fs.mkdirSync(dir, { recursive: true });
    quarantineImportRegistry(dir);
    let imported = 0;
    let skipped = 0;
    let failed = 0;
    const files: { name: string; added: number; skipped: number; errors: string[] }[] = [];
    for (const file of result.filePaths) {
      const base = path.basename(file);
      try {
        const raw = fs.readFileSync(file, 'utf8');
        const pack = JSON.parse(raw);
        const outcome = laws.importPack(pack, true);
        if (!outcome.added && outcome.skipped === 0) {
          failed += 1;
          files.push({ name: base, added: 0, skipped: 0, errors: outcome.errors.length ? outcome.errors : ['нет статей'] });
          continue;
        }
        // имя пакета уникально и монотонно: содержимое + время + счётчик из
        // реестра порядка, одинаковые метки времени и откат часов не
        // перетасовывают порядок применения (Н15, Н16)
        const stamp = crypto.createHash('sha1').update(raw).digest('hex').slice(0, 10);
        const seq = nextImportSeq(dir);
        const target = path.join(dir, `${stamp}-${Date.now().toString(36)}-z${seq.toString(36)}-${base}`);
        fs.writeFileSync(target, JSON.stringify(pack, null, 2), 'utf8');
        try {
          rememberImport(dir, path.basename(target), seq);
        } catch {
          // транзакционность (1.9): пакет без записи реестра сортировался бы раньше
          // всех зарегистрированных, и старый пакет перебил бы его уже при reload.
          // Откатываем копию и честно сообщаем об ошибке
          try {
            fs.rmSync(target, { force: true });
            fs.rmSync(importRegistryFile(dir) + '.tmp', { force: true });
          } catch {
            reportIssue({ file: target, note: trNow('app.importOrderPending') });
          }
          failed += 1;
          files.push({ name: base, added: 0, skipped: 0, errors: [trNow('app.importOrderFailed')] });
          continue;
        }
        imported += outcome.added;
        skipped += outcome.skipped;
        files.push({ name: base, added: outcome.added, skipped: outcome.skipped, errors: outcome.errors });
      } catch (error) {
        failed += 1;
        files.push({ name: base, added: 0, skipped: 0, errors: [error instanceof Error ? error.message : 'bad json'] });
      }
    }
    laws.reload();
    return { imported, skipped, failed, canceled: false, files };
  });

  ipcMain.handle('cases:list', () => cases.list());
  ipcMain.handle('cases:save', (_event, item) => cases.save(item));
  ipcMain.handle('cases:delete', (_event, id: string) => cases.remove(id));
  ipcMain.handle('cases:note', (_event, payload: { id: string; text: string }) =>
    cases.appendNote(payload?.id, String(payload?.text ?? ''))
  );
  ipcMain.handle('cases:pick', async (event) => {
    const result = await dialog.showOpenDialog(win!, {
      title: trNow('dialog.attachTitle'),
      properties: ['openFile', 'multiSelections']
    });
    const token = result.canceled ? '' : rememberPick(result.filePaths, event.sender.id);
    return { ok: true, canceled: result.canceled, paths: result.canceled ? [] : result.filePaths, token };
  });
  ipcMain.handle('cases:pick-revoke', (event, token: unknown) => {
    revokePick(token, event.sender.id);
    return true;
  });
  ipcMain.handle('cases:attach', async (event, id: string, sources?: string[], token?: string) => {
    const item = cases.list().find((entry) => entry.id === id);
    if (!item) return { ok: false, error: 'not found', files: [] };
    // Выбор файлов отделён от сохранения карточки: отмена диалога больше не
    // фиксирует черновик. Произвольные пути отклоняем — копировать в дело
    // можно только то, что пользователь выбрал через диалог и подтвердил
    // одноразовым токеном своего окна (Н14).
    let paths: string[];
    if (Array.isArray(sources)) {
      const allowed = takePickedPaths(token, sources, event.sender.id);
      if (!allowed) return { ok: false, error: 'paths not picked', files: item.files };
      paths = allowed;
    } else {
      const result = await dialog.showOpenDialog(win!, { title: trNow('dialog.attachTitle'), properties: ['openFile', 'multiSelections'] });
      paths = result.canceled ? [] : result.filePaths;
    }
    if (!paths.length) return { ok: true, files: item.files, canceled: true };
    return cases.attach(id, paths);
  });
  ipcMain.handle('cases:removeFile', (_event, payload: { id: string; path: string }) => cases.removeFile(payload?.id, String(payload?.path ?? '')));
  ipcMain.handle('cases:openFile', async (_event, target: string) => {
    const full = cases.resolve(String(target ?? ''));
    const owner = cases.list().find((item) => item.files.some((file) => cases.resolve(file.path) === full));
    if (!owner) return { ok: false, error: 'not attachment' };
    // realpath не даёт открыть симлинк, ведущий за пределы папки дела
    if (!cases.insideCase(owner.id, full)) return { ok: false, error: 'outside' };
    if (!fs.existsSync(full)) return { ok: false, error: 'missing' };
    const error = await shell.openPath(full);
    return { ok: !error, error: error || undefined };
  });
  ipcMain.handle('cases:reveal', async (_event, id: string) => {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(String(id ?? ''))) return { ok: false, error: 'bad id' };
    const dir = cases.folder(id);
    fs.mkdirSync(dir, { recursive: true });
    const error = await shell.openPath(dir);
    return { ok: !error, error: error || undefined };
  });
  ipcMain.handle('cases:openFolder', () => shell.openPath(app.getPath('userData')));

  ipcMain.handle('docs:templates', () => {
    // язык шаблона — это язык интерфейса, а не язык ответов модели:
    // иначе при русском UI и английских ответах бланк внезапно становился английским
    const ui = store.getSettings().language;
    const lang = ui === 'en' ? 'en' : 'ru';
    return getTemplates(lang, store.getSettings().country);
  });
  ipcMain.handle('docs:export', async (_event, payload: { name: string; text: string; format: 'txt' | 'md' | 'rtf' }) => {
    const format = payload.format === 'rtf' || payload.format === 'md' ? payload.format : 'txt';
    const result = await dialog.showSaveDialog(win!, {
      title: trNow('dialog.saveDocTitle'),
      defaultPath: `${payload.name}.${format}`,
      filters: [{ name: format.toUpperCase(), extensions: [format] }]
    });
    if (result.canceled || !result.filePath) return { saved: false };
    let content = payload.text;
    if (format === 'rtf') {
      const body = payload.text
        .replace(/\\/g, '\\\\')
        .replace(/[{}]/g, (match) => `\\${match}`)
        .split('\n')
        .map((line) =>
          [...line]
            .map((char) => {
              const code = char.codePointAt(0) ?? 0;
              if (code <= 127) return char;
              // RTF \u expects a signed 16-bit UTF-16 unit; non-BMP chars need a surrogate pair.
              const unit = (value: number) => `\\u${value > 0x7fff ? value - 0x10000 : value}?`;
              if (code <= 0xffff) return unit(code);
              const rest = code - 0x10000;
              return unit(0xd800 + (rest >> 10)) + unit(0xdc00 + (rest & 0x3ff));
            })
            .join('')
        )
        .join('\\par\n');
      content = `{\\rtf1\\ansi\\deff0{\\fonttbl{\\f0 Georgia;}}{\\f0\\fs28 ${body}}}`;
    }
    fs.writeFileSync(result.filePath, content, 'utf8');
    return { saved: true, path: result.filePath };
  });

  ipcMain.handle('versions:local', () => updater.localVersions());
  ipcMain.handle('versions:remote', () => updater.remoteVersions());
  ipcMain.handle('update:check', () => updater.check());
  ipcMain.handle('update:download', () => updater.download());
  ipcMain.handle('update:install', () => updater.install());
  ipcMain.handle('update:status', () => updater.status());

  ipcMain.handle('shell:open', (_event, url: string) => {
    if (!isWebUrl(String(url ?? ''))) return { ok: false, error: 'blocked' };
    void shell.openExternal(url);
    return { ok: true };
  });
  ipcMain.handle('window:minimize', () => win?.minimize());
  ipcMain.handle('window:maximize', () => (win?.isMaximized() ? win.unmaximize() : win?.maximize()));
  ipcMain.handle('window:close', () => win?.close());
}

const streams = new Map<string, AbortController>();

app.whenReady().then(async () => {
  if (!profileLock) return;
  if (process.platform === 'win32') app.setAppUserModelId('ru.autsquad.nexuslawyer');
  store.secureKey();
  registerIpc();
  await createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
