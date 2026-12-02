import { notify, type Ctx } from './env';
import {
  dateLabel,
  dayText,
  fetchPlan,
  groupLabel,
  isEmergency,
  mergeOff,
  spansText,
  todayDate,
  tomorrowDate,
  type GroupInfo,
  type Span,
} from './schedule';
import { getState, updateState, type State } from './state';

/** Що бот востаннє написав у канал про графік: дата (YYYY-MM-DD) → інтервали без світла */
type SentSchedules = Record<string, Span[]>;

const parseSent = (raw: string | null): SentSchedules => (raw ? (JSON.parse(raw) as SentSchedules) : {});

/** Запам'ятати графік, який щойно пішов у канал, — з ним порівнюватимемо наступні версії */
export async function rememberSentSchedule(ctx: Ctx, date: string, off: Span[]): Promise<void> {
  const s = await getState(ctx.db);
  const today = todayDate(ctx.now(), ctx.env.TIMEZONE);
  const sent = parseSent(s.sched_sent);
  sent[date] = off.map(({ start, end }) => ({ start, end }));
  // Минулі дати вже не перевіряємо
  for (const d of Object.keys(sent)) if (d < today) delete sent[d];
  await updateState(ctx.db, { sched_sent: JSON.stringify(sent) });
}

/** Решта доби: що вже минуло, не порівнюємо (зміни заднім числом підписникам нічого не дають) */
const ahead = (off: Span[], now: number) =>
  off.filter((i) => i.end > now).map((i) => ({ start: Math.max(i.start, now), end: i.end }));
const same = (a: Span[], b: Span[]) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Раз на 5 хв (cron): повідомляє канал, коли
 * - почались або скінчились аварійні відключення (графік перестав / знову почав діяти);
 * - графік, який бот уже надсилав (на завтра — о 22:00, на сьогодні — після аварійних), змінився.
 * Графіки, яких бот не надсилав, не порівнюємо: «змінилось» має сенс лише відносно того, що бачили підписники.
 */
export async function watchSchedule(ctx: Ctx, s: State, g: GroupInfo | null): Promise<void> {
  if (!s.schedule_group || !g) return; // SvitloPulse не відповів — нічого не стверджуємо
  const key = s.schedule_group;
  const now = ctx.now();
  const tz = ctx.env.TIMEZONE;
  const today = todayDate(now, tz);
  const queue = `черга ${groupLabel(key)}`;

  const emergency = isEmergency(g) ? 1 : 0;
  if (s.sched_emergency === null) {
    // Перша перевірка (або нова черга) — лише запам'ятовуємо, без повідомлення
    await updateState(ctx.db, { sched_emergency: emergency });
  } else if (emergency !== s.sched_emergency) {
    await updateState(ctx.db, { sched_emergency: emergency });
    if (emergency) {
      await notify(ctx, `⚠️ Аварійні відключення (${queue}): графік не діє, час відновлення невідомий`);
    } else {
      const off = mergeOff(g.today ?? []);
      const rest = off.filter((i) => i.end > now);
      await notify(
        ctx,
        `✅ Аварійні відключення скасовано, знову діє графік (${queue})\n` +
          (rest.length ? `📅 Сьогодні за графіком: ${spansText(rest, tz)}` : '📅 Сьогодні відключень за графіком більше немає'),
      );
      await rememberSentSchedule(ctx, today, off);
    }
    return; // щойно написали про графік — зміни перевіримо наступного разу
  }

  const sent = parseSent(s.sched_sent);
  for (const date of [today, tomorrowDate(now, tz)]) {
    const old = sent[date];
    if (!old) continue;
    const plan = await fetchPlan(ctx, key, date);
    if (plan.status !== 'published') continue; // аварійні, ще/вже не опубліковано або API впав
    const off = mergeOff(plan.slots);
    if (same(old, off)) continue;
    if (!same(ahead(old, now), ahead(off, now))) {
      const title =
        date === today ? `📅 Графік на сьогодні змінився (${queue})` : `📅 Графік на завтра, ${dateLabel(date)}, змінився (${queue})`;
      await notify(ctx, `${dayText(title, off, tz)}\nБуло: ${spansText(old, tz)}`);
    }
    await rememberSentSchedule(ctx, date, off);
  }
}
