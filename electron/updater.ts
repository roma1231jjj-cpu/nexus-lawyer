import { app, dialog } from 'electron';
import { autoUpdater } from 'electron-updater';
import { tr, type Lang } from './i18n';
import fs from 'node:fs';
import path from 'node:path';
import { backupProfile, backupConfirmDecision } from './backup';

export type UpdateStatus = {
  stage: 'idle' | 'checking' | 'available' | 'none' | 'downloading' | 'ready' | 'error' | 'dev';
  version?: string;
  notes?: string;
  percent?: number;
  message?: string;
  releaseDate?: string;
};

export const REPO = { owner: 'roma1231jjj-cpu', repo: 'nexus-lawyer' };

export function createUpdater(send: (status: UpdateStatus) => void, feedUrl: () => string, channel: () => 'stable' | 'beta', lang: () => Lang) {
  let status: UpdateStatus = { stage: 'idle' };
  let silent = false;

  const localize = (key: Parameters<typeof tr>[1], vars?: Record<string, string | number>) => tr(lang(), key, vars);

  // каждый этап начинается с чистого листа: иначе после ошибки оставался старый процент и версия
  const push = (next: Partial<UpdateStatus>, reset = false) => {
    status = reset
      ? { stage: next.stage ?? 'idle', ...next }
      : { ...status, ...next };
    send(status);
  };

  const portable = Boolean(process.env.PORTABLE_EXECUTABLE_DIR) || /portable/i.test(process.env.NEXUS_LAWYER_BUILD ?? '');

  // Скачивание и установка — только по явной кнопке пользователя.
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater.allowPrerelease = channel() === 'beta';
  autoUpdater.logger = null;

  const configure = () => {
    const custom = feedUrl();
    autoUpdater.setFeedURL(
      custom
        ? { provider: 'generic', url: custom, channel: channel() === 'beta' ? 'beta' : 'latest' }
        : { provider: 'github', owner: REPO.owner, repo: REPO.repo }
    );
    autoUpdater.allowPrerelease = channel() === 'beta';
  };

  autoUpdater.on('checking-for-update', () => push({ stage: 'checking', message: localize('idle.checking') }, true));
  autoUpdater.on('update-available', (info) =>
    push({ stage: 'available', version: info.version, notes: typeof info.releaseNotes === 'string' ? info.releaseNotes : '', releaseDate: info.releaseDate, percent: undefined }, true)
  );
  autoUpdater.on('update-not-available', (info) => push({ stage: 'none', version: info.version, percent: undefined, message: localize('idle.actual') }, true));
  autoUpdater.on('download-progress', (progress) => push({ stage: 'downloading', percent: Math.round(progress.percent) }));
  autoUpdater.on('update-downloaded', (info) => push({ stage: 'ready', version: info.version, percent: 100, message: localize('idle.downloaded') }, true));
  autoUpdater.on('error', (error) => {
    const raw = error?.message ?? '';
    if (/No published versions/i.test(raw)) {
      push({ stage: 'none', percent: undefined, message: localize('idle.noReleases') }, true);
      return;
    }
    if (/404/i.test(raw)) {
      // 404 — это сломанный фид или удалённый репозиторий, а не «релизов пока нет».
      // Молчаливое «нет обновлений» скрывало от пользователя реальную ошибку.
      push({
        stage: 'error',
        percent: undefined,
        message: localize(feedUrl() ? 'idle.feed404' : 'idle.github404')
      }, true);
      return;
    }
    if (portable) {
      push({ stage: 'error', percent: undefined, message: localize('idle.portableUpdate') }, true);
      return;
    }
    if (silent) {
      push({ stage: 'idle', percent: undefined, message: localize('idle.silentFailed', { error: raw }) }, true);
      return;
    }
    push({ stage: 'error', percent: undefined, message: raw }, true);
  });

  return {
    status: () => status,
    async check() {
      silent = false;
      if (!app.isPackaged) {
        push({ stage: 'dev', message: localize('idle.dev', { version: app.getVersion() }) });
        return status;
      }
      try {
        configure();
        await autoUpdater.checkForUpdates();
      } catch (error) {
        push({ stage: 'error', message: error instanceof Error ? error.message : localize('idle.checkError') });
      }
      return status;
    },
    async checkSilent() {
      if (!app.isPackaged) return status;
      silent = true;
      try {
        configure();
        await autoUpdater.checkForUpdates();
      } catch (error) {
        const raw = error instanceof Error ? error.message : localize('idle.noNetwork');
        if (/No published versions/i.test(raw)) {
          push({ stage: 'idle', message: localize('idle.noReleasesShort2') });
        } else if (/404/i.test(raw)) {
          push({ stage: 'error', message: localize(feedUrl() ? 'idle.feed404' : 'idle.github404') });
        } else {
          push({ stage: 'idle', message: localize('idle.silentFailed', { error: raw }) });
        }
      } finally {
        silent = false;
      }
      return status;
    },
    async download() {
      try {
        await autoUpdater.downloadUpdate();
      } catch (error) {
        push({ stage: 'error', message: error instanceof Error ? error.message : localize('idle.downloadError') });
      }
      return status;
    },
    install() {
      if (portable) {
        push({ stage: 'error', message: localize('idle.portableUpdate') }, true);
        return { ok: false, portable: true, message: localize('idle.portableUpdate') };
      }
      if (status.stage !== 'ready') {
        return { ok: false, portable: false, message: localize('idle.notReady') };
      }
      let backup: ReturnType<typeof backupProfile> = { ok: false, reason: 'backup threw', complete: false, skipped: [] };
      try {
        backup = backupProfile(app.getPath('userData'));
      } catch (error) {
        console.error('profile backup failed:', error instanceof Error ? error.message : String(error));
        backup = { ok: false, reason: error instanceof Error ? error.message : String(error), complete: false, skipped: [] };
      }
      // неполная или сорванная копия — не повод молча выпускать установку:
      // пользователь решает сам, справедлив ли риск (Б1, Б3)
      const decision = backupConfirmDecision(backup);
      if (decision.level !== 'none') {
        try {
          const skippedText = decision.skippedCount > 0
            ? localize('idle.backupSkippedCount', { n: decision.skippedCount })
            : '';
          const casesText = decision.casesSkipped
            ? (skippedText ? '\n' : '') + localize('idle.backupCasesOverLimit')
            : '';
          const choice = dialog.showMessageBoxSync({
            type: 'warning',
            buttons: [localize('idle.backupContinue'), localize('idle.backupCancel')],
            defaultId: 1,
            cancelId: 1,
            message:
              decision.level === 'failed'
                ? localize('idle.backupFailed')
                : localize('idle.backupIncomplete'),
            detail: [
              backup.backup ? localize('idle.backupPath', { path: backup.backup }) : '',
              backup.reason ? localize('idle.backupReason', { reason: backup.reason }) : '',
              skippedText + casesText
            ].filter(Boolean).join('\n')
          });
          if (choice === 1) {
            push({ stage: 'ready', message: localize('idle.backupStopped') });
            return { ok: false, portable: false, message: localize('idle.backupStopped') };
          }
        } catch {
          // окружение без диалога: не блокируем установку, но и не скываем факт
          console.warn('profile backup incomplete:', decision.level, backup.backup ?? '', backup.reason ?? '');
        }
      }
      setImmediate(() => autoUpdater.quitAndInstall(false, true));
      return { ok: true, portable: false };
    },
    localVersions() {
      const candidates = [
        path.join(process.resourcesPath ?? '', 'versions.json'),
        path.join(app.getAppPath(), 'resources', 'versions.json'),
        path.join(app.getAppPath(), 'versions.json')
      ];
      for (const candidate of candidates) {
        try {
          return JSON.parse(fs.readFileSync(candidate, 'utf8'));
        } catch {
          continue;
        }
      }
      return [];
    },
    async remoteVersions() {
      try {
        const response = await fetch(`https://api.github.com/repos/${REPO.owner}/${REPO.repo}/releases`, {
          headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Nexus-Lawyer' },
          signal: AbortSignal.timeout(9000)
        });
        if (!response.ok) return { ok: false, items: [], error: `GitHub HTTP ${response.status}` };
        const data = (await response.json()) as {
          tag_name: string;
          name: string;
          published_at: string;
          prerelease: boolean;
          body: string;
          assets: { name: string; size: number; browser_download_url: string }[];
        }[];
        return {
          ok: true,
          items: data.map((release) => ({
            tag: release.tag_name,
            name: release.name || release.tag_name,
            publishedAt: release.published_at,
            prerelease: release.prerelease,
            notes: release.body ?? '',
            assets: release.assets.map((asset) => ({ name: asset.name, size: asset.size, url: asset.browser_download_url }))
          }))
        };
      } catch (error) {
        return { ok: false, items: [], error: error instanceof Error ? error.message : localize('idle.networkError') };
      }
    }
  };
}

export type Updater = ReturnType<typeof createUpdater>;
