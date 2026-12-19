import {
  apiError, buildTask, readEntities, rememberIdempotent, replayIdempotent,
  tokenSession, validateTaskInput, writeEntities,
} from '@/server/automation';
import { syncConfigured } from '@/server/env';
import { isDateOnly, todayIn } from '@/core/dates';
import { inToday, isOverdue } from '@/core/membership';
import type { Task } from '@/core/types';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Automation API (R30). Stable ids, structured validation errors, pagination for
 * searches, and an idempotency key that returns the original id on a repeat.
 */

async function planningDay(ownerId: string, params: URLSearchParams) {
  const asOf = params.get('asOf');
  if (asOf !== null) return !params.has('timeZone') && isDateOnly(asOf) ? asOf : null;
  const override = params.get('timeZone');
  const zone = override ?? (await readEntities<{ id: string; planningTimeZone?: string }>(ownerId, 'settings'))
    .find((row) => row.id === 'settings')?.planningTimeZone ?? 'UTC';
  try {
    // Canonicalize before using the shared formatter cache.
    return todayIn(new Intl.DateTimeFormat('en', { timeZone: zone }).resolvedOptions().timeZone, Date.now());
  } catch {
    return override === null ? todayIn('UTC', Date.now()) : null;
  }
}

export async function GET(request: Request) {
  if (!syncConfigured()) return apiError('This deployment has no account backend.', 501);
  const session = await tokenSession(request, 'tasks:read');
  if (session instanceof Response) return session;

  const url = new URL(request.url);
  const search = (url.searchParams.get('query') ?? '').trim().toLowerCase();
  const status = url.searchParams.get('status') ?? 'open';
  const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit') ?? 50) || 50));
  const cursor = url.searchParams.get('cursor');

  const due = url.searchParams.get('due');
  const view = url.searchParams.get('view');
  if (due !== null && view !== null) return apiError('Choose either due or view.', 400);
  const filter = due ?? view;
  if (filter !== null && !['today', 'overdue', 'upcoming'].includes(filter)) {
    return apiError('Choose today, overdue or upcoming.', 400);
  }
  const day = filter === null ? null : await planningDay(session.ownerId, url.searchParams);
  if (filter !== null && !day) return apiError('Provide a valid timeZone or YYYY-MM-DD asOf date.', 400);

  // Upcoming omits linked repeats just like the app. Deadline searches still
  // include every stored occurrence, including those due today.
  const repeating = new Set<string>();
  if (view === 'upcoming') {
    const templates = await readEntities<{ id: string; deletedAt: string | null }>(session.ownerId, 'repeatTemplates');
    const active = new Set(templates.filter((row) => row.deletedAt === null).map((row) => row.id));
    if (active.size) {
      const links = await readEntities<{ materializedId: string; templateId: string; deletedAt: string | null }>(
        session.ownerId, 'occurrenceLinks');
      for (const link of links) {
        if (link.deletedAt === null && active.has(link.templateId)) repeating.add(link.materializedId);
      }
    }
  }
  const tasks = (await readEntities<Task>(session.ownerId, 'tasks'))
    .filter((task) => task.deletedAt === null)
    .filter((task) => (status === 'all' ? true : task.status === status))
    .filter((task) => {
      if (!day) return true;
      if (view !== null && task.status !== 'open') return false;
      if (view === 'today') return inToday(task, null, day);
      if (view === 'upcoming') return !repeating.has(task.id) &&
        ((isDateOnly(task.startDate) && task.startDate > day) || (isDateOnly(task.deadline) && task.deadline >= day));
      if (!isDateOnly(task.deadline)) return false;
      if (filter === 'overdue') return isOverdue(task, day);
      return filter === 'today' ? task.deadline === day : task.deadline > day;
    })
    .filter((task) => (search ? `${task.title} ${task.notes}`.toLowerCase().includes(search) : true))
    .sort((a, b) => a.id.localeCompare(b.id));

  const start = cursor ? tasks.findIndex((task) => task.id === cursor) + 1 : 0;
  const page = tasks.slice(start, start + limit);
  const next = start + limit < tasks.length ? page[page.length - 1]?.id ?? null : null;

  return Response.json({
    data: page.map(shape),
    pagination: { limit, nextCursor: next, total: tasks.length },
    ...(day ? { asOf: day } : {}),
  }, { headers: { 'Cache-Control': 'private, no-store' } });
}

export async function POST(request: Request) {
  if (!syncConfigured()) return apiError('This deployment has no account backend.', 501);
  const session = await tokenSession(request, 'full');
  if (session instanceof Response) return session;

  const idempotencyKey = request.headers.get('idempotency-key');
  const replay = await replayIdempotent(session.ownerId, idempotencyKey);
  // A repeated request with the same key returns the original id (R30).
  if (replay) return Response.json(replay);

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return apiError('Expected a JSON body.', 400);
  }

  const validated = validateTaskInput(body);
  if ('error' in validated) return apiError(validated.error, 422);

  const { input } = validated;
  if (input.projectId) {
    const projects = await readEntities<{ id: string; deletedAt: string | null }>(session.ownerId, 'projects');
    // An invalid parent is an actionable error, and nothing partial is written.
    if (!projects.some((p) => p.id === input.projectId && p.deletedAt === null)) {
      return apiError('The project id does not exist in this account.', 422, { field: 'projectId' });
    }
  }

  const now = new Date().toISOString();
  const { writes, id } = buildTask(session.ownerId, input, now);
  await writeEntities(session.ownerId, writes);

  const response = { data: { id, title: input.title, createdAt: now } };
  await rememberIdempotent(session.ownerId, idempotencyKey, response);
  return Response.json(response, { status: 201 });
}

function shape(task: Task) {
  return {
    id: task.id,
    title: task.title,
    notes: task.notes,
    status: task.status,
    projectId: task.parentType === 'project' ? task.parentId : null,
    areaId: task.parentType === 'area' ? task.parentId : null,
    headingId: task.headingId,
    startDate: task.startDate,
    deadline: task.deadline,
    someday: task.planning === 'someday',
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
  };
}
