import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { GET as list, POST as create } from '@/app/api/v1/tasks/route';
import { GET as detail, PATCH as edit } from '@/app/api/v1/tasks/[id]/route';
import { POST as project } from '@/app/api/v1/projects/route';
import * as tokens from '@/app/api/auth/tokens/route';
import { hashToken, storedScope, tokenSession } from '../automation';
import { dailyTasks } from '../../../scripts/daily-tasks.mjs';

const mocks = vi.hoisted(() => ({ query: vi.fn(), transaction: vi.fn(), session: vi.fn() }));
vi.mock('../db', () => ({ query: mocks.query, withTransaction: mocks.transaction }));
vi.mock('../auth', async (load) => ({ ...await load<typeof import('../auth')>(), currentSession: mocks.session }));
vi.mock('../env', () => ({ syncConfigured: () => true }));

const read = 'td_read_' + 'x'.repeat(43);
const legacy = 'a'.repeat(43);
const task = (id: string, deadline: string | null, more = {}) => ({
  id, deadline, title: 'Task ' + id, notes: 'private', deletedAt: null, status: 'open', startDate: null, ...more,
});
const rows = [
  task('a', '2026-10-22'), task('b', '2026-10-21'), task('c', '2026-10-23'),
  task('d', null, { isInToday: true }), task('e', null, { startDate: '2026-10-24' }),
  task('f', '2026-10-22', { status: 'completed' }), task('g', '2026-10-22', { deletedAt: 'yesterday' }),
  task('h', '2026-10-22'), task('i', null),
];
const req = (method = 'GET', search = '', token = read, body?: string) =>
  new Request('https://example.test/api/v1/tasks' + search, {
    method, headers: { authorization: 'Bearer ' + token, 'idempotency-key': 'retry' }, body,
  });
const context = (id: string) => ({ params: Promise.resolve({ id }) });

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-10-23T03:46:00Z'));
  mocks.session.mockResolvedValue({ ownerId: 'owner' });
  mocks.query.mockImplementation(async (sql: string, args: string[]) => {
    if (sql.includes('join accounts')) {
      expect(sql).toContain('t.revoked_at is null and a.deleted_at is null');
      const hash = [hashToken(legacy), hashToken(read, 'tasks:read')].find((value) => args.includes(value));
      return hash ? [{ id: 'token', owner_id: 'owner', token_hash: hash }] : [];
    }
    if (sql.includes('from entities')) {
      expect(args[0]).toBe('owner');
      expect(sql).toContain('owner_id = $1');
      expect(sql).toContain('removed = false');
      if (args[1] === 'repeatTemplates') return [{ data: { id: 'series', deletedAt: null } }];
      if (args[1] === 'occurrenceLinks') return [{ data: { templateId: 'series', materializedId: 'h', deletedAt: null } }];
      return (args[1] === 'settings' ? [{ id: 'settings', planningTimeZone: 'America/Indianapolis' }] : rows)
        .map((data) => ({ data }));
    }
    return [];
  });
});
afterEach(() => { vi.restoreAllMocks(); });

describe('automation permissions', () => {
  it('issues scoped tokens, hides digests, and keeps old deployments from accepting scoped credentials', async () => {
    const issued = await tokens.POST(req('POST', '', '', JSON.stringify({ scope: 'tasks:read' })));
    const { token, scope } = await issued.json();
    expect(scope).toBe('tasks:read');
    expect(token).toMatch(/^td_read_/);
    const stored = mocks.query.mock.calls[0]![1][3];
    expect(stored).toBe(hashToken(token, 'tasks:read'));
    expect(stored).not.toBe(createHash('sha256').update(token).digest('hex'));
    expect(stored).not.toContain(token);
    expect(storedScope('unknown')).toBeNull();
    mocks.query.mockResolvedValueOnce([{ id: 'one', token_hash: stored }, { id: 'two', token_hash: hashToken(legacy) }]);
    expect(await (await tokens.GET()).json()).toEqual({ tokens: [
      { id: 'one', scope: 'tasks:read' }, { id: 'two', scope: 'full' },
    ] });
    await tokens.DELETE(req('DELETE', '?id=one'));
    expect(mocks.query).toHaveBeenLastCalledWith(expect.stringContaining('where id = $1 and owner_id = $2'), ['one', 'owner']);
  });

  it('preserves name-only issuance without upgrading malformed requests', async () => {
    for (const body of ['{', 'null', '{"scopes":["tasks:read"]}', '{"scope":false}', '{"scope":"other"}']) {
      expect((await tokens.POST(req('POST', '', '', body))).status).toBeGreaterThanOrEqual(400);
    }
    expect(mocks.query).not.toHaveBeenCalled();
    const { token, scope } = await (await tokens.POST(req('POST', '', '', '{"name":"Existing client"}'))).json();
    expect(scope).toBe('full');
    expect(mocks.query.mock.calls[0]![1][3]).toBe(createHash('sha256').update(token).digest('hex'));
    mocks.session.mockResolvedValue(null);
    expect((await tokens.POST(req('POST'))).status).toBe(401);
    expect((await tokens.DELETE(req('DELETE', '?id=one'))).status).toBe(401);
  });

  it('rejects every write before replay, parsing, activity updates or entity access', async () => {
    expect((await create(req('POST'))).status).toBe(403);
    expect((await edit(req('PATCH'), context('a'))).status).toBe(403);
    expect((await project(req('POST'))).status).toBe(403);
    for (const method of ['HEAD', 'DELETE', 'PUT', 'OPTIONS', 'PATCH', 'POST']) {
      expect(await tokenSession(req(method), 'tasks:read')).toMatchObject({ status: 403 });
    }
    expect(mocks.query.mock.calls.every(([sql]) => sql.includes('join accounts'))).toBe(true);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it('permits legacy writes and preserves the unfiltered response', async () => {
    const body = '{"title":"Example"}';
    expect((await create(req('POST', '', legacy, body))).status).toBe(201);
    expect((await project(req('POST', '', legacy, body))).status).toBe(201);
    expect((await edit(req('PATCH', '', legacy, body), context('a'))).status).toBe(200);
    expect(mocks.transaction).toHaveBeenCalledTimes(3);
    const result = await (await list(req('GET', '', legacy))).json();
    expect(Object.keys(result)).toEqual(['data', 'pagination']);
    expect(result.pagination.total).toBe(7);
  });

  it('requires an active owner token and serves only live task detail without cookies', async () => {
    expect((await list(new Request('https://example.test/'))).status).toBe(401);
    expect((await list(req('GET', '', 'unknown'.repeat(5)))).status).toBe(401);
    mocks.query.mockResolvedValueOnce([]);
    expect((await list(req())).status).toBe(401);
    expect((await detail(req(), context('other-owner'))).status).toBe(404);
    expect((await detail(req(), context('g'))).status).toBe(404);
    const response = await detail(req(), context('a'));
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect((await response.json()).data.id).toBe('a');
    expect(mocks.session).not.toHaveBeenCalled();
  });
});

describe('daily reads', () => {
  it.each([
    ['due=today', 'ah'], ['due=overdue', 'b'], ['due=upcoming', 'c'],
    ['view=today', 'adh'], ['view=overdue', 'b'], ['view=upcoming', 'ace'],
    ['due=today&status=all', 'afh'], ['due=today&timeZone=UTC', 'c'],
    ['due=today&asOf=2026-10-21', 'b'], ['due=today&query=private&limit=1&cursor=a', 'h'],
  ])('filters before pagination at local midnight for %s', async (search, ids) => {
    const response = await list(req('GET', '?' + search));
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect((await response.json()).data.map((row: { id: string }) => row.id).join('')).toBe(ids);
  });

  it('rejects invalid date filters', async () => {
    for (const search of ['due=invalid', 'due=today&view=today', 'due=today&asOf=2026-02-31', 'due=today&timeZone=bad']) {
      expect((await list(req('GET', '?' + search))).status).toBe(400);
    }
  });

  it('runs the unattended client against paginated handlers without secrets or notes in output', async () => {
    const send = vi.fn(async (href: string, options: RequestInit) => {
      const url = new URL(href);
      expect(url.origin).toBe('https://cc-things.vercel.app');
      expect(options.redirect).toBe('error');
      url.searchParams.set('limit', '1');
      return list(new Request(url, options));
    });
    const result = await dailyTasks(read, 'America/Indianapolis', send);
    expect(send).toHaveBeenCalledTimes(7);
    const myDayPages = send.mock.calls.map(([href]) => new URL(href).searchParams)
      .filter((params) => params.get('view') === 'today');
    expect(myDayPages).toHaveLength(3);
    expect(myDayPages.every((params) => params.get('asOf') === '2026-10-22' && !params.has('due'))).toBe(true);
    expect(result.asOf).toBe('2026-10-22');
    expect(result.today.map(({ id }) => id)).toEqual(['a', 'h']);
    expect(result.myDay.map(({ id }) => id)).toEqual(['a', 'h', 'd']);
    expect(result.myDay.at(-1)).toEqual({ id: 'd', title: 'Task d', deadline: null });
    expect(result.overdue).toHaveLength(1);
    expect(result.upcoming).toHaveLength(1);
    expect(JSON.stringify(result)).not.toContain('private');
    expect(JSON.stringify(result)).not.toContain(read);
    expect(mocks.session).not.toHaveBeenCalled();
    await expect(dailyTasks(legacy, '', send)).rejects.toThrow('TODONE_READ_TOKEN');
    await expect(dailyTasks(read, '', async () => new Response(null, { status: 401 }))).rejects.toThrow('401');
  });
});
