// Run once per schedule. Inject the credential through the runner's secret store.
import { pathToFileURL } from 'node:url';

export async function dailyTasks(token, timeZone, send = fetch) {
  if (!/^td_read_[A-Za-z0-9_-]{43}$/.test(token ?? '')) {
    throw new Error('Set TODONE_READ_TOKEN to a ToDone read-only token.');
  }
  const result = { asOf: null, today: [], overdue: [], upcoming: [], myDay: [] };
  for (const bucket of ['today', 'overdue', 'upcoming', 'myDay']) {
    const url = new URL('https://cc-things.vercel.app/api/v1/tasks');
    if (bucket === 'myDay') url.searchParams.set('view', 'today');
    else url.searchParams.set('due', bucket);
    url.searchParams.set('limit', '200');
    const seen = new Set();
    while (true) {
      if (result.asOf) url.searchParams.set('asOf', result.asOf);
      else if (timeZone) url.searchParams.set('timeZone', timeZone);
      const response = await send(url.href, {
        method: 'GET', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(30000),
        headers: { Authorization: 'Bearer ' + token },
      });
      if (!response.ok) throw new Error('ToDone returned HTTP ' + response.status);
      const page = await response.json();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(page.asOf) || (result.asOf && result.asOf !== page.asOf)
          || !Array.isArray(page.data) || !page.pagination) throw new Error('Unexpected ToDone response.');
      result.asOf = page.asOf;
      url.searchParams.delete('timeZone');
      for (const { id, title, deadline } of page.data) {
        const undated = bucket === 'myDay' && deadline === null;
        if (typeof id !== 'string' || typeof title !== 'string' || (!undated && typeof deadline !== 'string')) {
          throw new Error('Unexpected task format.');
        }
        result[bucket].push({ id, title, deadline });
      }
      const cursor = page.pagination.nextCursor;
      if (cursor === null) break;
      if (!cursor || typeof cursor !== 'string' || seen.has(cursor)) throw new Error('Invalid pagination cursor.');
      seen.add(cursor);
      url.searchParams.set('cursor', cursor);
    }
    result[bucket].sort((a, b) => {
      if (a.deadline === null) return b.deadline === null ? 0 : 1;
      return b.deadline === null ? -1 : a.deadline.localeCompare(b.deadline);
    });
  }
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = await dailyTasks(process.env.TODONE_READ_TOKEN, process.env.TODONE_TIME_ZONE);
    process.stdout.write(JSON.stringify(result) + '\n');
  } catch (error) {
    // Do not echo response bodies, task text or headers into scheduler logs.
    const message = error instanceof Error ? error.message : '';
    console.error(/^(Set TODONE_READ_TOKEN to a ToDone read-only token\.|ToDone returned HTTP \d{3})$/.test(message)
      ? message : 'Daily retrieval failed. Check connectivity and the ToDone response.');
    process.exitCode = 1;
  }
}
