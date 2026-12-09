import fs from 'node:fs';
import path from 'node:path';

export type ProfileLock = { release: () => void };
export type LockResult =
  | { status: 'acquired'; lock: ProfileLock }
  | { status: 'busy'; file: string; owner?: string }
  | { status: 'error'; file: string; reason: string };

// межпроцессная блокировка профиля: два процесса с общим userData меняют
// журнал и cases.json вразнобой и уничтожают незавершённые операции друг
// друга. Лок создаётся эксклюзивно (flag: 'wx'), а перехват мёртвого лока
// идёт через атомарную претензию (claim): два процесса, увидевшие один
// мёртвый лок, не удаляют его вразнобой — претензию выигрывает ровно один,
// второй отступает по чужой свежей претензии (1.5, В4)
const OWNER_FRESH_MS = 60 * 60 * 1000;
const CLAIM_ACTIVE_MS = 15 * 1000;

export function acquireProfileLock(
  dir: string,
  options?: {
    pid?: number;
    executable?: string;
    alive?: (pid: number) => boolean;
    // тестовый хук: детерминированная имитация чередования процессов между
    // чтением лока и перехватом (В4)
    afterOwnerRead?: () => void;
  }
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
  const claimPath = `${lockPath}.stale`;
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
  const claimActive = (): boolean => {
    try {
      return Date.now() - fs.statSync(claimPath).mtimeMs < CLAIM_ACTIVE_MS;
    } catch {
      return false;
    }
  };
  const claimRelease = () => {
    try {
      fs.unlinkSync(claimPath);
    } catch {
      /* претензии уже нет */
    }
  };
  // атомарная претензия на устаревший лок: создать файл может только один
  // процесс (flag: 'wx'), зависшая чужая претензия старше CLAIM_ACTIVE_MS не
  // считается действующей и убирается тем, кто идёт следом
  const claimTake = (): 'mine' | 'foreign' | 'error' => {
    try {
      fs.writeFileSync(claimPath, JSON.stringify({ pid, stamp: Date.now(), app: executable }), { flag: 'wx' });
      return 'mine';
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return 'error';
      return claimActive() ? 'foreign' : 'mine';
    }
  };
  // .old-<pid>-<rand> — архив снятого лока: пригоден для разбора инцидента,
  // но копиться бесконечно не должен. Держим последние три
  const cleanupLockRemains = (): void => {
    let olds: string[] = [];
    try {
      olds = fs.readdirSync(path.dirname(lockPath)).filter((name) => name.startsWith(path.basename(lockPath) + '.old-'));
    } catch {
      return;
    }
    olds.sort((a, b) => {
      try {
        return fs.statSync(path.join(path.dirname(lockPath), b)).mtimeMs - fs.statSync(path.join(path.dirname(lockPath), a)).mtimeMs;
      } catch {
        return 0;
      }
    });
    for (const name of olds.slice(3)) {
      try {
        fs.rmSync(path.join(path.dirname(lockPath), name), { force: true });
      } catch {
        continue;
      }
    }
  };
  cleanupLockRemains();
  // забираем устаревший лок только если он не менялся с момента проверки:
  // сравнение содержимого отсекает перехват уже обновлённого лока (В4)
  const removeUntouched = (expected: { pid: number; stamp: number } | null): boolean => {
    const current = readOwner();
    if (current && (!expected || current.pid !== expected.pid || current.stamp !== expected.stamp)) return false;
    try {
      const moved = `${lockPath}.old-${pid}-${Math.random().toString(36).slice(2, 8)}`;
      fs.renameSync(lockPath, moved);
    } catch {
      /* лок мог исчезнуть сам: попытка создания wx в следующей попытке решит */
    }
    return true;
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
            cleanupLockRemains();
          }
        }
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        return { status: 'error', file: lockPath, reason: (error as Error).message };
      }
    }
    const owner = readOwner();
    options?.afterOwnerRead?.();
    if (owner && alive(owner.pid)) {
      // владелец жив: отказ без удаления чужого лока. Переиспользованный PID
      // чужой программы уступает дорогу, только если лок совсем старый
      const sameApp = owner.app === executable;
      if (sameApp || Date.now() - owner.stamp < OWNER_FRESH_MS) {
        return { status: 'busy', file: lockPath, owner: String(owner.pid) };
      }
      if (claimTake() !== 'mine') return { status: 'busy', file: lockPath, owner: String(owner.pid) };
      const removed = removeUntouched({ pid: owner.pid, stamp: owner.stamp });
      claimRelease();
      if (!removed) continue;
      continue;
    }
    if (owner) {
      // владелец мёртв: перехват через претензию, а не unlinkSync наперегонки (В4)
      if (claimTake() !== 'mine') return { status: 'busy', file: lockPath, owner: String(owner.pid) };
      removeUntouched({ pid: owner.pid, stamp: owner.stamp });
      claimRelease();
      continue;
    }
    // лок есть, но не читается: свежий считаем занятым, старый — мусором
    try {
      if (Date.now() - fs.statSync(lockPath).mtimeMs < OWNER_FRESH_MS) {
        return { status: 'busy', file: lockPath };
      }
    } catch (error) {
      return { status: 'error', file: lockPath, reason: (error as Error).message };
    }
    if (claimTake() !== 'mine') return { status: 'busy', file: lockPath };
    removeUntouched(null);
    claimRelease();
  }
  return { status: 'busy', file: lockPath };
}
