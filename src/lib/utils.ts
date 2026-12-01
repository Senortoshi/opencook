import { type ClassValue, clsx } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

export function generateAnonName(): string {
  const chars = "0123456789abcdefghijklmnopqrstuvwxyz";
  let suffix = "";
  for (let i = 0; i < 4; i++) {
    suffix += chars[Math.floor(Math.random() * chars.length)];
  }
  return `anon_${suffix}`;
}

const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

/** DB timestamps are UTC without a zone marker ("YYYY-MM-DD HH:MM:SS"). */
function parseUtc(dateStr: string): Date {
  return new Date(dateStr.endsWith("Z") ? dateStr : `${dateStr}Z`);
}

interface DateParts {
  y: number;
  m: number;
  d: number;
  hh: number;
  mm: number;
}

/**
 * The parts of a timestamp in the viewer's zone (`local`) or in UTC. The feed
 * renders UTC on the server and on the first client render (so the two match),
 * then switches to local once mounted.
 */
function dateParts(date: Date, local: boolean): DateParts {
  return local
    ? {
        y: date.getFullYear(),
        m: date.getMonth(),
        d: date.getDate(),
        hh: date.getHours(),
        mm: date.getMinutes(),
      }
    : {
        y: date.getUTCFullYear(),
        m: date.getUTCMonth(),
        d: date.getUTCDate(),
        hh: date.getUTCHours(),
        mm: date.getUTCMinutes(),
      };
}

const two = (n: number) => String(n).padStart(2, "0");

/** "15:20" — the time of day a post was made. */
export function clockTime(dateStr: string, local: boolean): string {
  const p = dateParts(parseUtc(dateStr), local);
  return `${two(p.hh)}:${two(p.mm)}`;
}

/** Sortable day id ("2026-11-11"); two posts share a day when these match. */
export function dayKey(dateStr: string, local: boolean): string {
  const p = dateParts(parseUtc(dateStr), local);
  return `${p.y}-${two(p.m + 1)}-${two(p.d)}`;
}

/** "Today", "Yesterday", "November 11", or "November 11, 2025" for another year. */
export function dayLabel(dateStr: string, local: boolean, now: Date = new Date()): string {
  const p = dateParts(parseUtc(dateStr), local);
  const n = dateParts(now, local);
  const dayNumber = (x: DateParts) => Math.round(Date.UTC(x.y, x.m, x.d) / 86_400_000);
  const diff = dayNumber(n) - dayNumber(p);
  if (diff === 0) return "Today";
  if (diff === 1) return "Yesterday";
  return p.y === n.y ? `${MONTHS[p.m]} ${p.d}` : `${MONTHS[p.m]} ${p.d}, ${p.y}`;
}

export function timeAgo(dateStr: string): string {
  const now = Date.now();
  const then = new Date(dateStr.endsWith("Z") ? dateStr : `${dateStr}Z`).getTime();
  const seconds = Math.max(0, Math.floor((now - then) / 1000));
  if (seconds < 60) return "just now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  return `${days}d`;
}
