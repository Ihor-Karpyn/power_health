import { notify, notifyOwner, type Ctx } from './env';
import { formatDuration, formatTime, localClock } from './format';
import type { TrackedDtek } from './dtek';
import { dtekForOutage, renderOff, type OffParts } from './outage-message';
import { nextOutageLine, outageScheduleLine, WARN_BEFORE } from './schedule';
import { inBackground, updatePinnedStatus } from './status-message';
import { getState, switchMode, updateState, type State } from './state';

/**
 * Ping від плати ESP32 (`POST /device/ping`, див. firmware/power-detector). Плата живиться від розетки:
 * є світло — вона шле ping кожні ~10 с, світла немає — вона вимкнена, і сервер бачить тишу.
 */
export interface Ping {
  /** Випадковий id завантаження: новий після кожного ввімкнення плати */
  bootId: string;
  /** Скільки плата працює з увімкнення (ms) */
  uptimeMs: number;
  /** Причина останнього перезапуску: poweron, brownout, software (напр. після OTA), watchdog, panic… */
  reset: string | null;
  /** Сила сигналу Wi-Fi, dBm */
  rssi: number | null;
  /** Версія прошивки */
  fw: string | null;
}

export function parsePing(body: unknown): Ping | { error: string } {
  if (typeof body !== 'object' || body === null) return { error: 'body must be a JSON object' };
  const b = body as Record<string, unknown>;
  const bootId = typeof b.boot_id === 'string' ? b.boot_id.trim() : '';
  if (!bootId || bootId.length > 64) return { error: '"boot_id" must be a non-empty string' };
  const uptimeMs = typeof b.uptime_ms === 'number' || typeof b.uptime_ms === 'string' ? Number(b.uptime_ms) : NaN;
  if (b.uptime_ms === '' || !Number.isFinite(uptimeMs) || uptimeMs < 0) {
    return { error: '"uptime_ms" must be a non-negative number' };
  }
  const rssi = typeof b.rssi === 'number' || typeof b.rssi === 'string' ? Number(b.rssi) : NaN;
  const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 32) : null);
  return {
    bootId,
    uptimeMs: Math.round(uptimeMs),
    reset: text(b.reset),
    rssi: b.rssi !== '' && Number.isFinite(rssi) ? Math.round(rssi) : null,
    fw: text(b.fw),
  };
}

/**
 * Перезапуски, після яких плата могла бути без живлення. Решта (software — напр. після OTA, watchdog, panic) —
 * плата перезапустилась сама, живлення не зникало. Кнопка RST на C3 теж дає poweron — відрізнити не можемо.
 */
const POWER_LOSS_RESETS = new Set(['poweron', 'brownout', 'unknown']);
const lostPower = (reset: string | null) => reset === null || POWER_LOSS_RESETS.has(reset);

/** Тиша, після якої вважаємо, що світло зникло (ping кожні ~10 с) */
export const silenceMs = (ctx: Ctx) => Number(ctx.env.SILENCE_OFF_SEC || 40) * 1000;
const blipMs = (ctx: Ctx) => Number(ctx.env.BLIP_MAX_MIN || 5) * 60_000;

export type PingResult = 'initialized' | 'changed' | 'blip' | 'restored' | 'unchanged' | 'paused' | 'test';

export async function handlePing(ctx: Ctx, p: Ping): Promise<PingResult> {
  const now = ctx.now();
  const s = await getState(ctx.db);
  const newBoot = s.device_boot_id !== p.bootId;
  // Момент увімкнення плати = момент, коли з'явилось живлення (Wi-Fi міг піднятися пізніше). Рахуємо один раз
  // на завантаження, щоб не «гуляв» від затримок мережі. Нове завантаження не може бути раніше за останній
  // ping попереднього.
  let bootTs = s.device_boot_ts ?? now - p.uptimeMs;
  if (newBoot) {
    bootTs = Math.min(now, now - p.uptimeMs);
    if (s.device_boot_id !== null && s.last_seen !== null) bootTs = Math.max(bootTs, s.last_seen);
  }
  // Дані плати — телеметрія, а не стан світла: пишемо й у тестовому режимі (щоб після /testStop
  // порівнювати з актуальним завантаженням)
  await updateState(ctx.db, {
    last_seen: now,
    detector_offline: 0,
    device_boot_id: p.bootId,
    device_boot_ts: bootTs,
    device_reset: p.reset,
    device_rssi: p.rssi,
    device_fw: p.fw,
  });

  if (s.test_since !== null) {
    // Ping кожні 10 с — власнику пишемо лише про ввімкнення плати і повернення після тиші
    if (newBoot || s.detector_offline) await notifyOwner(ctx, describeTestPing(ctx, s, p, newBoot, bootTs));
    return 'test';
  }
  const result = await applyPing(ctx, s, p, newBoot, bootTs);
  if (result !== 'unchanged' && result !== 'paused') await inBackground(ctx, () => updatePinnedStatus(ctx));
  return result;
}

async function applyPing(ctx: Ctx, s: State, p: Ping, newBoot: boolean, bootTs: number): Promise<PingResult> {
  if (s.mode === 'paused') return 'paused';
  if (s.mode === null || s.mode_since === null) {
    // Коли саме з'явилось світло до першого ввімкнення плати — невідомо, тож «≈»
    await switchMode(ctx.db, 'on', bootTs, { approx: true });
    return 'initialized';
  }

  if (s.mode === 'on') {
    // Плата перезавантажилась через відключення, а cron тишу не помітив (не спрацював) — записуємо обидві зміни.
    // Лише якщо попередній ping був від плати: last_seen від телефона (до переходу на ESP32) нічого не каже.
    const lastPing = s.last_seen;
    if (newBoot && s.device_boot_id !== null && lostPower(p.reset) && lastPing !== null && bootTs - lastPing >= blipMs(ctx)) {
      await changeMode(ctx, s, 'off', lastPing);
      return changeMode(ctx, await getState(ctx.db), 'on', bootTs);
    }
    return 'unchanged';
  }

  // Світла немає (плата мовчала). Якщо вона ввімкнулась «з нуля» вже після початку відключення — світло справді
  // зникало й з'явилось у момент її ввімкнення. Те саме завантаження, що пінгувало в момент відключення,
  // увімкнулось не пізніше за нього — тому для нього строго «пізніше».
  if (lostPower(p.reset) && (newBoot || bootTs > s.mode_since)) return changeMode(ctx, s, 'on', bootTs);
  // Плата працювала весь час (той самий boot_id) або перезапускалась сама — пропадав інтернет, а не світло:
  // стираємо хибне «світло зникло», ніби його не було
  if (await erasePeriod(ctx, s)) return 'restored';
  return changeMode(ctx, s, 'on', ctx.now(), ['ℹ️ Схоже, пропадав інтернет, а не світло']);
}

/**
 * Cron: плата мовчить довше за SILENCE_OFF_SEC — світло зникло в момент останнього ping.
 * Прапорець detector_offline = «тишу вже помітили» (скидає наступний ping).
 */
export async function checkSilence(ctx: Ctx): Promise<'changed' | 'blip' | 'test' | null> {
  const now = ctx.now();
  const s = await getState(ctx.db);
  if (s.last_seen === null || s.detector_offline || now - s.last_seen <= silenceMs(ctx)) return null;
  await updateState(ctx.db, { detector_offline: 1 });

  if (s.test_since !== null) {
    const tz = ctx.env.TIMEZONE;
    const what = s.mode === 'on' ? `світло зникло б о ${hms(s.last_seen, tz)}` : 'без змін';
    await notifyOwner(ctx, `🧪 Плата мовчить з ${hms(s.last_seen, tz)}\n→ ${what}`);
    return 'test';
  }
  if (s.mode !== 'on' || s.mode_since === null) return null;
  const result = await changeMode(ctx, s, 'off', s.last_seen);
  await inBackground(ctx, () => updatePinnedStatus(ctx));
  return result;
}

/** Світло зникло / з'явилось о `at`: період в історії і повідомлення в канал (або стирання блимання) */
async function changeMode(
  ctx: Ctx,
  s: State,
  want: 'on' | 'off',
  at: number,
  notes: string[] = [],
): Promise<'changed' | 'blip'> {
  const { db, env } = ctx;
  const now = ctx.now();
  const tz = env.TIMEZONE;
  const since = s.mode_since ?? at;
  at = Math.max(at, since);
  if (at - since < blipMs(ctx) && (await erasePeriod(ctx, s))) return 'blip';
  await switchMode(db, want, at);

  // Завжди один момент, ніколи не інтервал «між … і …» (рішення користувача)
  const when = `о ${formatTime(at, tz, now)}`;
  const duration = `${s.mode_since_approx === 1 ? '≈ ' : ''}${formatDuration(at - since)}`;

  if (want === 'off') {
    // Графік і ДТЕК — паралельно, щоб не затримувати сповіщення
    const [schedule, dtek] = await Promise.all([outageScheduleLine(ctx, at), dtekForOutage(ctx, s, at)]);
    const parts: OffParts = { main: [`🔴 Світло зникло ${when}`, `Світло було: ${duration}`], schedule, notes };
    const sent = await notify(ctx, renderOff(parts, dtek, now, tz));
    await updateState(db, {
      off_message_chat_id: sent?.chat_id ?? null,
      off_message_id: sent?.message_id ?? null,
      on_message_chat_id: null,
      on_message_id: null,
      off_parts: JSON.stringify(parts),
      off_dtek: dtek ? JSON.stringify(dtek) : null,
    });
  } else {
    const lines = [`🟢 Світло з'явилось ${when}`, `Світла не було: ${duration}`];
    const next = await nextOutageLine(ctx, at);
    if (next) lines.push(next);
    const promised = s.off_dtek ? (JSON.parse(s.off_dtek) as TrackedDtek) : null;
    if (promised?.end) lines.push(`🕦 ДТЕК обіцяв до ${formatTime(promised.end, tz, now)}`);
    lines.push(...notes);
    const sent = await notify(ctx, lines.join('\n'));
    // off_* не чистимо: якщо світло знову зникне за кілька хвилин, відключення продовжиться з тим самим повідомленням
    await updateState(db, { on_message_chat_id: sent?.chat_id ?? null, on_message_id: sent?.message_id ?? null });
  }
  return 'changed';
}

/**
 * Стирає поточний період (s.mode), ніби його не було, — попередній продовжується:
 * - коротке «блимання» (< BLIP_MAX_MIN) в будь-який бік: видаляємо «🔴 Світло зникло» або «🟢 Світло з'явилось»;
 * - хибне «світло зникло», коли пропадав лише інтернет (плата не вимикалась).
 * Повертає false, якщо стерти не вдалось (немає попереднього періоду протилежного типу — напр. на старті, —
 * або не вдалося видалити повідомлення) — тоді обробляємо як звичайну зміну.
 */
async function erasePeriod(ctx: Ctx, s: State): Promise<boolean> {
  const { db } = ctx;
  if (s.mode !== 'on' && s.mode !== 'off') return false;
  const short = s.mode;
  const outer = short === 'off' ? 'on' : 'off';
  const prev = await db
    .prepare('SELECT id, start_ts, start_approx FROM periods WHERE kind = ? AND end_ts = ? ORDER BY id DESC LIMIT 1')
    .bind(outer, s.mode_since)
    .first<{ id: number; start_ts: number; start_approx: number }>();
  if (!prev) return false;

  const [chatId, messageId] =
    short === 'off' ? [s.off_message_chat_id, s.off_message_id] : [s.on_message_chat_id, s.on_message_id];
  if (chatId !== null && messageId !== null) {
    try {
      await ctx.tg.call('deleteMessage', { chat_id: chatId, message_id: messageId });
    } catch (err) {
      console.error('could not delete the message, keeping it as a normal change', err);
      return false;
    }
  }

  // Стерли відключення — його повідомлення більше немає; стерли коротке «світло є» — відключення
  // продовжується, тож off_* (повідомлення, дані ДТЕК) лишаються.
  const clear =
    short === 'off'
      ? 'off_message_chat_id = NULL, off_message_id = NULL, off_parts = NULL, off_dtek = NULL'
      : 'on_message_chat_id = NULL, on_message_id = NULL';
  await db.batch([
    db.prepare('DELETE FROM periods WHERE kind = ? AND end_ts IS NULL').bind(short),
    db.prepare('UPDATE periods SET end_ts = NULL, end_approx = 0 WHERE id = ?').bind(prev.id),
    db
      .prepare(`UPDATE state SET mode = ?, mode_since = ?, mode_since_approx = ?, ${clear} WHERE id = 1`)
      .bind(outer, prev.start_ts, prev.start_approx),
  ]);
  return true;
}

/**
 * Підказка платі для лампи: відключення за графіком почнеться за ≤ WARN_BEFORE — плата вмикає попередження.
 * `outage_at` (unix, с) — щоб плата попередила про кожне відключення один раз. Час — з кешу cron'а
 * (next_outage_start), без запитів до SvitloPulse на кожен ping.
 */
export async function upcomingOutage(ctx: Ctx): Promise<{ outage_at: number; outage_in_min: number } | null> {
  const start = (await getState(ctx.db)).next_outage_start;
  const left = start === null ? 0 : start - ctx.now();
  if (start === null || left <= 0 || left > WARN_BEFORE) return null;
  return { outage_at: Math.round(start / 1000), outage_in_min: Math.ceil(left / 60_000) };
}

/** «13:05:12» за місцевим часом */
function hms(ms: number, tz: string): string {
  const t = localClock(ms, tz);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(t.hour)}:${p(new Date(ms).getUTCMinutes())}:${p(new Date(ms).getUTCSeconds())}`;
}

/**
 * Тестовий режим: що прийшло від плати і що сервер зробив би (без жодних змін у стані світла).
 * Логіка повторює applyPing у спрощеному вигляді.
 */
function describeTestPing(ctx: Ctx, s: State, p: Ping, newBoot: boolean, bootTs: number): string {
  const tz = ctx.env.TIMEZONE;
  const info = [`reset: ${p.reset ?? '—'}`, p.rssi !== null ? `Wi-Fi ${p.rssi} dBm` : null, p.fw ? `прошивка ${p.fw}` : null]
    .filter(Boolean)
    .join(', ');
  const head = newBoot
    ? `🧪 Плата ввімкнулась о ${hms(bootTs, tz)} (${info})`
    : `🧪 Плата знову на зв'язку після тиші з ${hms(s.last_seen ?? bootTs, tz)} (${info})`;
  return `${head}\n${predictPing(ctx, s, p, newBoot, bootTs)}`;
}

function predictPing(ctx: Ctx, s: State, p: Ping, newBoot: boolean, bootTs: number): string {
  const tz = ctx.env.TIMEZONE;
  if (s.mode === null || s.mode_since === null) return `→ почав би трекінг: світло є з ${hms(bootTs, tz)}`;
  if (s.mode === 'paused') return '→ трекінг на паузі — без змін';
  const powerCut = lostPower(p.reset);
  // Відключення, яке сервер записав би: поточне «світла немає» або з моменту, коли плата замовкла
  const rebooted = newBoot && powerCut && s.device_boot_id !== null;
  const offSince = s.mode === 'off' ? s.mode_since : s.detector_offline || rebooted ? s.last_seen : null;
  if (offSince === null) {
    return newBoot && !powerCut ? '→ плата перезапустилась сама, світло не зникало — без змін' : '→ без змін (світло є)';
  }
  if (powerCut && (newBoot || bootTs > offSince)) {
    const gap = bootTs - offSince;
    return gap < blipMs(ctx)
      ? `→ світла не було лише ${formatDuration(gap)} — блимання (< 5 хв), не записав би`
      : `→ світло з'явилось о ${hms(bootTs, tz)}, світла не було ${formatDuration(gap)}`;
  }
  return "→ пропадав лише інтернет, світло було — «світло зникло» не записав би";
}
