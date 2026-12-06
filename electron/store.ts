import fs from 'node:fs';
import path from 'node:path';
import { app, safeStorage } from 'electron';

export type Settings = {
  baseUrl: string;
  model: string;
  apiKey: string;
  temperature: number;
  theme: 'midnight' | 'ivory' | 'aurum';
  channel: 'stable' | 'beta';
  language: string;
  answerLanguage: string;
  feedUrl: string;
  autoUpdate: boolean;
  country: string;
};

export const defaultSettings: Settings = {
  baseUrl: 'http://127.0.0.1:11434/v1',
  model: 'llama3.1',
  apiKey: '',
  temperature: 0.25,
  theme: 'midnight',
  channel: 'stable',
  language: 'ru',
  answerLanguage: 'ru',
  feedUrl: '',
  autoUpdate: true,
  country: 'ALL'
};

const LANGS = new Set(['ru', 'en', 'de']);

type StoredSettings = Partial<Settings> & { apiKeyEnc?: string };

function canEncrypt() {
  try {
    return app.isReady() && safeStorage.isEncryptionAvailable();
  } catch {
    return false;
  }
}

/**
 * Ключ API храним через DPAPI (Windows) / Keychain, а не открытым текстом.
 * Расшифровка возможна только после app.ready, поэтому createStore()
 * оставляет зашифрованный блок как есть и не подменяет ключ пустой строкой.
 */
function decodeSettings(input: unknown): Partial<Settings> {
  const raw: StoredSettings =
    input && typeof input === 'object' && !Array.isArray(input) ? (input as StoredSettings) : {};
  const next = { ...raw };
  delete next.apiKeyEnc;
  // если ключ уже зашифрован, открытая копия не должна попадать в память/файл
  if (raw.apiKeyEnc) delete next.apiKey;
  return next;
}

export type StoreIssue = { file: string; backup?: string; blocked?: boolean };

export type IssueListener = (issue: StoreIssue) => void;

export function createStore(dir: string, onIssue?: IssueListener) {
  const file = (name: string) => path.join(dir, name);
  const blockedWrites = new Set<string>();
  const issues: StoreIssue[] = [];
  const read = <T,>(name: string, fallback: T): T => {
    const target = file(name);
    try {
      return JSON.parse(fs.readFileSync(target, 'utf8')) as T;
    } catch (error) {
      if (!fs.existsSync(target)) return fallback;
      // Карантин — только для ошибки разбора JSON. Ошибку доступа/чтения
      // нельзя выдавать за «повреждённый файл»: файл мог быть занят или
      // защищён правами, и переименовывать его нельзя.
      if (!(error instanceof SyntaxError)) {
        blockedWrites.add(name);
        const issue: StoreIssue = { file: name, blocked: true };
        issues.push(issue);
        onIssue?.(issue);
        return fallback;
      }
      // Повреждённый файл уводим в .corrupt-* и только потом отдаём fallback.
      // Раньше копия создавалась, но битый оригинал оставался на месте, и
      // следующее сохранение молча затирало его.
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const backup = target + '.corrupt-' + stamp;
      try {
        fs.renameSync(target, backup);
        blockedWrites.delete(name);
        const issue: StoreIssue = { file: name, backup };
        issues.push(issue);
        onIssue?.(issue);
      } catch {
        blockedWrites.add(name);
        const issue: StoreIssue = { file: name, blocked: true };
        issues.push(issue);
        onIssue?.(issue);
      }
      return fallback;
    }
  };
  const write = (name: string, data: unknown) => {
    if (blockedWrites.has(name)) {
      throw new Error(name + ' повреждён: не удалось сохранить копию .corrupt, запись остановлена');
    }
    fs.mkdirSync(dir, { recursive: true });
    const target = file(name);
    fs.writeFileSync(target + '.tmp', JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(target + '.tmp', target);
  };

  const loaded = read<unknown>('settings.json', {});
  const raw: StoredSettings =
    loaded && typeof loaded === 'object' && !Array.isArray(loaded) ? (loaded as StoredSettings) : {};
  const saved = decodeSettings(raw);
  let keyEncrypted = !!raw.apiKeyEnc;
  // зашифрованный ключ держим до app.ready и расшифровываем лениво
  let pendingEnc = typeof raw.apiKeyEnc === 'string' ? raw.apiKeyEnc : '';
  let decodeTried = !pendingEnc;
  let settings: Settings = { ...defaultSettings, ...saved };
  // где сейчас лежит ключ: encrypted — в apiKeyEnc, plaintext — старый файл,
  // none — только в памяти (после сохранения без доступного шифрования)
  let keyPersisted: 'encrypted' | 'plaintext' | 'none' = raw.apiKeyEnc
    ? 'encrypted'
    : typeof raw.apiKey === 'string' && raw.apiKey
      ? 'plaintext'
      : 'none';
  // открытая копия могла остаться рядом с apiKeyEnc после сбоя миграции
  let plaintextOnDisk = typeof raw.apiKey === 'string' && Boolean(raw.apiKey);
  // прежнее значение на диске: keepAsIs сохраняет его, а не новый ввод (Н11)
  let savedPlainKey = plaintextOnDisk ? String(raw.apiKey) : '';
  // ключ в памяти отличается от сохранённого: новый ключ не записан на диск
  let keyUnsaved = false;
  // пользователь явно вводил ключ: автоматическая расшифровка старого
  // блока больше не подменяет его ввод (Н8)
  let manualKey = false;

  /** До ready safeStorage недоступен: пробуем позже, блок не теряем. */
  const unlock = () => {
    if (decodeTried || !pendingEnc || !canEncrypt() || manualKey) return;
    try {
      settings.apiKey = safeStorage.decryptString(Buffer.from(pendingEnc, 'base64'));
      decodeTried = true;
    } catch {
      // временный сбой (другой профиль, недоступное хранилище ОС): блок цел,
      // не помечаем попытку израсходованной — расшифровку повторим при следующем обращении
      if (!settings.apiKey) settings.apiKey = '';
    }
  };
  // раньше один язык отвечал и за интерфейс, и за ответы — разводим их
  if (!saved.answerLanguage) settings.answerLanguage = LANGS.has(settings.language) ? settings.language : 'ru';
  if (!LANGS.has(settings.language)) settings.language = 'ru';
  if (!LANGS.has(settings.answerLanguage)) settings.answerLanguage = 'ru';

  return {
    getSettings: () => {
      unlock();
      return settings;
    },
    saveSettings(patch: Partial<Settings>) {
      unlock();
      const merged = { ...settings, ...patch };
      if (!LANGS.has(merged.language)) merged.language = 'ru';
      if (!LANGS.has(merged.answerLanguage)) merged.answerLanguage = merged.language;
      const stored: StoredSettings = { ...merged };
      // вычисляем новое состояние ключа до записи: в память оно попадает только
      // после успешной записи, иначе при сбое файл разойдётся с памятью
      const next = {
        apiKey: merged.apiKey,
        pendingEnc,
        keyEncrypted,
        keyPersisted,
        plaintextOnDisk,
        decodeTried,
        keyUnsaved,
        manualKey
      };
      const encrypt = () => {
        next.pendingEnc = safeStorage.encryptString(next.apiKey).toString('base64');
        stored.apiKeyEnc = next.pendingEnc;
        delete stored.apiKey;
        next.keyEncrypted = true;
        next.keyPersisted = 'encrypted';
        next.plaintextOnDisk = false;
        next.decodeTried = true;
        next.keyUnsaved = false;
      };
      const sessionOnly = () => {
        delete stored.apiKey;
        delete stored.apiKeyEnc;
        next.pendingEnc = '';
        next.keyEncrypted = false;
        next.keyPersisted = 'none';
        next.plaintextOnDisk = false;
        next.decodeTried = true;
        next.keyUnsaved = false;
      };
      // шифрование недоступно, но ключ уже лежит на диске: сохраняем то,
      // что есть, не стирая и не подменяя его
      const keepAsIs = () => {
        if (next.pendingEnc) {
          stored.apiKeyEnc = next.pendingEnc;
          delete stored.apiKey;
          next.keyEncrypted = true;
          next.keyPersisted = 'encrypted';
          next.plaintextOnDisk = false;
        } else if (keyPersisted === 'plaintext' && savedPlainKey) {
          // на диске остаётся прежний сохранённый ключ, а не новый ввод:
          // записать новый секрет открытым текстом без явного согласия нельзя (Н11)
          stored.apiKey = savedPlainKey;
          next.plaintextOnDisk = true;
        } else {
          sessionOnly();
        }
      };
      if ('apiKey' in patch) {
        // ключ меняют явно: пустое значение означает «стереть»
        if (!patch.apiKey) {
          delete stored.apiKey;
          delete stored.apiKeyEnc;
          next.pendingEnc = '';
          next.keyEncrypted = false;
          next.keyPersisted = 'none';
          next.plaintextOnDisk = false;
          next.decodeTried = true;
          next.keyUnsaved = false;
          next.manualKey = false;
        } else {
          next.manualKey = true;
          if (canEncrypt()) {
            try {
              encrypt();
            } catch {
              keepAsIs();
              // шифрование упало после успешной проверки доступности: старый
              // блок остался на диске, новый ключ — только в памяти (Н7)
              next.keyUnsaved = true;
            }
          } else if (keyPersisted !== 'none') {
            // явная смена ключа при недоступном шифровании: старый блок на диске
            // не стираем, чтобы не терять сохранённый ключ вместе с сохранением темы
            keepAsIs();
            // старый блок остался на диске, новый ключ — только в памяти
            next.keyUnsaved = keyPersisted === 'encrypted' || next.apiKey !== savedPlainKey;
          } else {
            sessionOnly();
          }
        }
      } else if (next.apiKey && canEncrypt()) {
        // сохранение другой настройки попутно мигрирует ключ в зашифрованный вид
        try {
          encrypt();
        } catch {
          keepAsIs();
        }
      } else if (next.pendingEnc) {
        // ключ не удалось расшифровать (до ready, другой профиль/сбой), но блок цел:
        // обычное сохранение темы не должно стирать его с диска
        stored.apiKeyEnc = next.pendingEnc;
        delete stored.apiKey;
        next.keyEncrypted = true;
        next.keyPersisted = 'encrypted';
        next.plaintextOnDisk = false;
      } else if (keyPersisted === 'plaintext') {
        // недоступное шифрование: на диске остаётся прежний сохранённый ключ.
        // Новое значение нельзя записать открытым текстом даже при сохранении
        // другой настройки — до успешного шифрования держим старое (1.6)
        stored.apiKey = savedPlainKey;
        next.plaintextOnDisk = true;
        next.keyUnsaved = next.apiKey !== savedPlainKey;
      } else if (next.apiKey) {
        // ключ есть только в памяти: без шифрования он остаётся сессионным
        sessionOnly();
      } else {
        delete stored.apiKey;
        delete stored.apiKeyEnc;
        next.keyEncrypted = false;
        next.keyPersisted = 'none';
      }
      write('settings.json', stored);
      settings = merged;
      pendingEnc = next.pendingEnc;
      keyEncrypted = next.keyEncrypted;
      keyPersisted = next.keyPersisted;
      plaintextOnDisk = next.plaintextOnDisk;
      decodeTried = next.decodeTried;
      keyUnsaved = next.keyUnsaved;
      manualKey = next.manualKey;
      return settings;
    },
    /** Одноразовая миграция ключа из старого settings.json после app.ready. */
    secureKey() {
      unlock();
      if (!settings.apiKey) {
        // расшифровать не удалось, но рядом мог остаться старый открытый ключ:
        // убираем его, сохранив зашифрованный блок
        if (keyEncrypted && plaintextOnDisk && pendingEnc) {
          try {
            const stored: StoredSettings = { ...settings, apiKeyEnc: pendingEnc };
            delete stored.apiKey;
            write('settings.json', stored);
            plaintextOnDisk = false;
          } catch {
            /* запись не удалась: попробуем при следующем сохранении */
          }
        }
        return;
      }
      if (keyEncrypted) {
        // рядом с apiKeyEnc мог остаться старый открытый ключ: убираем его
        if (!plaintextOnDisk) return;
        try {
          const stored: StoredSettings = { ...settings, apiKeyEnc: pendingEnc };
          delete stored.apiKey;
          write('settings.json', stored);
          plaintextOnDisk = false;
          keyPersisted = 'encrypted';
        } catch {
          /* запись не удалась: попробуем при следующем сохранении */
        }
        return;
      }
      if (!canEncrypt()) {
        // шифрование недоступно: открытый ключ оставляем на диске как есть —
        // удаление потеряло бы его при закрытии приложения
        return;
      }
      try {
        const enc = safeStorage.encryptString(settings.apiKey).toString('base64');
        const stored: StoredSettings = { ...settings, apiKeyEnc: enc };
        delete stored.apiKey;
        write('settings.json', stored);
        // синхронизируем все поля: незакобновленный pendingEnc после миграции
        // приводил к потере ключа при следующем сохранении без шифрования (Н9)
        pendingEnc = enc;
        keyEncrypted = true;
        keyPersisted = 'encrypted';
        plaintextOnDisk = false;
        decodeTried = true;
      } catch {
        /* не critical: ключ останется в памяти, но не открытым текстом */
      }
    },
    keyInfo() {
      return { encryption: canEncrypt(), persisted: keyPersisted, inMemory: Boolean(settings.apiKey), unsaved: keyUnsaved };
    },
    takeIssues() {
      return issues.splice(0, issues.length);
    },
    read,
    write,
    file
  };
}

export type Store = ReturnType<typeof createStore>;
