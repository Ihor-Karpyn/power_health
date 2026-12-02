import { beforeEach, describe, expect, it } from 'vitest';
import { handleUpdate, wifiQuality } from '../src/bot';
import { runCron } from '../src/cron';
import { checkSilence, handlePing, parsePing, upcomingOutage, type Ping } from '../src/device';
import { formatDuration, formatEndTime, startOfDay } from '../src/format';
import { route } from '../src/index';
import { getState } from '../src/state';
import {
  CHANNEL,
  channelPost,
  createCtx,
  HOUR,
  membership,
  MIN,
  OWNER,
  privateMessage,
  STRANGER,
  T0,
  type TestCtx,
} from './helpers';

let ctx: TestCtx;
beforeEach(() => {
  ctx = createCtx();
});

/** Власник додає бота в канал і пише там /activate */
async function activateChannel() {
  await handleUpdate(ctx, membership(CHANNEL, OWNER, 'administrator'));
  await handleUpdate(ctx, channelPost('/activate', OWNER));
  ctx.clear();
}

/**
 * Модель плати: вона живиться від розетки, тож є світло — вона ввімкнена (board), немає — вимкнена (null).
 * Ввімкнена плата шле ping; uptime рахується від моменту її ввімкнення.
 */
let board: { id: string; bootAt: number; reset: string } | null = null;
let boots = 0;
beforeEach(() => {
  board = null;
});

/** Ping від ввімкненої плати зараз */
const ping = (extra: Partial<Ping> = {}) =>
  handlePing(ctx, {
    bootId: board!.id,
    uptimeMs: ctx.now() - board!.bootAt,
    reset: board!.reset,
    rssi: -61,
    fw: '1.1.1',
    ...extra,
  });

/** Світло з'явилось зараз: плата ввімкнулась (bootAt = зараз) і шле перший ping через `pingAfter` */
async function lightOn(opts: { pingAfter?: number; reset?: string } = {}) {
  board = { id: `boot-${++boots}`, bootAt: ctx.now(), reset: opts.reset ?? 'poweron' };
  ctx.advance(opts.pingAfter ?? 0);
  return ping();
}

/**
 * Світло зникло зараз: останній ping — зараз, далі тиша, і cron її помічає. Щоб не зсувати годинник на
 * SILENCE_OFF_SEC (зсунулися б «ще ~N хв» у текстах), на мить ставимо від'ємний поріг: тиша «вже минула».
 */
async function lightOff() {
  if (board) await ping();
  board = null;
  const silence = ctx.env.SILENCE_OFF_SEC;
  ctx.env.SILENCE_OFF_SEC = '-1';
  try {
    return await checkSilence(ctx);
  } finally {
    ctx.env.SILENCE_OFF_SEC = silence;
  }
}

/** Cron зараз; ввімкнена плата щойно надіслала ping, як і в житті (кожні 10 с) */
async function cron() {
  if (board) await ping();
  await runCron(ctx);
}

/** Повідомлення від власника в особистий чат з ботом */
const command = (text: string, from = OWNER) => handleUpdate(ctx, privateMessage(from, text));

/** Запускає трекінг: світло є, лічильник з T0 */
async function startTracking() {
  await activateChannel();
  await lightOn();
  ctx.clear();
}

describe('formatting', () => {
  it('formats durations', () => {
    expect(formatDuration(30_000)).toBe('менше хвилини');
    expect(formatDuration(45 * MIN)).toBe('45 хв');
    expect(formatDuration(3 * HOUR + 12 * MIN)).toBe('3 год 12 хв');
    expect(formatDuration(26 * HOUR + 5 * MIN)).toBe('26 год 5 хв');
  });

  it('shows the end of the day as 24:00', () => {
    const now = T0; // 05.11 10:00
    const midnight = Date.UTC(2026, 10, 5, 22); // 06.11 00:00 за Києвом
    expect(formatEndTime(midnight, 'Europe/Kyiv', now)).toBe('24:00');
    expect(formatEndTime(midnight + 24 * HOUR, 'Europe/Kyiv', now)).toBe('06.11 24:00');
    expect(formatEndTime(midnight + 2 * HOUR, 'Europe/Kyiv', now)).toBe('06.11 02:00');
  });

  it('finds midnight in Kyiv, including across DST', () => {
    // 5 листопада: UTC+2 → північ = 22:00 UTC попереднього дня
    expect(new Date(startOfDay(T0, 'Europe/Kyiv')).toISOString()).toBe('2026-11-04T22:00:00.000Z');
    // 1 липня: UTC+3
    expect(new Date(startOfDay(Date.UTC(2026, 6, 1, 12), 'Europe/Kyiv')).toISOString()).toBe(
      '2026-06-30T21:00:00.000Z',
    );
  });
});

describe('parsePing', () => {
  it('reads the ESP32 ping, tolerating strings and missing extras', () => {
    expect(parsePing({ boot_id: '1a2b3c4d', uptime_ms: 12345, seq: 3, reset: 'poweron', rssi: -61, fw: '1.1.1' })).toEqual({
      bootId: '1a2b3c4d',
      uptimeMs: 12345,
      reset: 'poweron',
      rssi: -61,
      fw: '1.1.1',
    });
    expect(parsePing({ boot_id: 'x', uptime_ms: '500' })).toEqual({ bootId: 'x', uptimeMs: 500, reset: null, rssi: null, fw: null });
  });

  it('rejects a ping without boot_id or with a bad uptime', () => {
    expect(parsePing(null)).toHaveProperty('error');
    expect(parsePing({ uptime_ms: 1 })).toHaveProperty('error');
    expect(parsePing({ boot_id: 'x' })).toHaveProperty('error');
    expect(parsePing({ boot_id: 'x', uptime_ms: -1 })).toHaveProperty('error');
    expect(parsePing({ boot_id: 'x', uptime_ms: 'abc' })).toHaveProperty('error');
  });
});

describe('power events (ESP32: ping = light, silence = no light)', () => {
  it('starts tracking silently, from the board boot time, marked approximate', async () => {
    await activateChannel();
    expect(await lightOn({ pingAfter: 5000 })).toBe('initialized');
    expect(ctx.sent()).toEqual([]);
    expect(ctx.dm()).toEqual([]);
    expect(await getState(ctx.db)).toMatchObject({ mode: 'on', mode_since: T0, mode_since_approx: 1 });
  });

  it('reports the outage at the last ping and the return at the board boot time', async () => {
    await startTracking();
    ctx.advance(2 * HOUR);
    expect(await lightOff()).toBe('changed');
    expect(ctx.sent()).toEqual(['🔴 Світло зникло о 12:00\nСвітло було: ≈ 2 год']);

    ctx.clear();
    ctx.advance(3 * HOUR + 15 * MIN);
    // Wi-Fi піднявся лише за 2 хв, але плата ввімкнулась (і світло з'явилось) о 15:15
    expect(await lightOn({ pingAfter: 2 * MIN })).toBe('changed');
    expect(ctx.sent()).toEqual(["🟢 Світло з'явилось о 15:15\nСвітла не було: 3 год 15 хв"]);
    expect((await getState(ctx.db)).mode_since).toBe(T0 + 5 * HOUR + 15 * MIN);
  });

  it('waits SILENCE_OFF_SEC of silence before calling it an outage', async () => {
    await startTracking();
    ctx.advance(HOUR);
    await ping(); // 11:00:00 — останній ping
    board = null;
    ctx.advance(30_000);
    expect(await checkSilence(ctx)).toBeNull();
    ctx.advance(15_000);
    expect(await checkSilence(ctx)).toBe('changed');
    expect(ctx.sent()).toEqual(['🔴 Світло зникло о 11:00\nСвітло було: ≈ 1 год']);
    expect((await getState(ctx.db)).mode_since).toBe(T0 + HOUR);
    expect(await checkSilence(ctx)).toBeNull(); // тишу помічаємо один раз
  });

  it('cron notices the silence every minute, without the heavy jobs', async () => {
    await startTracking();
    board = null;
    ctx.advance(MIN);
    ctx.fetched.length = 0;
    await runCron(ctx, { full: false });
    expect(ctx.sent()).toEqual(['🔴 Світло зникло о 10:00\nСвітло було: ≈ менше хвилини']);
  });

  it('/status shows the board: online time, Wi-Fi and firmware on separate lines', async () => {
    await startTracking();
    ctx.advance(3 * HOUR + 12 * MIN);
    await ping();
    await command('/status');
    expect(ctx.dm()[0]).toContain('📟 Плата онлайн 3 год 12 хв\n📶 Wi-Fi: ■■■□ добрий (-61 dBm)\n💾 Прошивка 1.1.1');

    ctx.clear();
    board = null;
    ctx.advance(2 * MIN);
    await command('/status');
    expect(ctx.dm()[0]).toContain('📟 Плата офлайн з 13:12\n📶 Wi-Fi: ■■■□ добрий (-61 dBm)');
  });

  it('describes the Wi-Fi level in words', () => {
    expect(wifiQuality(-45)).toBe('■■■■ відмінний');
    expect(wifiQuality(-60)).toBe('■■■■ відмінний');
    expect(wifiQuality(-70)).toBe('■■■□ добрий');
    expect(wifiQuality(-71)).toBe('■■□□ слабкий');
    expect(wifiQuality(-85)).toBe('■□□□ поганий');
  });

  it('stays quiet on regular pings', async () => {
    await startTracking();
    ctx.advance(15 * MIN);
    expect(await ping()).toBe('unchanged');
    expect(ctx.sent()).toEqual([]);
  });

  describe('internet outage, not a power outage', () => {
    it('the same board comes back: the outage is erased, nothing is sent, history is whole', async () => {
      await startTracking();
      ctx.advance(HOUR);
      const keep = board;
      await lightOff(); // 11:00 — плата замовкла, бо зник інтернет
      const offMessageId = (await getState(ctx.db)).off_message_id;
      ctx.clear();
      board = keep;
      ctx.advance(20 * MIN);
      expect(await ping()).toBe('restored');
      expect(ctx.calls.find((c) => c.method === 'deleteMessage')?.params).toEqual({ chat_id: CHANNEL.id, message_id: offMessageId });
      expect(ctx.sent()).toEqual([]);
      expect(await getState(ctx.db)).toMatchObject({ mode: 'on', mode_since: T0, off_message_id: null });
      const { results } = await ctx.db.prepare('SELECT kind, end_ts FROM periods').all();
      expect(results).toEqual([{ kind: 'on', end_ts: null }]);
    });

    it('a board that restarted by itself (watchdog, OTA) also means the light was on', async () => {
      await startTracking();
      ctx.advance(HOUR);
      await lightOff();
      ctx.advance(10 * MIN);
      expect(await lightOn({ reset: 'watchdog' })).toBe('restored');
      expect((await getState(ctx.db)).mode).toBe('on');
    });

    it('says so when the outage message cannot be deleted', async () => {
      await startTracking();
      ctx.advance(HOUR);
      const keep = board;
      await lightOff();
      ctx.clear();
      ctx.failing.add('deleteMessage');
      board = keep;
      ctx.advance(20 * MIN);
      expect(await ping()).toBe('changed');
      expect(ctx.sent()).toEqual(["🟢 Світло з'явилось о 11:20\nСвітла не було: 20 хв\nℹ️ Схоже, пропадав інтернет, а не світло"]);
    });
  });

  it('records an outage that the cron missed when the board comes back rebooted', async () => {
    await startTracking();
    ctx.advance(HOUR);
    await ping(); // 11:00
    ctx.advance(20 * MIN); // cron не спрацював, о 11:20 плата ввімкнулась заново
    expect(await lightOn()).toBe('changed');
    expect(ctx.sent()).toEqual([
      '🔴 Світло зникло о 11:00\nСвітло було: ≈ 1 год',
      "🟢 Світло з'явилось о 11:20\nСвітла не було: 20 хв",
    ]);
  });

  it('ignores a reboot shorter than the blip limit while the light is on', async () => {
    await startTracking();
    ctx.advance(HOUR);
    await ping();
    ctx.advance(30_000);
    expect(await lightOn()).toBe('unchanged');
    expect(ctx.sent()).toEqual([]);
  });

  it('takes over the old phone state ("on") quietly: the last phone heartbeat is not an outage', async () => {
    await activateChannel();
    await ctx.db.batch([
      ctx.db.prepare("INSERT INTO periods (kind, start_ts) VALUES ('on', ?)").bind(T0 - 24 * HOUR),
      ctx.db.prepare("UPDATE state SET mode = 'on', mode_since = ?, last_seen = ? WHERE id = 1").bind(T0 - 24 * HOUR, T0 - HOUR),
    ]);
    expect(await lightOn({ pingAfter: 30_000 })).toBe('unchanged');
    expect(ctx.sent()).toEqual([]);
    expect((await getState(ctx.db)).mode_since).toBe(T0 - 24 * HOUR);
  });

  it('turns the light on from the old phone state ("off") once the board boots', async () => {
    await activateChannel();
    await ctx.db.batch([
      ctx.db.prepare("INSERT INTO periods (kind, start_ts) VALUES ('off', ?)").bind(T0 - HOUR),
      ctx.db.prepare("UPDATE state SET mode = 'off', mode_since = ?, last_seen = ? WHERE id = 1").bind(T0 - HOUR, T0 - 5 * MIN),
    ]);
    expect(await lightOn({ pingAfter: 30_000 })).toBe('changed');
    expect(ctx.sent()).toEqual(["🟢 Світло з'явилось о 10:00\nСвітла не було: 1 год"]);
  });
});

describe('short blips', () => {
  /** id повідомлення «світло зникло», яке бот опублікував у канал */
  const lastChannelMessageId = () =>
    ctx.calls.findLast((c) => c.method === 'sendMessage' && c.params.chat_id === CHANNEL.id)!;

  async function outage(minutes: number) {
    await startTracking();
    ctx.advance(HOUR);
    await lightOff();
    const offCallIndex = ctx.calls.indexOf(lastChannelMessageId());
    ctx.advance(minutes * MIN);
    const result = await lightOn();
    return { result, offMessageId: 1000 + offCallIndex + 1 };
  }

  it('erases an outage shorter than 5 minutes: deletes the message, sends nothing, keeps no history', async () => {
    const { result, offMessageId } = await outage(4);
    expect(result).toBe('blip');
    expect(ctx.calls.find((c) => c.method === 'deleteMessage')).toEqual({
      method: 'deleteMessage',
      params: { chat_id: CHANNEL.id, message_id: offMessageId },
    });
    expect(ctx.sent()).toEqual(['🔴 Світло зникло о 11:00\nСвітло було: ≈ 1 год']); // лише видалене

    const s = await getState(ctx.db);
    expect(s).toMatchObject({ mode: 'on', mode_since: T0, off_message_id: null });

    // Наступне справжнє відключення рахує «світло було» від початку, без блимання
    ctx.clear();
    ctx.advance(2 * HOUR);
    await lightOff();
    expect(ctx.sent()).toEqual(['🔴 Світло зникло о 13:04\nСвітло було: ≈ 3 год 4 хв']);

    ctx.clear();
    ctx.advance(MIN);
    await command('/stats');
    expect(ctx.dm()[0]).toContain('🔴 Без світла 1 хв, відключень: 1');
  });

  it('keeps outages of 5 minutes or longer', async () => {
    const { result } = await outage(5);
    expect(result).toBe('changed');
    expect(ctx.sent().at(-1)).toBe("🟢 Світло з'явилось о 11:05\nСвітла не було: 5 хв");
    expect(ctx.calls.some((c) => c.method === 'deleteMessage')).toBe(false);
  });

  it('keeps the outage if the message cannot be deleted', async () => {
    ctx.failing.add('deleteMessage');
    const { result } = await outage(2);
    expect(result).toBe('changed');
    expect(ctx.sent().at(-1)).toBe("🟢 Світло з'явилось о 11:02\nСвітла не було: 2 хв");
  });

  describe('light that came back only briefly', () => {
    /** Відключення з 11:00; о 15:00 світло з'являється на `minutes` хв і знову зникає */
    async function briefLight(minutes: number) {
      await startTracking();
      ctx.advance(HOUR);
      await lightOff(); // 11:00
      const offMessageId = (await getState(ctx.db)).off_message_id;
      ctx.advance(4 * HOUR);
      await lightOn(); // 15:00
      const onMessageId = (await getState(ctx.db)).on_message_id;
      ctx.clear();
      ctx.advance(minutes * MIN);
      const result = await lightOff();
      return { result, offMessageId, onMessageId };
    }

    it('erases it: deletes "light is back", sends nothing, the outage continues', async () => {
      const { result, offMessageId, onMessageId } = await briefLight(3);
      expect(result).toBe('blip');
      expect(ctx.calls.find((c) => c.method === 'deleteMessage')?.params).toEqual({ chat_id: CHANNEL.id, message_id: onMessageId });
      expect(ctx.sent()).toEqual([]);

      const s = await getState(ctx.db);
      expect(s).toMatchObject({ mode: 'off', mode_since: T0 + HOUR, on_message_id: null, off_message_id: offMessageId });

      // відключення одне, без «дірки» о 15:00
      ctx.advance(HOUR);
      ctx.clear();
      await command('/stats');
      expect(ctx.dm()[0]).toContain('🔴 Без світла 5 год 3 хв, відключень: 1');

      // і коли світло справді повернеться — тривалість від 11:00
      ctx.clear();
      await lightOn();
      expect(ctx.sent()[0]).toBe("🟢 Світло з'явилось о 16:03\nСвітла не було: 5 год 3 хв");
    });

    it('keeps it when the light stayed for 5 minutes or more', async () => {
      const { result } = await briefLight(5);
      expect(result).toBe('changed');
      expect(ctx.sent()[0]).toMatch(/^🔴 Світло зникло о 15:05\nСвітло було: 5 хв/);
    });

    it('keeps it when the message cannot be deleted', async () => {
      ctx.failing.add('deleteMessage');
      const { result } = await briefLight(2);
      expect(result).toBe('changed');
      expect(ctx.sent()[0]).toMatch(/^🔴 Світло зникло о 15:02/);
    });
  });

  it('keeps a short outage when there was no "light on" period before it', async () => {
    await activateChannel();
    // відключення з телефонних часів, «світло є» перед ним в історії немає
    await ctx.db.batch([
      ctx.db.prepare("INSERT INTO periods (kind, start_ts) VALUES ('off', ?)").bind(T0),
      ctx.db.prepare("UPDATE state SET mode = 'off', mode_since = ? WHERE id = 1").bind(T0),
    ]);
    ctx.advance(2 * MIN);
    expect(await lightOn()).toBe('changed');
    expect(ctx.sent().at(-1)).toMatch(/^🟢 Світло з'явилось о 10:02/);
  });
});

describe('channel activation', () => {
  it('sends nothing anywhere until a channel is activated', async () => {
    await lightOn();
    ctx.advance(HOUR);
    await lightOff();
    expect(ctx.sent()).toEqual([]); // у канал — нічого (службове «детектор підключено» — власнику)
    await command('/status');
    expect(ctx.dm().at(-1)).toContain('📢 Канал не активовано');
  });

  it('tells the owner to post /activate in the channel after being added', async () => {
    await handleUpdate(ctx, membership(CHANNEL, OWNER, 'administrator'));
    expect(ctx.dm()).toEqual([
      'Мене додали в канал «Світло вдома».\nНапиши в цьому каналі /activate, щоб я надсилав туди сповіщення про світло.',
    ]);
    ctx.clear();
    await command('/activate');
    expect(ctx.dm()[0]).toContain('Напиши в самому каналі /activate');
  });

  it('activates on /activate posted by the owner and removes the command post', async () => {
    const post = channelPost('/activate', OWNER);
    await handleUpdate(ctx, post);
    expect(ctx.sent()).toEqual(['✅ Тепер тут будуть сповіщення про світло']);
    expect(ctx.calls.find((c) => c.method === 'deleteMessage')?.params).toEqual({
      chat_id: CHANNEL.id,
      message_id: post.channel_post!.message_id,
    });
    expect(ctx.dm()).toEqual(['✅ Сповіщення тепер ідуть у канал «Світло вдома»']);

    ctx.clear();
    await lightOn();
    ctx.advance(HOUR);
    await lightOff();
    expect(ctx.sent()[0]).toMatch(/^🔴 Світло зникло/); // сповіщення тепер ідуть у канал
  });

  it('activates an anonymous post only if the owner created the channel', async () => {
    ctx.ownerStatus = 'administrator';
    await handleUpdate(ctx, channelPost('/activate'));
    expect(ctx.calls.map((c) => c.method)).toEqual(['getChatMember']);
    expect((await getState(ctx.db)).channel_id).toBeNull();

    ctx.ownerStatus = 'creator';
    await handleUpdate(ctx, channelPost('/activate'));
    expect((await getState(ctx.db)).channel_id).toBe(CHANNEL.id);
  });

  it('ignores /activate from anyone else and ordinary posts', async () => {
    await handleUpdate(ctx, channelPost('/activate', STRANGER));
    await handleUpdate(ctx, channelPost('Привіт, підписники', OWNER));
    expect(ctx.calls).toEqual([]);
    expect((await getState(ctx.db)).channel_id).toBeNull();
  });

  it('does not activate a channel it cannot post to', async () => {
    ctx.failSendTo(CHANNEL.id);
    await handleUpdate(ctx, channelPost('/activate', OWNER));
    expect(ctx.dm()[0]).toMatch(/^⛔ Не можу писати в канал «Світло вдома»/);
    expect((await getState(ctx.db)).channel_id).toBeNull();
  });

  it('leaves channels added by anyone else, and any groups', async () => {
    const foreign = { id: -100555, type: 'channel' as const, title: 'Чужий' };
    await handleUpdate(ctx, membership(foreign, STRANGER, 'administrator'));
    await handleUpdate(ctx, membership({ id: -777, type: 'group' }, OWNER, 'member'));
    expect(ctx.calls.map((c) => [c.method, c.params.chat_id])).toEqual([
      ['leaveChat', -100555],
      ['leaveChat', -777],
    ]);
  });

  it('warns the owner when removed from the active channel', async () => {
    await activateChannel();
    await handleUpdate(ctx, membership(CHANNEL, OWNER, 'left'));
    expect(ctx.dm()[0]).toMatch(/^⚠️ Мене прибрали з каналу «Світло вдома»/);
    ctx.clear();
    await lightOn();
    expect(ctx.sent()).toEqual([]);
  });
});

describe('bot access', () => {
  it('ignores everyone except the owner', async () => {
    await command('/status', STRANGER);
    await command('/testStart', STRANGER);
    await command('/testStop', STRANGER);
    expect(ctx.calls).toEqual([]);
  });

  it('leaves a group when it receives a message there', async () => {
    await handleUpdate(ctx, {
      update_id: 1,
      message: { message_id: 1, chat: { id: -555, type: 'supergroup' }, from: OWNER, text: '/status' },
    });
    expect(ctx.calls.map((c) => c.method)).toEqual(['leaveChat']);
  });

  it('understands /cmd@botname and answers unknown commands with help', async () => {
    await command('/status@Ihor_power_health_bot');
    await command('/whatever');
    expect(ctx.dm()).toHaveLength(2);
    expect(ctx.dm()[1]).toMatch(/^Команди:/);
  });
});

describe('test mode (/testStart, /testStop)', () => {
  /** Відключення з 11:00, о 13:00 вмикаємо тест */
  async function outageThenTest() {
    await startTracking();
    ctx.advance(HOUR);
    await lightOff(); // 11:00
    ctx.advance(2 * HOUR); // 13:00
    await command('/testStart');
    const before = await getState(ctx.db);
    ctx.clear();
    return before;
  }

  it('does not change the light state or post to the channel; tells the owner only about boots', async () => {
    const before = await outageThenTest();
    expect(await lightOn({ pingAfter: 5000 })).toBe('test'); // 13:00 плата ввімкнулась
    ctx.advance(10_000);
    expect(await ping()).toBe('test'); // звичайний ping — без повідомлень

    expect(ctx.sent()).toEqual([]);
    expect(ctx.dm()).toEqual([
      "🧪 Плата ввімкнулась о 13:00:00 (reset: poweron, Wi-Fi -61 dBm, прошивка 1.1.1)\n→ світло з'явилось о 13:00:00, світла не було 2 год",
    ]);
    const after = await getState(ctx.db);
    expect(after).toMatchObject({ mode: 'off', mode_since: before.mode_since });
    const { results } = await ctx.db.prepare('SELECT kind FROM periods ORDER BY id').all<{ kind: string }>();
    expect(results.map((p) => p.kind)).toEqual(['on', 'off']); // відключення не розірване
  });

  it('reports silence once and the return of the same board as an internet outage', async () => {
    await startTracking();
    await command('/testStart');
    ctx.clear();
    await ping(); // 10:00
    const keep = board;
    board = null;
    ctx.advance(MIN);
    await runCron(ctx, { full: false });
    await runCron(ctx, { full: false });
    expect(ctx.dm()).toEqual(['🧪 Плата мовчить з 10:00:00\n→ світло зникло б о 10:00:00']);
    expect(ctx.sent()).toEqual([]);
    expect((await getState(ctx.db)).mode).toBe('on');

    ctx.clear();
    board = keep;
    ctx.advance(10 * MIN);
    await ping();
    expect(ctx.dm()).toEqual([
      "🧪 Плата знову на зв'язку після тиші з 10:00:00 (reset: poweron, Wi-Fi -61 dBm, прошивка 1.1.1)\n" +
        '→ пропадав лише інтернет, світло було — «світло зникло» не записав би',
    ]);
  });

  it('after /testStop the next ping applies: light came back at the board boot time', async () => {
    await outageThenTest();
    ctx.advance(-5 * MIN);
    await lightOn({ pingAfter: 5 * MIN }); // 12:55 світло повернулось під час тесту
    await command('/testStop');
    expect(ctx.dm().at(-1)).toMatch(/^✅ Тестовий режим вимкнено/);
    ctx.clear();
    ctx.advance(10_000);
    expect(await ping()).toBe('changed');
    expect(ctx.sent()).toEqual(["🟢 Світло з'явилось о 12:55\nСвітла не було: 1 год 55 хв"]);
  });

  it('after /testStop a board that went silent during the test turns the light off', async () => {
    await startTracking();
    await command('/testStart');
    board = null;
    ctx.advance(MIN);
    await runCron(ctx, { full: false }); // тиша під час тесту — лише розбір власнику
    await command('/testStop');
    ctx.clear();
    await runCron(ctx, { full: false });
    expect(ctx.sent()).toEqual(['🔴 Світло зникло о 10:00\nСвітло було: ≈ менше хвилини']);
  });

  it('reminds the owner about the test mode', async () => {
    await outageThenTest();
    const reminders: number[] = [];
    for (let m = 5; m <= 8 * 60; m += 5) {
      ctx.setNow(T0 + 3 * HOUR + m * MIN);
      ctx.clear();
      await cron();
      if (ctx.dm().length) reminders.push(m);
    }
    expect(reminders).toEqual([60, 240, 420]);
  });
});

describe('/stats', () => {
  /** Час за Києвом: до 25.10.2026 04:00 — UTC+3, після — UTC+2 */
  const kyiv = (month: number, day: number, hour = 0) =>
    Date.UTC(2026, month - 1, day, hour) - (month < 10 || (month === 10 && (day < 25 || (day === 25 && hour < 4))) ? 3 : 2) * HOUR;

  async function period(kind: 'on' | 'off' | 'paused', start: number, end: number | null) {
    await ctx.db.prepare('INSERT INTO periods (kind, start_ts, end_ts) VALUES (?, ?, ?)').bind(kind, start, end).run();
  }

  async function stats() {
    await command('/stats');
    // таблиці — у <pre>, тому повідомлення має йти з parse_mode HTML
    expect(ctx.calls.find((c) => c.method === 'sendMessage')?.params.parse_mode).toBe('HTML');
    return ctx.dm()[0]!;
  }

  it('says there is no data yet', async () => {
    expect(await stats()).toBe(
      '📊 Останні 7 днів\nДаних немає\n\n📅 Останні 12 місяців\n↑ / ↓ — світла більше / менше, ніж у попередньому місяці\nДаних немає',
    );
  });

  it('shows days and months, skipping the ones without data', async () => {
    // Вересень: 5 днів світла, потім 5 днів без світла одним шматком
    await period('on', kyiv(9, 10), kyiv(9, 15));
    await period('off', kyiv(9, 15), kyiv(9, 20));
    // Попередній тиждень: 25 жовтня (доба з переходом на зимовий час, 25 год) — світло весь день
    await period('on', kyiv(10, 25), kyiv(10, 26));
    // Цей тиждень
    await period('on', kyiv(11, 3), kyiv(11, 3, 6));
    await period('off', kyiv(11, 3, 6), kyiv(11, 3, 10));
    await period('on', kyiv(11, 3, 10), kyiv(11, 4, 20));
    await period('off', kyiv(11, 4, 20), kyiv(11, 5, 2));
    await period('on', kyiv(11, 5, 2), null);
    // зараз T0 = 05.11 10:00

    expect(await stats()).toBe(
      [
        '📊 Останні 7 днів',
        '💡 Світло було 83% часу',
        '🔴 Без світла 10 год, відключень: 2',
        '⏱ В середньому 5 год, найдовше 6 год',
        '📉 Світла менше, ніж за попередні 7 днів: 83% проти 100%',
        '',
        'По днях: % часу зі світлом · без світла год:хв × відключень',
        '<pre>Вт 03.11 ■■■■■■■■□□  83%   4:00 ×1',
        'Ср 04.11 ■■■■■■■■□□  83%   4:00 ×1',
        'Чт 05.11 ■■■■■■■■□□  80%   2:00 ×1</pre>',
        'Чт 05.11 — сьогодні, до 10:00',
        '',
        '📅 Останні 12 місяців',
        '↑ / ↓ — світла більше / менше, ніж у попередньому місяці',
        '<pre>Вер 2026 ■■■■■□□□□□  50%',
        'Жов 2026 ■■■■■■■■■■ 100% ↑',
        'Лис 2026 ■■■■■■■■□□  83% ↓</pre>',
        '',
        'Без світла на добу · відключень · найдовше:',
        'Вер 2026: ~12 год на добу · 1 відкл. (0,1/добу) · найдовше 120 год (дані за 10 дн.)',
        'Жов 2026: без відключень (дані за 1 дн.)',
        'Лис 2026: ~4 год 8 хв на добу · 2 відкл. (0,8/добу) · найдовше 6 год (дані за 2 дн.)',
      ].join('\n'),
    );
  });

  it('crosses the year boundary for the monthly view', async () => {
    ctx.setNow(Date.UTC(2027, 0, 10, 10));
    await period('on', Date.UTC(2026, 11, 1), Date.UTC(2026, 11, 2));
    await period('on', Date.UTC(2027, 0, 9), null);
    const text = await stats();
    expect(text).toContain('Гру 2026');
    expect(text).toContain('Січ 2027');
  });
});

describe('outage schedule (SvitloPulse)', () => {
  const KEY = 'dtek-kem:20.1';
  /** Інтервал за Києвом (листопад, UTC+2): day — число листопада */
  const iv = (day: number, from: string, toDay: number, to: string, kind = 'off') => ({
    start: `2026-11-${String(day).padStart(2, '0')}T${from}:00+02:00`,
    end: `2026-11-${String(toDay).padStart(2, '0')}T${to}:00+02:00`,
    kind,
  });
  const planned = (today: object[], tomorrow: object[] = []) => ({
    key: KEY,
    state: 'off',
    class: 'planned',
    plan_status: 'applies',
    today,
    tomorrow,
  });

  async function setQueue(arg = '20.1') {
    await command(`/queue ${arg}`);
    const reply = ctx.dm().at(-1)!;
    ctx.clear();
    ctx.fetched.length = 0;
    return reply;
  }

  beforeEach(async () => {
    ctx.groups[KEY] = planned([iv(5, '11:00', 5, '18:30'), iv(5, '21:30', 6, '00:00')], [iv(6, '00:00', 6, '02:00')]);
  });

  it('does not call the API until a queue is set', async () => {
    await startTracking();
    ctx.advance(HOUR);
    await lightOff();
    expect(ctx.fetched).toEqual([]);
    expect(ctx.sent()[0]).not.toContain('📅');
  });

  it('adds the planned restore time to the outage message', async () => {
    await startTracking();
    expect(await setQueue()).toBe('✅ Черга dtek-kem:20.1\nЗараз: наступне відключення 11:00–18:30');
    ctx.advance(HOUR + 3 * MIN); // 11:03
    await lightOff();
    expect(ctx.sent()).toEqual(['🔴 Світло зникло о 11:03\nСвітло було: ≈ 1 год 3 хв\n📅 За графіком: до 18:30 (ще ~7 год 27 хв)']);
    expect(ctx.fetched[0]).toBe('https://svitlopulse.andrewboyko.name/api/v1/groups/dtek-kem/20.1');
  });

  it('tolerates the outage starting a bit before the scheduled interval', async () => {
    await startTracking();
    await setQueue();
    ctx.advance(50 * MIN); // 10:50, за графіком з 11:00
    await lightOff();
    expect(ctx.sent()[0]).toContain('📅 За графіком: до 18:30');
  });

  it('joins intervals across midnight', async () => {
    await startTracking();
    await setQueue();
    ctx.setNow(Date.UTC(2026, 10, 5, 19, 35)); // 21:35 за Києвом
    await lightOff();
    expect(ctx.sent()[0]).toContain('📅 За графіком: до 06.11 02:00 (ще ~4 год 25 хв)');
  });

  it('says when the schedule does not apply because of emergency outages', async () => {
    ctx.groups[KEY] = { key: KEY, state: 'off', class: 'emergency', plan_status: 'emergency', today: [], tomorrow: [] };
    await startTracking();
    await setQueue();
    ctx.advance(HOUR);
    await lightOff();
    expect(ctx.sent()[0]).toContain('⚠️ Аварійне відключення: графік не діє, час відновлення невідомий');
  });

  it('marks outages that are not in the schedule', async () => {
    await startTracking();
    await setQueue();
    ctx.advance(9 * HOUR); // 19:00 — за графіком світло є
    await lightOff();
    expect(ctx.sent()[0]).toContain('ℹ️ Відключення поза графіком');
  });

  it('sends the outage message without schedule when SvitloPulse is down', async () => {
    await startTracking();
    await setQueue();
    ctx.scheduleDown = true;
    ctx.advance(HOUR);
    await lightOff();
    expect(ctx.sent()).toEqual(['🔴 Світло зникло о 11:00\nСвітло було: ≈ 1 год']);
  });

  it("shows the next scheduled outage when power returns", async () => {
    await startTracking();
    await setQueue();
    ctx.advance(HOUR);
    await lightOff();
    ctx.clear();
    ctx.setNow(Date.UTC(2026, 10, 5, 16, 25)); // 18:25
    await lightOn();
    expect(ctx.sent()).toEqual([
      "🟢 Світло з'явилось о 18:25\nСвітла не було: 7 год 25 хв\n📅 Наступне відключення за графіком: 21:30–06.11 02:00",
    ]);
  });

  it('/queue validates, shows and clears the queue', async () => {
    expect(await setQueue('')).toMatch(/^Черга не задана/);
    expect(await setQueue('abc')).toMatch(/^Не розумію чергу/);
    expect(await setQueue('99.1')).toBe('⛔ Черги dtek-kem:99.1 немає в SvitloPulse. Перевір номер у застосунку YASNO/ДТЕК');
    ctx.scheduleDown = true;
    expect(await setQueue('20.1')).toBe('⛔ SvitloPulse зараз не відповідає, спробуй трохи пізніше');
    ctx.scheduleDown = false;
    ctx.groups['dtek-krem:3.1'] = planned([]);
    expect(await setQueue('DTEK-KREM:3.1')).toBe('✅ Черга dtek-krem:3.1\nЗараз: відключень за графіком не заплановано');
    expect(await setQueue('')).toMatch(/^📅 Черга: dtek-krem:3\.1/);
    expect(await setQueue('off')).toMatch(/^📅 Графік вимкнено/);
    expect((await getState(ctx.db)).schedule_group).toBeNull();
  });

  it('/status shows the schedule for the queue', async () => {
    await startTracking();
    await setQueue();
    ctx.advance(2 * HOUR); // 12:00, за графіком без світла до 18:30
    await command('/status');
    expect(ctx.dm()[0]).toContain('📅 Черга dtek-kem:20.1: за графіком світла немає до 18:30');
  });
});

describe('DTEK address data', () => {
  const STREET = 'вул. Кониського Олександра';
  const STABILIZATION = 'Стабілізаційне відключення (Згідно графіку погодинних відключень)';
  const house = (sub_type = '', start = '', end = '') => ({
    sub_type,
    start_date: start,
    end_date: end,
    type: sub_type ? '2' : '',
    sub_type_reason: ['GPV20.1'],
    voluntarily: null,
    cek: null,
  });
  const setHouse = (h: ReturnType<typeof house>) => (ctx.dtekStreets[STREET]!['70/72'] = h);

  async function setAddress(arg = `${STREET}, 70/72`) {
    await command(`/address ${arg}`);
    const reply = ctx.dm().at(-1)!;
    ctx.clear();
    return reply;
  }
  /** Правки повідомлення «світло зникло» (без закріпленого статусу) */
  const edits = () =>
    ctx.calls
      .filter((c) => c.method === 'editMessageText' && String(c.params.text).startsWith('🔴 Світло зникло'))
      .map((c) => c.params.text as string);

  beforeEach(() => {
    ctx.dtekStreets = { [STREET]: { '70/72': house(), '74А': house(), '76/78': house() }, 'вул. Хрещатик': {} };
  });

  it('/address accepts 70-72, sets the queue from DTEK and shows the current state', async () => {
    expect(await setAddress(`${STREET}, 70-72`)).toBe(
      `✅ Адреса: ${STREET}, 70/72\n📅 Черга 20.1 — для графіка вона задана автоматично (/queue)\nЗараз ДТЕК відключень за адресою не повідомляє`,
    );
    expect(await getState(ctx.db)).toMatchObject({ dtek_street: STREET, dtek_house: '70/72', schedule_group: 'dtek-kem:20.1' });
  });

  it('/address suggests streets and houses when they are not found', async () => {
    expect(await setAddress('Кониського, 70/72')).toBe(
      `⛔ ДТЕК не знає вулицю «Кониського». Можливо, одна з цих:\n${STREET}`,
    );
    expect(await setAddress(`${STREET}, 7`)).toBe('⛔ Будинку «7» на цій вулиці в ДТЕК немає. Схожі: 70/72, 74А, 76/78');
    expect(await setAddress('без коми')).toMatch(/^Не бачу номера будинку/);
    ctx.dtekDown = true;
    expect(await setAddress()).toBe('⛔ Сайт ДТЕК зараз не відповідає, спробуй трохи пізніше');
    expect((await getState(ctx.db)).dtek_street).toBeNull();
  });

  it('adds the DTEK reason and restore time to the outage message', async () => {
    await startTracking();
    await setAddress();
    setHouse(house(STABILIZATION, '11:03 05.11.2026', '18:30 05.11.2026'));
    ctx.advance(63 * MIN); // 11:03
    await lightOff();
    expect(ctx.sent()).toEqual([
      `🔴 Світло зникло о 11:03\nСвітло було: ≈ 1 год 3 хв\n⚡️ ДТЕК: ${STABILIZATION}\n🕦 Орієнтовне відновлення: до 18:30`,
    ]);

    ctx.clear();
    ctx.setNow(Date.UTC(2026, 10, 5, 16, 10)); // 18:10
    await lightOn();
    expect(ctx.sent()[0]).toBe("🟢 Світло з'явилось о 18:10\nСвітла не було: 7 год 7 хв\n🕦 ДТЕК обіцяв до 18:30");
  });

  it('updates the outage message when DTEK reports it later or moves the restore time', async () => {
    ctx.groups['dtek-kem:20.1'] = {
      key: 'dtek-kem:20.1', state: 'off', class: 'planned', plan_status: 'applies',
      today: [{ start: '2026-11-05T11:00:00+02:00', end: '2026-11-05T18:30:00+02:00', kind: 'off' }],
    };
    await startTracking();
    await setAddress(); // черга 20.1 підставилась сама
    ctx.advance(63 * MIN);
    await lightOff(); // ДТЕК ще нічого не знає — показуємо графік
    expect(ctx.sent()[0]).toContain('📅 За графіком: до 18:30');

    ctx.clear();
    ctx.advance(5 * MIN);
    await cron();
    expect(edits()).toEqual([]); // ДТЕК досі мовчить

    setHouse(house(STABILIZATION, '11:03 05.11.2026', '18:30 05.11.2026'));
    ctx.advance(5 * MIN);
    await cron();
    expect(edits()).toEqual([
      `🔴 Світло зникло о 11:03\nСвітло було: ≈ 1 год 3 хв\n⚡️ ДТЕК: ${STABILIZATION}\n🕦 Орієнтовне відновлення: до 18:30`,
    ]);

    ctx.clear();
    ctx.advance(5 * MIN);
    await cron();
    expect(edits()).toEqual([]); // нічого не змінилось — не редагуємо

    setHouse(house('Аварійне відключення', '11:03 05.11.2026', '19:30 05.11.2026'));
    ctx.advance(5 * MIN);
    await cron();
    expect(edits()[0]).toContain('⚡️ ДТЕК: Аварійне відключення\n🕦 Орієнтовне відновлення: до 19:30 (було 18:30)');
  });

  it('warns when DTEK answers but does not see the outage after 15 minutes', async () => {
    await startTracking();
    await setAddress();
    ctx.advance(63 * MIN); // 11:03, ДТЕК нічого не повідомляє
    await lightOff();
    const note = '⚠️ ДТЕК не бачить відключення за адресою. Можливо, проблема в будинку чи квартирі.';

    ctx.clear();
    ctx.advance(10 * MIN);
    await cron();
    expect(edits()).toEqual([]); // ще в межах запізнення ДТЕК

    ctx.advance(5 * MIN);
    await cron();
    expect(edits()).toEqual([`🔴 Світло зникло о 11:03\nСвітло було: ≈ 1 год 3 хв\n${note}`]);

    ctx.clear();
    ctx.advance(5 * MIN);
    await cron();
    expect(edits()).toEqual([]); // примітку додаємо один раз

    // ДТЕК зареєстрував пізніше — примітку замінюють його дані
    setHouse(house(STABILIZATION, '11:03 05.11.2026', '18:30 05.11.2026'));
    ctx.advance(5 * MIN);
    await cron();
    expect(edits()).toEqual([
      `🔴 Світло зникло о 11:03\nСвітло було: ≈ 1 год 3 хв\n⚡️ ДТЕК: ${STABILIZATION}\n🕦 Орієнтовне відновлення: до 18:30`,
    ]);
  });

  it('does not warn when the DTEK site is down', async () => {
    await startTracking();
    await setAddress();
    ctx.advance(HOUR);
    await lightOff();
    ctx.dtekDown = true;
    ctx.clear();
    ctx.advance(30 * MIN);
    await cron();
    expect(edits()).toEqual([]);
  });

  describe('house on two lines (real case: GPV20.1 + GPV23.1)', () => {
    const REPAIR = 'Аварійні ремонтні роботи';
    const lineHouse = (group: string, sub = REPAIR, start = '11:03 05.11.2026', end = '12:50 05.11.2026') => ({
      ...house(sub, start, end),
      sub_type_reason: [group],
    });

    beforeEach(async () => {
      // наш будинок на двох лініях: вимкнена лише 20.1 — запис будинку порожній
      ctx.dtekStreets[STREET] = {
        '70/72': { ...house(), sub_type_reason: ['GPV20.1', 'GPV23.1'] },
        '34': lineHouse('GPV20.1'),
        '60': lineHouse('GPV20.1'),
        '65': lineHouse('GPV20.1', REPAIR, '17:40 04.11.2026', '12:45 05.11.2026'), // старе — не наше
        '12': lineHouse('GPV23.1', 'Стабілізаційне відключення', '11:03 05.11.2026', '15:00 05.11.2026'), // інша лінія
      };
      await startTracking();
      ctx.groups['dtek-kem:20.1'] = { key: 'dtek-kem:20.1', state: 'on', class: 'planned', plan_status: 'applies', today: [] };
      // у будинку дві лінії — /address не вгадує, лінію задаємо явно, як і в проді
      expect(await setAddress()).toContain('🏠 У будинку кілька ліній: 20.1, 23.1. Вкажи свою: /queue 20.1 або /queue 23.1');
      expect((await getState(ctx.db)).schedule_group).toBeNull();
      await command('/queue 20.1');
      ctx.clear();
    });

    it('takes the outage of houses on our line when the house record is empty', async () => {
      ctx.advance(63 * MIN); // 11:03
      await lightOff();
      expect(ctx.sent()[0]).toBe(
        `🔴 Світло зникло о 11:03\nСвітло було: ≈ 1 год 3 хв\n⚡️ ДТЕК (лінія 20.1): ${REPAIR}\n🕦 Орієнтовне відновлення: до 12:50`,
      );
    });

    it("ignores the house record when it is about the other line and looks on ours", async () => {
      // ДТЕК записав будинку відключення лінії 23.1, а ми на 20.1 (вимкнена з іншої причини)
      ctx.dtekStreets[STREET]!['70/72'] = { ...house('Стабілізаційне відключення', '11:00 05.11.2026', '15:00 05.11.2026'), sub_type_reason: ['GPV23.1'] };
      ctx.advance(63 * MIN);
      await lightOff();
      expect(ctx.sent()[0]).toContain(`⚡️ ДТЕК (лінія 20.1): ${REPAIR}\n🕦 Орієнтовне відновлення: до 12:50`);
      expect(ctx.sent()[0]).not.toContain('Стабілізаційне');
    });

    it('uses the house record when it is about our line', async () => {
      ctx.dtekStreets[STREET]!['70/72'] = { ...house(STABILIZATION, '11:03 05.11.2026', '18:30 05.11.2026'), sub_type_reason: ['GPV20.1'] };
      ctx.advance(63 * MIN);
      await lightOff();
      expect(ctx.sent()[0]).toContain(`⚡️ ДТЕК: ${STABILIZATION}\n🕦 Орієнтовне відновлення: до 18:30`);
    });

    it('/dtek shows the outage on our line, the house record about the other line and the schedule', async () => {
      ctx.dtekStreets[STREET]!['70/72'] = { ...house('Стабілізаційне відключення', '11:00 05.11.2026', '15:00 05.11.2026'), sub_type_reason: ['GPV23.1'] };
      ctx.groups['dtek-kem:20.1'] = { ...ctx.groups['dtek-kem:20.1'], plan_status: 'emergency' };
      ctx.plans['dtek-kem:20.1|2026-11-05'] = { status: 'emergency', slots: null };
      ctx.plans['dtek-kem:20.1|2026-11-06'] = { status: 'applies', slots: [{ start: '2026-11-06T08:00:00+02:00', end: '2026-11-06T12:00:00+02:00', kind: 'off' }] };
      ctx.advance(63 * MIN);
      await command('/dtek');
      expect(ctx.dm()).toEqual([
        [
          `🏠 ${STREET}, 70/72 · лінії 20.1, 23.1 · твоя 20.1`,
          `🔴 ДТЕК бачить відключення на лінії 20.1: ${REPAIR}`,
          '🕦 з 11:03, відновлення до 12:50',
          'ℹ️ Запис будинку — про іншу лінію (23.1): Стабілізаційне відключення, з 11:00, відновлення до 15:00',
          '',
          '📅 Черга 20.1',
          '⚠️ Аварійні відключення: графік не діє',
          'Сьогодні, 05.11: аварійні, графіка немає',
          'Завтра, 06.11: 08:00–12:00 (без світла 4 год)',
          '📢 Графік на ці дні в канал не надсилався',
        ].join('\n'),
      ]);
      expect(ctx.sent()).toEqual([]); // лише відповідь власнику
    });

    it('remembers all lines of the house and shows ours in /status', async () => {
      await command('/status');
      expect(ctx.dm()[0]).toContain('🏠 Будинок: лінії 20.1, 23.1 · твоя: 20.1');
    });

    it('/address on a two-line house keeps the line already chosen with /queue', async () => {
      expect(await setAddress()).toContain('🏠 У будинку кілька ліній: 20.1, 23.1 · твоя (з /queue): 20.1');
      expect((await getState(ctx.db)).schedule_group).toBe('dtek-kem:20.1');
    });

    it('does not claim "DTEK does not see the outage" in that case', async () => {
      ctx.dtekStreets[STREET]!['34'] = house(); // ДТЕК зареєстрував із запізненням
      ctx.dtekStreets[STREET]!['60'] = house();
      ctx.advance(63 * MIN);
      await lightOff();
      ctx.dtekStreets[STREET]!['34'] = lineHouse('GPV20.1');
      ctx.clear();
      ctx.advance(20 * MIN);
      await cron();
      expect(edits()).toEqual([
        `🔴 Світло зникло о 11:03\nСвітло було: ≈ 1 год 3 хв\n⚡️ ДТЕК (лінія 20.1): ${REPAIR}\n🕦 Орієнтовне відновлення: до 12:50`,
      ]);
    });
  });

  it('ignores a DTEK record left from an earlier outage', async () => {
    await startTracking();
    await setAddress();
    setHouse(house(STABILIZATION, '05:00 05.11.2026', '08:00 05.11.2026'));
    ctx.advance(63 * MIN);
    await lightOff();
    expect(ctx.sent()[0]).not.toContain('ДТЕК');
  });

  it('sends the outage message without DTEK data when the site is down', async () => {
    await startTracking();
    await setAddress();
    ctx.dtekDown = true;
    ctx.advance(HOUR);
    await lightOff();
    expect(ctx.sent()).toHaveLength(1);
    expect(ctx.sent()[0]).not.toContain('ДТЕК');
  });

  it('/dtek shows the DTEK record for the address and the schedule', async () => {
    ctx.groups['dtek-kem:20.1'] = {
      key: 'dtek-kem:20.1', state: 'off', class: 'planned', plan_status: 'applies', restore_at: '2026-11-05T18:30:00+02:00',
    };
    ctx.plans['dtek-kem:20.1|2026-11-05'] = { status: 'applies', slots: [{ start: '2026-11-05T11:00:00+02:00', end: '2026-11-05T18:30:00+02:00', kind: 'off' }] };
    await setAddress();
    setHouse(house(STABILIZATION, '11:03 05.11.2026', '18:30 05.11.2026'));
    await command('/dtek');
    expect(ctx.dm()[0]).toBe(
      [
        `🏠 ${STREET}, 70/72 · лінії 20.1 · твоя 20.1`,
        `🔴 ДТЕК бачить відключення: ${STABILIZATION}`,
        '🕦 з 11:03, відновлення до 18:30',
        '',
        '📅 Черга 20.1',
        '✅ Аварійних немає, діє графік',
        '🕦 За графіком світла немає до 18:30',
        'Сьогодні, 05.11: 11:00–18:30 (без світла 7 год 30 хв)',
        'Завтра, 06.11: графік ще не опублікований',
        '📢 Графік на ці дні в канал не надсилався',
      ].join('\n'),
    );

    ctx.clear();
    setHouse(house());
    await command('/dtek');
    expect(ctx.dm()[0]).toContain(`🏠 ${STREET}, 70/72 · лінії 20.1 · твоя 20.1\n🟢 ДТЕК не бачить відключення за адресою\n`);

    ctx.clear();
    ctx.dtekDown = true;
    ctx.scheduleDown = true;
    await command('/dtek');
    expect(ctx.dm()[0]).toBe(
      [
        `🏠 ${STREET}, 70/72 · лінії 20.1 · твоя 20.1`,
        '⛔ Сайт ДТЕК зараз не відповідає',
        '',
        '📅 Черга 20.1',
        '⛔ SvitloPulse зараз не відповідає',
        'Сьогодні, 05.11: SvitloPulse не відповів',
        'Завтра, 06.11: SvitloPulse не відповів',
        '📢 Графік на ці дні в канал не надсилався',
      ].join('\n'),
    );
  });

  it('/dtek asks for the address and the queue when they are not set', async () => {
    await command('/dtek');
    expect(ctx.dm()[0]).toBe('⚡️ Адреса для даних ДТЕК не задана: /address <вулиця>, <будинок>\n\n📅 Черга не задана: /queue 20.1');
  });

  it('/status shows what DTEK reports for the address', async () => {
    await setAddress();
    setHouse(house(STABILIZATION, '11:03 05.11.2026', '18:30 05.11.2026'));
    ctx.fetched.length = 0;
    await command('/status');
    expect(ctx.dm()[0]).toContain(`⚡️ ДТЕК: ${STABILIZATION}, відновлення до 18:30`);
  });
});

describe('channel extras: warnings, tomorrow schedule, pinned status', () => {
  const KEY = 'dtek-kem:20.1';
  const at = (day: number, hh: number, mm = 0) => Date.UTC(2026, 10, day, hh - 2, mm); // Київ, листопад (UTC+2)
  const slot = (from: string, to: string, day = 5, toDay = day) => ({
    start: `2026-11-0${day}T${from}:00+02:00`,
    end: `2026-11-0${toDay}T${to}:00+02:00`,
    kind: 'off',
  });
  async function cronAt(utc: number) {
    ctx.setNow(utc);
    ctx.clear();
    await cron(); // плата, якщо світло є, щойно надіслала ping — інакше cron слушно вирішив би, що світло зникло
  }
  const pinnedTexts = () =>
    ctx.calls
      .filter((c) => (c.method === 'sendMessage' && c.params.disable_notification) || (c.method === 'editMessageText' && !String(c.params.text).startsWith('🔴 Світло зникло')))
      .map((c) => c.params.text as string);

  beforeEach(async () => {
    ctx.groups[KEY] = {
      key: KEY, state: 'on', class: 'planned', plan_status: 'applies',
      today: [slot('11:00', '18:30'), slot('21:30', '00:00', 5, 6)],
      tomorrow: [slot('00:00', '02:00', 6)],
    };
    await startTracking();
    await command('/queue 20.1');
  });

  describe('warning before a scheduled outage', () => {
    it('warns once, about 30 minutes before', async () => {
      await cronAt(at(5, 10, 25));
      expect(ctx.sent()).toEqual([]);
      await cronAt(at(5, 10, 30));
      expect(ctx.sent()).toEqual(['⏰ О 11:00 відключення за графіком, до 18:30 (через ~30 хв)']);
      await cronAt(at(5, 10, 35));
      expect(ctx.sent()).toEqual([]);
    });

    it('joins intervals across midnight', async () => {
      await cronAt(at(5, 21, 5));
      expect(ctx.sent()).toEqual(['⏰ О 21:30 відключення за графіком, до 06.11 02:00 (через ~25 хв)']);
    });

    it("updates the warning once tomorrow's schedule is published", async () => {
      // о 21:00 графіка на завтра ще немає: інтервал обривається опівночі
      ctx.groups[KEY] = { ...ctx.groups[KEY], tomorrow: [] };
      await cronAt(at(5, 21, 5));
      expect(ctx.sent()).toEqual([
        '⏰ О 21:30 відключення за графіком, до 24:00 (через ~25 хв)\nℹ️ Можливо, й довше: графік на завтра ще не опублікований',
      ]);
      const warningId = (await getState(ctx.db)).warn_message_id;

      await cronAt(at(5, 21, 10)); // досі не опубліковано — не редагуємо
      expect(ctx.calls.filter((c) => c.method === 'editMessageText' && String(c.params.text).startsWith('⏰'))).toEqual([]);

      // ДТЕК опублікував графік: відключення триває до 04:30
      ctx.groups[KEY] = { ...ctx.groups[KEY], tomorrow: [slot('00:00', '04:30', 6)] };
      await cronAt(at(5, 21, 20));
      expect(ctx.calls.find((c) => c.method === 'editMessageText' && String(c.params.text).startsWith('⏰'))?.params).toEqual({
        chat_id: CHANNEL.id,
        message_id: warningId,
        text: '⏰ О 21:30 відключення за графіком, до 06.11 04:30 (через ~25 хв)',
      });
      expect(ctx.sent()).toEqual([]); // нового повідомлення немає — лише редагування
    });

    it('says "до 24:00" without a note when tomorrow is published without outages', async () => {
      ctx.groups[KEY] = { ...ctx.groups[KEY], tomorrow: [] };
      ctx.plans[`${KEY}|2026-11-06`] = { status: 'applies', slots: [] };
      await cronAt(at(5, 21, 5));
      expect(ctx.sent()).toEqual(['⏰ О 21:30 відключення за графіком, до 24:00 (через ~25 хв)']);
    });

    it('notes an unpublished tomorrow in the outage message', async () => {
      ctx.groups[KEY] = { ...ctx.groups[KEY], tomorrow: [] };
      ctx.setNow(at(5, 21, 57));
      await lightOff();
      expect(ctx.sent().at(-1)).toContain('📅 За графіком: до 24:00 (ще ~2 год 3 хв), графік на завтра ще не опублікований');
    });

    it('stays quiet when power is already off or during emergency outages', async () => {
      ctx.setNow(at(5, 10, 20));
      await lightOff();
      await cronAt(at(5, 10, 30));
      expect(ctx.sent()).toEqual([]);

      ctx.groups[KEY] = { ...ctx.groups[KEY], class: 'emergency', plan_status: 'emergency' };
      await lightOn();
      await cronAt(at(5, 21, 5));
      // Попередження немає — лише про те, що почались аварійні
      expect(ctx.sent()).toEqual(['⚠️ Аварійні відключення (черга 20.1): графік не діє, час відновлення невідомий']);
    });
  });

  describe('lamp hint in the ping reply (outage soon)', () => {
    it('tells the board about a scheduled outage within 30 minutes, from the cron cache', async () => {
      await cronAt(at(5, 10, 25));
      expect((await getState(ctx.db)).next_outage_start).toBe(at(5, 11));
      expect(await upcomingOutage(ctx)).toBeNull(); // ще 35 хв

      ctx.setNow(at(5, 10, 31)); // між прогонами cron: час рахується від кешу
      expect(await upcomingOutage(ctx)).toEqual({ outage_at: at(5, 11) / 1000, outage_in_min: 29 });

      ctx.setNow(at(5, 11, 1)); // відключення вже мало початись — підказки немає
      expect(await upcomingOutage(ctx)).toBeNull();
      await cronAt(at(5, 11, 5));
      expect((await getState(ctx.db)).next_outage_start).toBe(at(5, 21, 30));
    });

    it('gives no hint during emergency outages and keeps the last known start if SvitloPulse is down', async () => {
      await cronAt(at(5, 10, 25));
      ctx.scheduleDown = true;
      await cronAt(at(5, 10, 30));
      expect(await upcomingOutage(ctx)).toEqual({ outage_at: at(5, 11) / 1000, outage_in_min: 30 });

      ctx.scheduleDown = false;
      ctx.groups[KEY] = { ...ctx.groups[KEY], class: 'emergency', plan_status: 'emergency' };
      await cronAt(at(5, 10, 35));
      expect((await getState(ctx.db)).next_outage_start).toBeNull();
      expect(await upcomingOutage(ctx)).toBeNull();
    });
  });

  describe("tomorrow's schedule at 22:00", () => {
    const tomorrow = { status: 'applies', slots: [slot('02:00', '08:30', 6), slot('11:00', '18:30', 6), slot('21:30', '00:00', 6, 7)] };

    it('sends it from 22:00 as soon as it is published, once', async () => {
      ctx.plans[`${KEY}|2026-11-06`] = tomorrow;
      await cronAt(at(5, 21, 55));
      expect(ctx.sent()).toEqual([]);
      expect(ctx.fetched.some((u) => u.includes('/history/plan/'))).toBe(false);

      await cronAt(at(5, 22, 0));
      expect(ctx.sent()).toEqual([
        [
          '📅 Графік на завтра, 06.11 (черга 20.1)',
          '🔴 02:00–08:30 (6 год 30 хв)',
          '🔴 11:00–18:30 (7 год 30 хв)',
          '🔴 21:30–24:00 (2 год 30 хв)',
          'Без світла за графіком: 16 год 30 хв',
        ].join('\n'),
      ]);
      await cronAt(at(5, 22, 5));
      expect(ctx.sent()).toEqual([]);
    });

    it('waits until the schedule is published', async () => {
      await cronAt(at(5, 22, 0));
      expect(ctx.sent()).toEqual([]);
      ctx.plans[`${KEY}|2026-11-06`] = tomorrow;
      await cronAt(at(5, 22, 40));
      expect(ctx.sent()[0]).toMatch(/^📅 Графік на завтра, 06\.11/);
    });

    it('says when no outages are planned and skips emergency mode', async () => {
      ctx.plans[`${KEY}|2026-11-06`] = { status: 'emergency', slots: null };
      await cronAt(at(5, 22, 0));
      expect(ctx.sent()).toEqual([]);
      ctx.plans[`${KEY}|2026-11-06`] = { status: 'applies', slots: [] };
      await cronAt(at(5, 22, 5));
      expect(ctx.sent()).toEqual([
        '📅 Графік на завтра, 06.11 (черга 20.1)\nВідключень за графіком не заплановано 🎉',
      ]);
    });
  });

  describe('schedule updates in the channel', () => {
    const plan = (...slots: object[]) => ({ status: 'applies', slots });

    it('tells when a schedule it sent changes, but not about changes in the past', async () => {
      ctx.plans[`${KEY}|2026-11-06`] = plan(slot('02:00', '08:30', 6), slot('11:00', '18:30', 6));
      await cronAt(at(5, 22, 0));
      expect(ctx.sent()[0]).toMatch(/^📅 Графік на завтра, 06\.11/);

      ctx.plans[`${KEY}|2026-11-06`] = plan(slot('02:00', '08:30', 6), slot('11:00', '20:00', 6));
      await cronAt(at(5, 23, 0));
      expect(ctx.sent()).toEqual([
        [
          '📅 Графік на завтра, 06.11, змінився (черга 20.1)',
          '🔴 02:00–08:30 (6 год 30 хв)',
          '🔴 11:00–20:00 (9 год)',
          'Без світла за графіком: 15 год 30 хв',
          'Було: 02:00–08:30, 11:00–18:30',
        ].join('\n'),
      ]);
      await cronAt(at(5, 23, 5));
      expect(ctx.sent()).toEqual([]);

      // Наступного дня це графік на сьогодні. Змінилось лише те, що вже минуло, — мовчимо
      ctx.plans[`${KEY}|2026-11-06`] = plan(slot('01:00', '08:30', 6), slot('11:00', '20:00', 6));
      await cronAt(at(6, 9, 0));
      expect(ctx.sent()).toEqual([]);

      ctx.plans[`${KEY}|2026-11-06`] = plan(slot('01:00', '08:30', 6), slot('12:00', '20:00', 6));
      await cronAt(at(6, 9, 5));
      expect(ctx.sent()).toEqual([
        [
          '📅 Графік на сьогодні змінився (черга 20.1)',
          '🔴 01:00–08:30 (7 год 30 хв)',
          '🔴 12:00–20:00 (8 год)',
          'Без світла за графіком: 15 год 30 хв',
          'Було: 01:00–08:30, 11:00–20:00',
        ].join('\n'),
      ]);
    });

    it('does not compare schedules it never sent', async () => {
      ctx.plans[`${KEY}|2026-11-05`] = plan(slot('11:00', '18:30'));
      await cronAt(at(5, 12, 0));
      ctx.plans[`${KEY}|2026-11-05`] = plan(slot('11:00', '20:00'));
      ctx.fetched.length = 0;
      await cronAt(at(5, 12, 5));
      expect(ctx.sent()).toEqual([]);
      expect(ctx.fetched.some((u) => u.includes('/history/plan/'))).toBe(false);
    });

    it('tells when emergency outages start and end, then follows the schedule it announced', async () => {
      await cronAt(at(5, 12, 0)); // перша перевірка — лише запам'ятовуємо
      expect(ctx.sent()).toEqual([]);

      ctx.groups[KEY] = { ...ctx.groups[KEY], plan_status: 'emergency' };
      await cronAt(at(5, 12, 5));
      expect(ctx.sent()).toEqual(['⚠️ Аварійні відключення (черга 20.1): графік не діє, час відновлення невідомий']);
      await cronAt(at(5, 12, 10));
      expect(ctx.sent()).toEqual([]);

      ctx.groups[KEY] = { ...ctx.groups[KEY], plan_status: 'applies' };
      await cronAt(at(5, 12, 15));
      expect(ctx.sent()).toEqual([
        '✅ Аварійні відключення скасовано, знову діє графік (черга 20.1)\n📅 Сьогодні за графіком: 11:00–18:30, 21:30–24:00',
      ]);

      ctx.plans[`${KEY}|2026-11-05`] = plan(slot('11:00', '18:30'), slot('20:00', '00:00', 5, 6));
      await cronAt(at(5, 12, 20));
      expect(ctx.sent()).toEqual([
        [
          '📅 Графік на сьогодні змінився (черга 20.1)',
          '🔴 11:00–18:30 (7 год 30 хв)',
          '🔴 20:00–24:00 (4 год)',
          'Без світла за графіком: 11 год 30 хв',
          'Було: 11:00–18:30, 21:30–24:00',
        ].join('\n'),
      ]);
    });

    it('starts over after the queue changes', async () => {
      await cronAt(at(5, 12, 0));
      ctx.groups[KEY] = { ...ctx.groups[KEY], plan_status: 'emergency' };
      ctx.groups['dtek-kem:23.1'] = { ...ctx.groups[KEY], key: 'dtek-kem:23.1' };
      await command('/queue 23.1');
      await cronAt(at(5, 12, 5));
      expect(ctx.sent()).toEqual([]); // нова черга одразу в аварійних — це не зміна
    });
  });

  describe('pinned status message', () => {
    it('is created silently, pinned, and edited as the state changes', async () => {
      await updateStateForTest({ status_message_id: null }); // створене при старті трекінгу — перевіримо створення заново
      await cronAt(at(5, 10, 5));
      const created = ctx.calls.find((c) => c.method === 'sendMessage' && c.params.disable_notification)!;
      expect(created.params.text).toBe(
        '🟢 Світло є ≈ 5 хв (з 10:00)\n📅 Наступне відключення: 11:00–18:30\n🕐 Оновлено 10:05',
      );
      expect(ctx.calls.find((c) => c.method === 'pinChatMessage')?.params).toMatchObject({ chat_id: CHANNEL.id, disable_notification: true });

      ctx.clear();
      ctx.setNow(at(5, 11, 3));
      await lightOff();
      expect(pinnedTexts()).toEqual([
        '🔴 Світла немає менше хвилини (з 11:03)\n📅 За графіком: до 18:30\n🕐 Оновлено 11:03',
      ]);
      expect(ctx.calls.filter((c) => c.method === 'sendMessage' && c.params.disable_notification)).toEqual([]); // редагується, не нове

      await cronAt(at(5, 11, 3)); // нічого не змінилось — не редагуємо
      expect(pinnedTexts()).toEqual([]);
    });

    it('is recreated when someone deletes it', async () => {
      await cronAt(at(5, 10, 5));
      ctx.failWith.editMessageText = 'Telegram editMessageText failed: Bad Request: message to edit not found';
      await cronAt(at(5, 10, 10));
      expect(ctx.calls.filter((c) => c.method === 'pinChatMessage')).toHaveLength(1);
    });

    it('tells the owner once when it cannot pin', async () => {
      ctx.failing.add('pinChatMessage');
      await updateStateForTest({ status_message_id: null });
      await cronAt(at(5, 10, 5));
      expect(ctx.dm()[0]).toMatch(/^📌 Не можу закріпити повідомлення/);
      await updateStateForTest({ status_message_id: null });
      await cronAt(at(5, 10, 10));
      expect(ctx.dm()).toEqual([]);
    });

    it('removes the "message pinned" service post', async () => {
      await cronAt(at(5, 10, 5));
      const statusId = (await getState(ctx.db)).status_message_id!;
      ctx.clear();
      await handleUpdate(ctx, {
        update_id: 999,
        channel_post: { message_id: 555, chat: CHANNEL, pinned_message: { message_id: statusId, chat: CHANNEL } },
      });
      expect(ctx.calls).toEqual([{ method: 'deleteMessage', params: { chat_id: CHANNEL.id, message_id: 555 } }]);
    });

    it('shows the DTEK restore time while power is off', async () => {
      ctx.dtekStreets = { 'вул. Кониського Олександра': { '70/72': { sub_type: 'Аварійне відключення', start_date: '11:03 05.11.2026', end_date: '19:00 05.11.2026', sub_type_reason: ['GPV20.1'] } } };
      await command('/address вул. Кониського Олександра, 70/72');
      ctx.setNow(at(5, 11, 3));
      await lightOff();
      await cronAt(at(5, 11, 30));
      expect(pinnedTexts().at(-1)).toBe(
        '🔴 Світла немає 27 хв (з 11:03)\n🕦 ДТЕК: відновлення до 19:00\n🕐 Оновлено 11:30',
      );
    });
  });

  const updateStateForTest = (fields: Record<string, unknown>) =>
    ctx.db.prepare(`UPDATE state SET ${Object.keys(fields).map((k) => `${k} = ?`).join(', ')} WHERE id = 1`).bind(...(Object.values(fields) as (number | null)[])).run();
});

describe('scheduled reports', () => {
  async function period(kind: 'on' | 'off', start: number, end: number | null) {
    await ctx.db.prepare('INSERT INTO periods (kind, start_ts, end_ts) VALUES (?, ?, ?)').bind(kind, start, end).run();
  }
  /** Запускає cron у вказаний момент (UTC) і повертає, що потрапило в канал */
  async function cronAt(utc: number) {
    ctx.clear();
    ctx.setNow(utc);
    await cron();
    return ctx.sent();
  }
  // Листопад: Київ = UTC+2
  const kyivNov = (day: number, hour = 0, min = 0) => Date.UTC(2026, 10, day, hour - 2, min);

  beforeEach(async () => {
    await activateChannel();
    // Минулий тиждень 02.11–08.11 і трохи понеділка 09.11
    await period('on', kyivNov(2), kyivNov(4, 8));
    await period('off', kyivNov(4, 8), kyivNov(4, 14));
    await period('on', kyivNov(4, 14), null);
  });

  it('sends the weekly report on Monday at 10:00 Kyiv time, once', async () => {
    expect(await cronAt(kyivNov(9, 9, 55))).toEqual([]);
    const [report] = await cronAt(kyivNov(9, 10, 0));
    expect(await cronAt(kyivNov(9, 10, 5))).toEqual([]);
    expect(await cronAt(kyivNov(9, 18, 0))).toEqual([]);

    expect(report).toMatch(/^🗓 Тиждень 02\.11 – 08\.11\n💡 Світло було 96% часу\n🔴 Без світла 6 год, відключень: 1/);
    expect(report).toContain('<pre>Пн 02.11 ■■■■■■■■■■ 100%\n');
    expect(report).toContain('\nСр 04.11 ■■■■■■■■□□  75%   6:00 ×1\n');
    expect(report).toContain('\nНд 08.11 ■■■■■■■■■■ 100%</pre>');
    expect(report).not.toContain('09.11'); // поточний понеділок у звіт не потрапляє
    expect(report).not.toContain('сьогодні');
  });

  it('uses Kyiv time in summer too (UTC+3)', async () => {
    await period('on', Date.UTC(2026, 6, 1), Date.UTC(2026, 6, 6));
    expect(await cronAt(Date.UTC(2026, 6, 6, 6, 55))).toEqual([]); // 09:55 за Києвом
    expect(await cronAt(Date.UTC(2026, 6, 6, 7, 0))).toHaveLength(1); // 10:00 за Києвом
  });

  it('does not send anything on other days', async () => {
    expect(await cronAt(kyivNov(10, 10, 0))).toEqual([]); // вівторок
  });

  it('skips the weekly report when there is no data for the past week', async () => {
    expect(await cronAt(Date.UTC(2026, 9, 26, 8, 0))).toEqual([]); // понеділок 26.10, даних ще немає
  });

  it('sends the monthly report on the 1st at 10:00 with completed months only', async () => {
    const dec1 = Date.UTC(2026, 11, 1, 8, 0); // 01.12 10:00 за Києвом
    const [report] = await cronAt(dec1);
    expect(await cronAt(dec1 + 5 * MIN)).toEqual([]);

    expect(report).toMatch(/^🗓 Підсумки місяця: листопад 2026\n\n📅 Останні 12 місяців/);
    // дані за 29 із 30 днів — позначку «дані за N дн.» ставимо, лише коли бракує більше доби
    expect(report).toContain('<pre>Лис 2026 ■■■■■■■■■■  99%</pre>');
    expect(report).toContain('Лис 2026: ~12 хв на добу · 1 відкл. (&lt;0,1/добу) · найдовше 6 год');
    expect(report).not.toContain('Гру 2026');
  });
});

describe('HTTP routes', () => {
  const post = (path: string, body: unknown, headers: Record<string, string>) =>
    route(
      new Request(`https://power-health.example.workers.dev${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
      }),
      ctx,
    );

  const PING = { boot_id: '1a2b3c4d', uptime_ms: 3000, seq: 1, reset: 'poweron', rssi: -61, fw: '1.1.1' };

  it('rejects device requests without the key', async () => {
    expect((await post('/device/ping', PING, { 'x-device-key': 'wrong' })).status).toBe(403);
    expect((await post('/device/ping', PING, {})).status).toBe(403);
  });

  it('accepts pings with the key and tells the board how often to ping', async () => {
    const res = await post('/device/ping', PING, { 'x-device-key': 'device-secret' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, result: 'initialized', interval_ms: 10_000 });
    // Скоро відключення за графіком — підказка для лампи
    await ctx.db.prepare('UPDATE state SET next_outage_start = ? WHERE id = 1').bind(T0 + 20 * MIN).run();
    const soon = await post('/device/ping', { ...PING, seq: 2 }, { 'x-device-key': 'device-secret' });
    expect(await soon.json()).toEqual({
      ok: true,
      result: 'unchanged',
      interval_ms: 10_000,
      outage_at: (T0 + 20 * MIN) / 1000,
      outage_in_min: 20,
    });
    expect(await getState(ctx.db)).toMatchObject({ mode: 'on', mode_since: T0 - 3000, device_boot_id: '1a2b3c4d', device_fw: '1.1.1' });
    expect((await post('/device/ping', { uptime_ms: 1 }, { 'x-device-key': 'device-secret' })).status).toBe(400);
  });

  it('no longer has the phone routes', async () => {
    expect((await post('/device/event', { charging: true }, { 'x-device-key': 'device-secret' })).status).toBe(404);
    expect((await post('/device/heartbeat', { charging: true }, { 'x-device-key': 'device-secret' })).status).toBe(404);
  });

  it('rejects telegram updates without the webhook secret', async () => {
    const update = privateMessage(OWNER, '/status');
    expect((await post('/telegram', update, {})).status).toBe(403);
    expect(ctx.calls).toEqual([]);
    expect((await post('/telegram', update, { 'x-telegram-bot-api-secret-token': 'webhook-secret' })).status).toBe(
      200,
    );
    expect(ctx.dm()).toHaveLength(1);
  });

  it('configures the webhook via /admin/setup', async () => {
    expect((await post('/admin/setup', {}, {})).status).toBe(403);
    const res = await post('/admin/setup', {}, { authorization: 'Bearer webhook-secret' });
    expect(res.status).toBe(200);
    expect(ctx.calls.find((c) => c.method === 'setWebhook')?.params).toMatchObject({
      url: 'https://power-health.example.workers.dev/telegram',
      secret_token: 'webhook-secret',
    });
    expect(ctx.calls.find((c) => c.method === 'setMyCommands')?.params.scope).toEqual({
      type: 'chat',
      chat_id: String(OWNER.id),
    });
  });
});
