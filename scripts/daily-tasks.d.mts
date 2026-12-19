interface DailyTask {
  id: string;
  title: string;
  deadline: string;
}

export function dailyTasks(
  token: string | undefined,
  timeZone?: string,
  send?: (url: string, options: RequestInit) => Promise<Response>,
): Promise<{
  asOf: string;
  today: DailyTask[];
  overdue: DailyTask[];
  upcoming: DailyTask[];
  myDay: Array<Omit<DailyTask, 'deadline'> & { deadline: string | null }>;
}>;
