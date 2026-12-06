import fs from 'node:fs';
import path from 'node:path';

export type ProfileLock = { release: () => void };
export type LockResult =
  | { status: 'acquired'; lock: ProfileLock }
  | { status: 'busy'; file: string; owner?: string }
  | { status: 'error'; file: string; reason: string };

// межпроцессная блокировка профиля: два процесса с общим userData меняют
// журнал и cases.json вразнобой и уничтожают незавершённые операции друг
// друга. Лок создаётся эксклюзивно (flag: 'wx'): прежняя последовательность
// «прочитал PID → проверил → удалил → создал» позволяла двум процессам
// пройти проверку одновременно и стать владельцами вдвоём (1.5)
const OWNER_FRESH_MS = 60 * 60 * 1000;

export function acquireProfileLock(
  dir: string,
  options?: { pid?: number; executable?: string; alive?: (pid: number) => boolean }
): LockResult {
  const pid = options?.pid ?? process.pid;
  const executable = options?.executable ?? process.execPath;
  const alive =
    options?.alive ??
    ((owner: number) => {
      try {
        process.kill(owner, 0);
        return true;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'EPERM';
      }
    });
  const lockPath = path.join(dir, 'profile.lock');
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (error) {
    return { status: 'error', file: lockPath, reason: (error as Error).message };
  }
  const payload = JSON.stringify({ pid, stamp: Date.now(), app: executable });
  const readOwner = (): { pid: number; stamp: number; app: string } | null => {
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      const holder = parsed as { pid?: unknown; stamp?: unknown; app?: unknown };
      if (parsed && typeof parsed === 'object' && Number.isFinite(holder.pid)) {
        return {
          pid: Number(holder.pid),
          stamp: Number(holder.stamp) || 0,
          app: typeof holder.app === 'string' ? holder.app : ''
        };
      }
    } catch {
      return null;
    }
    return null;
  };
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      fs.writeFileSync(lockPath, payload, { flag: 'wx' });
      return {
        status: 'acquired',
        lock: {
          release: () => {
            try {
              // снимаем только свой лок: чужой (перехваченный другим процессом) не трогаем
              const owner = readOwner();
              if (owner && owner.pid !== pid) return;
              fs.unlinkSync(lockPath);
            } catch {
              /* лок уже снят */
            }
          }
        }
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        return { status: 'error', file: lockPath, reason: (error as Error).message };
      }
    }
    const owner = readOwner();
    if (owner && alive(owner.pid)) {
      // владелец жив: отказ без удаления чужого лока. Переиспользованный PID
      // чужой программы уступает дорогу, только если лок совсем старый
      const sameApp = owner.app === executable;
      if (sameApp || Date.now() - owner.stamp < OWNER_FRESH_MS) {
        return { status: 'busy', file: lockPath, owner: String(owner.pid) };
      }
      try {
        fs.unlinkSync(lockPath);
      } catch {
        return { status: 'busy', file: lockPath, owner: String(owner.pid) };
      }
      continue;
    }
    if (owner) {
      // владелец мёртв: забираем устаревший лок и пробуем снова
      try {
        fs.unlinkSync(lockPath);
      } catch {
        return { status: 'busy', file: lockPath, owner: String(owner.pid) };
      }
      continue;
    }
    // лок есть, но не читается: свежий считаем занятым, старый — мусором
    try {
      if (Date.now() - fs.statSync(lockPath).mtimeMs < OWNER_FRESH_MS) {
        return { status: 'busy', file: lockPath };
      }
      fs.unlinkSync(lockPath);
    } catch (error) {
      return { status: 'error', file: lockPath, reason: (error as Error).message };
    }
  }
  return { status: 'busy', file: lockPath };
}
