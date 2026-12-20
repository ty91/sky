import path from 'node:path';
import { dateKeyKst } from '../dream/date.js';

const MS_PER_DAY = 24 * 60 * 60 * 1_000;

function utcDateFromDateKey(dateKey: string): Date {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey);
  if (!match) {
    throw new Error(`Invalid dateKey (expected YYYY-MM-DD): ${dateKey}`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  return new Date(Date.UTC(year, month - 1, day));
}

function formatUtcDateKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function isoWeekKeyFromUtcDate(utcDate: Date): string {
  const isoDay = utcDate.getUTCDay() || 7;
  const thursday = new Date(utcDate.getTime() + (4 - isoDay) * MS_PER_DAY);
  const isoYear = thursday.getUTCFullYear();
  const jan1Ms = Date.UTC(isoYear, 0, 1);
  const dayOfYear = Math.floor((thursday.getTime() - jan1Ms) / MS_PER_DAY) + 1;
  const isoWeek = Math.ceil(dayOfYear / 7);
  return `${String(isoYear).padStart(4, '0')}-W${String(isoWeek).padStart(2, '0')}`;
}

export function weekKeyKst(date: Date): string {
  return isoWeekKeyFromUtcDate(utcDateFromDateKey(dateKeyKst(date)));
}

export function previousCompletedWeekKeyKst(now: Date = new Date()): string {
  const todayUtc = utcDateFromDateKey(dateKeyKst(now));
  const sevenDaysAgo = new Date(todayUtc.getTime() - 7 * MS_PER_DAY);
  return isoWeekKeyFromUtcDate(sevenDaysAgo);
}

export function weekDateKeys(weekKey: string): string[] {
  const match = /^(\d{4})-W(\d{2})$/.exec(weekKey);
  if (!match) {
    throw new Error(`Invalid weekKey (expected YYYY-Www): ${weekKey}`);
  }
  const year = Number(match[1]);
  const week = Number(match[2]);
  if (week < 1 || week > 53) {
    throw new Error(`Invalid ISO week number in weekKey: ${weekKey}`);
  }
  const jan4 = new Date(Date.UTC(year, 0, 4));
  const jan4IsoDay = jan4.getUTCDay() || 7;
  const week1MondayMs = jan4.getTime() - (jan4IsoDay - 1) * MS_PER_DAY;
  const mondayMs = week1MondayMs + (week - 1) * 7 * MS_PER_DAY;
  const monday = new Date(mondayMs);
  if (isoWeekKeyFromUtcDate(monday) !== weekKey) {
    throw new Error(`Invalid ISO weekKey for year ${year}: ${weekKey}`);
  }
  const dates: string[] = [];
  for (let offset = 0; offset < 7; offset += 1) {
    dates.push(formatUtcDateKey(new Date(mondayMs + offset * MS_PER_DAY)));
  }
  return dates;
}

export function isWeekKey(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-W\d{2}$/.test(value)) return false;
  try {
    weekDateKeys(value);
    return true;
  } catch {
    return false;
  }
}

export function nextWeekKey(weekKey: string): string {
  const dates = weekDateKeys(weekKey);
  const monday = utcDateFromDateKey(dates[0]!);
  return isoWeekKeyFromUtcDate(new Date(monday.getTime() + 7 * MS_PER_DAY));
}

export function monthKeyKst(date: Date): string {
  return dateKeyKst(date).slice(0, 7);
}

export function isMonthKey(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const match = /^(\d{4})-(\d{2})$/.exec(value);
  if (!match) return false;
  const month = Number(match[2]);
  return month >= 1 && month <= 12;
}

export function previousCompletedMonthKeyKst(now: Date = new Date()): string {
  const current = monthKeyKst(now);
  const year = Number(current.slice(0, 4));
  const month = Number(current.slice(5, 7));
  if (month === 1) {
    return `${String(year - 1).padStart(4, '0')}-12`;
  }
  return `${String(year).padStart(4, '0')}-${String(month - 1).padStart(2, '0')}`;
}

export function nextMonthKey(monthKey: string): string {
  if (!isMonthKey(monthKey)) {
    throw new Error(`Invalid monthKey (expected YYYY-MM): ${monthKey}`);
  }
  const year = Number(monthKey.slice(0, 4));
  const month = Number(monthKey.slice(5, 7));
  if (month === 12) {
    return `${String(year + 1).padStart(4, '0')}-01`;
  }
  return `${String(year).padStart(4, '0')}-${String(month + 1).padStart(2, '0')}`;
}

export function monthWeekKeys(monthKey: string): string[] {
  if (!isMonthKey(monthKey)) {
    throw new Error(`Invalid monthKey (expected YYYY-MM): ${monthKey}`);
  }
  const year = Number(monthKey.slice(0, 4));
  const month = Number(monthKey.slice(5, 7));
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const seen = new Set<string>();
  const weeks: string[] = [];
  for (let day = 1; day <= daysInMonth; day += 1) {
    const key = isoWeekKeyFromUtcDate(new Date(Date.UTC(year, month - 1, day)));
    if (!seen.has(key)) {
      seen.add(key);
      weeks.push(key);
    }
  }
  return weeks;
}

export function reflectionWeeklyFilePath(workspace: string, weekKey: string): string {
  return path.join(workspace, 'memory', 'episodes', 'weekly', `${weekKey}.md`);
}

export function reflectionMonthlyFilePath(workspace: string, monthKey: string): string {
  return path.join(workspace, 'memory', 'episodes', 'monthly', `${monthKey}.md`);
}
