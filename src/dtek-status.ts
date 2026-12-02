import type { Ctx } from './env';
import { formatDuration, formatTime } from './format';
import { analyzeAddress, fetchStreet, lineOf, rememberLines, storedLines, type DtekOutage } from './dtek';
import {
  dateLabel,
  fetchGroup,
  fetchPlan,
  groupLabel,
  isEmergency,
  mergeOff,
  spansText,
  todayDate,
  tomorrowDate,
  type PlanResult,
  type Span,
} from './schedule';
import { getState } from './state';

/**
 * /dtek — усе, що бот зараз знає від ДТЕК: відключення за адресою (сайт ДТЕК), аварійні чи графік,
 * графіки на сьогодні й завтра (SvitloPulse) і що з них уже бачили підписники каналу. Лише відповідь власнику.
 */
export async function dtekStatusText(ctx: Ctx): Promise<string> {
  const s = await getState(ctx.db);
  const now = ctx.now();
  const tz = ctx.env.TIMEZONE;
  const line = lineOf(s.schedule_group);
  const today = todayDate(now, tz);
  const tomorrow = tomorrowDate(now, tz);
  const key = s.schedule_group;

  // Усе незалежне — паралельно: у кожного джерела таймаут 4 с
  const [street, group, planToday, planTomorrow] = await Promise.all([
    s.dtek_street && s.dtek_house ? fetchStreet(ctx, s.dtek_street) : null,
    key ? fetchGroup(ctx, key) : null,
    key ? fetchPlan(ctx, key, today) : null,
    key ? fetchPlan(ctx, key, tomorrow) : null,
  ]);

  const lines: string[] = [];

  // Сайт ДТЕК: дані по адресі
  if (!s.dtek_street || !s.dtek_house) {
    lines.push('⚡️ Адреса для даних ДТЕК не задана: /address <вулиця>, <будинок>');
  } else {
    const a = street?.ok ? analyzeAddress(street.houses, s.dtek_house, line, tz) : null;
    if (a) await rememberLines(ctx, a.ownLines);
    const known = storedLines((await getState(ctx.db)).house_lines);
    const lineInfo = known.length ? ` · лінії ${known.join(', ')}${line ? ` · твоя ${line}` : ''}` : '';
    lines.push(`🏠 ${s.dtek_street}, ${s.dtek_house}${lineInfo}`);
    if (!street?.ok) {
      lines.push(street && street.notFound ? '⛔ ДТЕК не знає цю вулицю — перевір /address' : '⛔ Сайт ДТЕК зараз не відповідає');
    } else if (!a!.found) {
      lines.push('⛔ Будинку немає серед адрес ДТЕК на цій вулиці — перевір /address');
    } else {
      const { outage, own, ownLines } = a!;
      if (outage) {
        lines.push(`🔴 ДТЕК бачить відключення${outage.line ? ` на лінії ${outage.line}` : ''}: ${outage.reason}`);
        lines.push(`🕦 ${outageSpan(outage, now, tz)}`);
        if (outage.line && !own) lines.push(`ℹ️ За будинками вулиці на лінії ${outage.line}: запис твого будинку порожній`);
      } else {
        lines.push('🟢 ДТЕК не бачить відключення за адресою');
      }
      // Запис будинку про іншу лінію — показуємо, але нас він не стосується
      if (own && own !== outage) {
        lines.push(`ℹ️ Запис будинку — про іншу лінію (${ownLines.join(', ')}): ${own.reason}, ${outageSpan(own, now, tz)}`);
      }
    }
  }

  // SvitloPulse: графік черги й ознака аварійних
  lines.push('');
  if (!key) {
    lines.push('📅 Черга не задана: /queue 20.1');
  } else {
    lines.push(`📅 Черга ${groupLabel(key)}`);
    if (!group?.ok) {
      lines.push(group?.notFound ? '⛔ SvitloPulse не знає цю чергу' : '⛔ SvitloPulse зараз не відповідає');
    } else {
      const g = group.group;
      lines.push(isEmergency(g) ? '⚠️ Аварійні відключення: графік не діє' : '✅ Аварійних немає, діє графік');
      const restore = g.restore_at ? Date.parse(g.restore_at) : NaN;
      if (g.state === 'off' && Number.isFinite(restore) && restore > now) {
        lines.push(`🕦 За графіком світла немає до ${formatTime(restore, tz, now)}`);
      }
    }
    lines.push(planLine(`Сьогодні, ${dateLabel(today)}`, planToday!, tz));
    lines.push(planLine(`Завтра, ${dateLabel(tomorrow)}`, planTomorrow!, tz));

    // Що з цього вже бачили підписники — з цим порівнюємо, щоб написати «графік змінився»
    const sent = s.sched_sent ? (JSON.parse(s.sched_sent) as Record<string, Span[]>) : {};
    const shown = [today, tomorrow].filter((d) => sent[d]);
    lines.push(
      shown.length
        ? `📢 У каналі: ${shown.map((d) => `${dateLabel(d)} — ${spansText(sent[d]!, tz)}`).join('; ')}`
        : '📢 Графік на ці дні в канал не надсилався',
    );
  }
  return lines.join('\n');
}

function outageSpan(o: DtekOutage, now: number, tz: string): string {
  const from = o.start !== null ? `з ${formatTime(o.start, tz, now)}` : 'початок не вказано';
  const to = o.end !== null ? `відновлення до ${formatTime(o.end, tz, now)}` : 'час відновлення не вказано';
  return `${from}, ${to}`;
}

function planLine(label: string, plan: PlanResult, tz: string): string {
  switch (plan.status) {
    case 'published': {
      const off = mergeOff(plan.slots);
      if (!off.length) return `${label}: відключень за графіком немає`;
      const total = off.reduce((sum, i) => sum + (i.end - i.start), 0);
      return `${label}: ${spansText(off, tz)} (без світла ${formatDuration(total)})`;
    }
    case 'emergency':
      return `${label}: аварійні, графіка немає`;
    case 'not_published':
      return `${label}: графік ще не опублікований`;
    default:
      return `${label}: SvitloPulse не відповів`;
  }
}
