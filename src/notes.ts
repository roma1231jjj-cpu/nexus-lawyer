import type { CaseNote } from './api';

/**
 * Трёхсторонний merge заметок по id: базовый снимок на момент запроса,
 * локальное состояние (включая удаления) и ответ сервера. Удалённая
 * пользователем заметка не возвращается из серверного ответа, локальные
 * добавления не теряются (Н12).
 */
export const mergeNotes = (base: CaseNote[], local: CaseNote[], server: CaseNote[]): CaseNote[] => {
  const baseIds = new Set(base.map((item) => item.id));
  const localIds = new Set(local.map((item) => item.id));
  const serverIds = new Set(server.map((item) => item.id));
  return [
    ...server.filter((item) => !(baseIds.has(item.id) && !localIds.has(item.id))),
    ...local.filter((item) => !serverIds.has(item.id) && !baseIds.has(item.id))
  ];
};
