import { afterEach, describe, expect, it, vi } from 'vitest';
import { createProject, createTask, setProjectStatus, setTaskStatus } from '@/core/commands';
import { completedLogbookTaskIds } from '@/core/selectors';
import { Harness } from '@/core/testing';
import { restoreItem, trashLogbookTasks } from '../actions';
import { useApp } from '../store';

vi.mock('@/db/local', () => ({ persistPatches: async () => undefined }));

afterEach(() => { useApp.setState(useApp.getInitialState(), true); });

function setup() {
  const h = new Harness();
  const add = (title: string) => h.run(createTask(h.db, h.ctx(), {
    title, target: { parentType: 'inbox', parentId: null, headingId: null },
  })).id;
  const first = add('Read');
  const second = add('Shop @ market');
  const canceled = add('Canceled');
  const open = add('Open');
  const project = h.run(createProject(h.db, h.ctx(), { title: 'Finished project' })).id;
  h.apply(setProjectStatus(h.db, h.ctx(), project, 'completed'));
  h.apply(setTaskStatus(h.db, h.ctx(), canceled, 'canceled'));
  h.apply(setTaskStatus(h.db, h.ctx(), first, 'completed'));
  h.advanceDays(1);
  h.apply(setTaskStatus(h.db, h.ctx(), second, 'completed'));
  useApp.setState({ db: h.db, ownerId: h.ownerId, today: h.today, view: 'logbook' });
  return { h, first, second, canceled, open, project };
}

describe('Logbook cleanup', () => {
  it('moves only completed tasks across days in one undoable action', () => {
    const { h, first, second, canceled, open, project } = setup();
    const ids = completedLogbookTaskIds(useApp.getState().list());
    expect(ids).toEqual([second, first]);
    trashLogbookTasks([...ids, canceled, open, project]);
    const state = useApp.getState();
    expect(state.list('trash').sections[0]!.items.map((item) => item.id).sort()).toEqual([...ids].sort());
    expect(state.db.projects).toEqual(h.db.projects);
    expect(state.undoStack).toHaveLength(1);
    expect(state.toasts.at(-1)?.actionLabel).toBe('Undo');
    state.toasts.at(-1)?.action?.();
    expect(useApp.getState().db).toEqual(h.db);
  });

  it('skips reopened and newly completed tasks while confirming, and restores completion intact', () => {
    const { h, first, second, open } = setup();
    const ids = completedLogbookTaskIds(useApp.getState().list());
    h.apply(setTaskStatus(h.db, h.ctx(), first, 'open'));
    h.apply(setTaskStatus(h.db, h.ctx(), open, 'completed'));
    useApp.setState({ db: h.db });
    trashLogbookTasks(ids);
    expect(useApp.getState().pending.map((op) => op.entityId)).toEqual([second]);
    restoreItem(second);
    expect(useApp.getState().db.tasks[second]).toMatchObject({
      status: 'completed', completedAt: h.db.tasks[second]!.completedAt, deletedAt: null,
    });
    expect(completedLogbookTaskIds(useApp.getState().list())).toContain(second);
  });

  it('respects a filtered Logbook even when passed additional IDs', () => {
    const { first, second } = setup();
    useApp.setState({ tagFilter: { mode: 'include', tagIds: [], untagged: true } });
    trashLogbookTasks([first, second]);
    expect(useApp.getState().pending.map((op) => op.entityId)).toEqual([first]);
  });
});
