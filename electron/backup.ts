import fs from 'node:fs';
import path from 'node:path';

const KEEP = 3;
const MAX_CASE_BYTES = 256 * 1024 * 1024;

export type BackupResult = {
  ok: boolean;
  backup?: string;
  bytes?: number;
  casesSkipped?: boolean;
  reason?: string;
};

const dirBytes = (dir: string): number => {
  let total = 0;
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const target = path.join(dir, entry.name);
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

const copyFile = (source: string, target: string): number | null => {
  try {
    fs.statSync(source).size;
  } catch {
    return null;
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(source, target);
  return fs.statSync(target).size;
};

const copyTree = (source: string, target: string): number => {
  let bytes = 0;
  const entries = fs.readdirSync(source, { withFileTypes: true });
  fs.mkdirSync(target, { recursive: true });
  for (const entry of entries) {
    const from = path.join(source, entry.name);
    const to = path.join(target, entry.name);
    try {
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) bytes += copyTree(from, to);
      else {
        fs.copyFileSync(from, to);
        bytes += fs.statSync(to).size;
      }
    } catch {
      continue;
    }
  }
  return bytes;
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

export function backupProfile(
  profile: string,
  keep: number = KEEP,
  maxCaseBytes: number = MAX_CASE_BYTES,
  stampArg?: string
): BackupResult {
  if (!profile || !fs.existsSync(profile)) {
    return { ok: false, reason: 'profile not found' };
  }
  const stamp = stampArg ?? new Date().toISOString().replace(/[:T.]/g, '-').slice(0, 19);
  const root = path.join(profile, '.backup');
  const target = path.join(root, `b-${stamp}`);
  try {
    fs.mkdirSync(target, { recursive: true });
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
  const files: Record<string, number> = {};
  let bytes = 0;
  for (const relative of ['settings.json', 'cases.json', 'cases.json.corrupt-*', 'import.seq']) {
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
        const size = copyFile(path.join(dir, name), path.join(target, path.dirname(relative), name));
        if (size !== null) {
          files[path.dirname(relative) === '.' ? name : path.join(path.dirname(relative), name)] = size;
          bytes += size;
        }
      }
      continue;
    }
    const size = copyFile(path.join(profile, relative), path.join(target, relative));
    if (size !== null) {
      files[relative] = size;
      bytes += size;
    }
  }
  const orderDir = path.join(profile, 'laws-user');
  const orderSize = copyFile(path.join(orderDir, 'import-order.json'), path.join(target, 'import-order.json'));
  if (orderSize !== null) {
    files['import-order.json'] = orderSize;
    bytes += orderSize;
  }
  let casesSkipped = false;
  const casesDir = path.join(profile, 'cases');
  if (fs.existsSync(casesDir)) {
    const casesBytes = dirBytes(casesDir);
    if (casesBytes <= maxCaseBytes) {
      const copied = copyTree(casesDir, path.join(target, 'cases'));
      files['cases/'] = copied;
      bytes += copied;
    } else {
      casesSkipped = true;
    }
  }
  const tmpDir = path.join(profile, 'tmp');
  const journalSize = copyFile(path.join(tmpDir, 'journal.json'), path.join(target, 'journal.json'));
  if (journalSize !== null) {
    files['journal.json'] = journalSize;
    bytes += journalSize;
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
      const copied = copyTree(from, path.join(target, 'pending', name));
      files[`pending/${name}/`] = copied;
      bytes += copied;
      continue;
    }
    const size = copyFile(from, path.join(target, 'pending', name));
    if (size !== null) {
      files[`pending/${name}`] = size;
      bytes += size;
    }
  }
  try {
    fs.writeFileSync(
      path.join(target, 'manifest.json'),
      JSON.stringify(
        {
          created: new Date().toISOString(),
          casesSkipped,
          bytes,
          files
        },
        null,
        2
      ),
      'utf8'
    );
  } catch {
    // manifest — вспомогательный файл: без него копия остаётся полной
  }
  prune(root, keep);
  return { ok: true, backup: target, bytes, casesSkipped };
}
