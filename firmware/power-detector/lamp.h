// Сигнали на лампі WLED у тій самій мережі (LAMP_HOST у secrets.h; без нього модуль вимкнений).
//
// Квартира під час відключень живиться від станції, тож лампа не гасне разом зі світлом — про події їй
// каже плата (вона в звичайній розетці). Сервер у Cloudflare до лампи не дістає, а плата — так.
//
//   світло з'явилось (плата ввімкнулась: reset poweron/brownout) — «Заряд» 1 хв, потім попередній стан;
//   зник зв'язок із сервером (Wi-Fi є, 3 ping поспіль невдалі)    — «Пошук сигналу», лишається;
//   зв'язок повернувся                                            — «Плавні лінії зверху», лишаються;
//   за ≤ 30 хв відключення за графіком (outage_at у відповіді)     — український прапор, лишається.
//
// «Лишається» — доки власник сам не змінить режим лампи. Вимкнену лампу сигнали не вмикають.
// Ефекти підбирали на сторінці-конструкторі; WLED 0.13 (ESP8266), JSON API /json/state.
#pragma once

#include <ESPmDNS.h>
#include <HTTPClient.h>
#include <Preferences.h>
#include <WiFi.h>

namespace lamp {

static const uint32_t TIMEOUT_MS = 1500;
static const int LOST_AFTER_FAILS = 3;     // ping кожні 10 с → ~30 с без зв'язку
static const uint32_t CHARGE_MS = 60000;   // «Заряд» після появи світла
static const uint32_t CHARGE_TRY_MS = 3 * 60000;  // скільки від старту плати пробувати достукатись до лампи
static const int MAX_SEGMENTS = 16;        // WLED 0.13: leds.maxseg

// «Заряд»: шкала за 4 с → повна 1 с → вдих-видих → згасання → знову (як на сторінці-конструкторі)
static const uint32_t FILL_MS = 4000, FULL_MS = 1000, BREATH_MS = 1200, FADE_MS = 1500, GAP_MS = 800;
static const uint32_t CYCLE_MS = FILL_MS + FULL_MS + 2 * BREATH_MS + FADE_MS + GAP_MS;
static const int FILL_STEPS = 20, STEPS_PER_CYCLE = FILL_STEPS + 5;

// Кольори сигналів: за першим кольором сегмента 0 впізнаємо «свій» стан лампи
#define C_SCAN "255,110,0"
#define C_LINK "0,190,255"
#define C_FLAG "0,70,200"
#define C_CHARGE "0,255,60"
static const char *const OURS[] = {"[[" C_SCAN "],", "[[" C_LINK "],", "[[" C_FLAG "],", "[[" C_CHARGE "],"};

static Preferences prefs;
static IPAddress ip;
static bool resolved = false;
static int leds = 0;
static int fails = 0;
static bool linkLost = false;
static bool chargePending = false;
static bool chargeActive = false;
static uint32_t chargeStart = 0;
static int chargeNext = 0;
static String chargeRestore;
static uint32_t warnedOutage = 0;

static long number(const String &body, const char *key) {
  String needle = String("\"") + key + "\":";
  int at = body.indexOf(needle);
  return at < 0 ? -1 : body.substring(at + needle.length()).toInt();
}

static bool resolve() {
  String host = LAMP_HOST;
  IPAddress found;
  if (host.endsWith(".local")) {
    found = MDNS.queryHost(host.substring(0, host.length() - 6), 2000);
    if ((uint32_t)found == 0) return false;
  } else if (!found.fromString(host) && !WiFi.hostByName(host.c_str(), found)) {
    return false;
  }
  ip = found;
  resolved = true;
  Serial.printf("lamp: %s = %s\n", LAMP_HOST, ip.toString().c_str());
  return true;
}

/** GET (body порожній) або POST JSON до лампи; HTTP-код або -1 */
static int request(const char *path, const String &body, String *reply = nullptr) {
  if (!resolved && !resolve()) {
    Serial.println("lamp: not found");
    return -1;
  }
  WiFiClient client;
  HTTPClient http;
  http.setTimeout(TIMEOUT_MS);
  http.setConnectTimeout(TIMEOUT_MS);
  if (!http.begin(client, String("http://") + ip.toString() + path)) return -1;
  int code;
  if (body.length()) {
    http.addHeader("Content-Type", "application/json");
    code = http.POST(body);
  } else {
    code = http.GET();
  }
  if (reply && code == 200) *reply = http.getString();
  http.end();
  if (code <= 0) resolved = false;  // адреса лампи могла змінитись (DHCP) — наступного разу шукаємо знову
  return code;
}

static bool post(const String &body) { return request("/json/state", body) == 200; }

static bool ensureLeds() {
  if (leds > 0) return true;
  String info;
  if (request("/json/info", "", &info) != 200) return false;
  long n = number(info, "count");  // перше "count" — leds.count
  if (n <= 0 || n > 2000) return false;
  leds = n;
  return true;
}

// ---------- JSON сигналів ----------

static String seg(int id, int start, int stop, int fx, int sx, int ix, bool rev, const char *c0, const char *c1) {
  char b[280];
  snprintf(b, sizeof(b),
           "{\"id\":%d,\"start\":%d,\"stop\":%d,\"grp\":1,\"spc\":0,\"of\":0,\"on\":true,\"frz\":false,\"bri\":255,"
           "\"rev\":%s,\"mi\":false,\"pal\":0,\"fx\":%d,\"sx\":%d,\"ix\":%d,\"col\":[[%s],[%s],[0,0,0]]}",
           id, start, stop, rev ? "true" : "false", fx, sx, ix, c0, c1);
  return b;
}

/** Видалити сегменти від first і далі — щоб не лишилось частин попереднього режиму */
static String clearFrom(int first) {
  String s;
  for (int id = first; id < MAX_SEGMENTS; id++) s += ",{\"id\":" + String(id) + ",\"stop\":0}";
  return s;
}

static String whole(int fx, int sx, int ix, bool rev, const char *c0, const char *c1) {
  return seg(0, 0, leds, fx, sx, ix, rev, c0, c1) + clearFrom(1);
}

static String stateBody(const String &segs, int transition = 7) {
  return "{\"on\":true,\"bri\":255,\"transition\":" + String(transition) + ",\"seg\":[" + segs + "]}";
}

enum Signal { SCAN, LINK_OK, FLAG };

static String signalBody(Signal s) {
  switch (s) {
    case SCAN:  // «Пошук сигналу»: бурштинова точка туди-сюди (Scanner)
      return stateBody(whole(40, 110, 160, false, C_SCAN, "0,0,0"));
    case LINK_OK:  // «Плавні лінії зверху»: бірюза пливе вниз по синьому (Running, rev — світлодіод 0 внизу)
      return stateBody(whole(15, 40, 16, true, C_LINK, "0,35,130"));
    case FLAG: {  // Прапор: дві половини з хвилями (Running), синя внизу
      int h = (leds + 1) / 2;
      return stateBody(seg(0, 0, h, 15, 90, 120, false, C_FLAG, "0,10,50") + "," +
                       seg(1, h, leds, 15, 90, 120, false, "255,190,0", "60,35,0") + clearFrom(2));
    }
  }
  return "";
}

// ---------- Стан лампи до сигналів ----------

static bool isOurs(const String &st) {
  for (const char *fp : OURS)
    if (st.indexOf(fp) >= 0) return true;
  return false;
}

static bool snapshot(String &st) { return request("/json/state", "", &st) == 200 && st.startsWith("{\"on\":"); }

static bool isOff(const String &st) { return st.startsWith("{\"on\":false"); }

/**
 * Режим власника (не наш сигнал) — у флеш: якщо світло зникне з прапором на лампі, після «Заряду»
 * плата (вже після перезапуску) поверне саме його, а не прапор.
 */
static void rememberUser(const String &st) {
  if (isOurs(st) || st.length() > 3900) return;
  if (prefs.getString("user", "") != st) prefs.putString("user", st);
}

static void removeKey(String &s, const char *key) {
  int a = s.indexOf(key);
  if (a < 0) return;
  int b = s.indexOf(',', a);
  if (b > a) s.remove(a, b - a + 1);
}

/**
 * Тіло для повернення стану з відповіді GET /json/state. Без "ps"/"pl" — інакше WLED перезапустив би
 * пресет чи плейлист замість збереженого стану; зайві сегменти видаляємо ("seg" у WLED — останній ключ).
 */
static String restoreBody(String st) {
  removeKey(st, "\"ps\":");
  removeKey(st, "\"pl\":");
  int segs = 0;
  for (int at = st.indexOf("\"start\":"); at >= 0; at = st.indexOf("\"start\":", at + 1)) segs++;
  int end = st.lastIndexOf("]}");
  if (end < 0) return "";
  return st.substring(0, end) + clearFrom(segs) + "]}";
}

// ---------- Сигнали ----------

static void cancelCharge() {
  if (chargeActive) Serial.println("lamp: charge show cancelled");
  chargeActive = false;
}

/** Сигнал, що лишається на лампі, доки власник сам не змінить режим */
static bool show(Signal s, const char *why) {
  cancelCharge();
  String st;
  if (!snapshot(st) || !ensureLeds()) {
    Serial.printf("lamp: unreachable, no \"%s\"\n", why);
    return false;
  }
  if (isOff(st)) {
    Serial.printf("lamp: off, no \"%s\"\n", why);
    return false;
  }
  rememberUser(st);
  bool ok = post(signalBody(s));
  Serial.printf("lamp: %s → %s\n", why, ok ? "ok" : "failed");
  return ok;
}

/**
 * Крок i «Заряду»: момент від початку (мс) і тіло запиту; false — кроку немає. Кожен крок задає абсолютні
 * значення (яскравість, %), тож пропущені через затримку мережі кроки не ламають наступних.
 */
static bool chargeStep(int i, uint32_t &at, String &body) {
  int cycle = i / STEPS_PER_CYCLE, j = i % STEPS_PER_CYCLE;
  uint32_t t0 = cycle * CYCLE_MS;
  if (j < 2) {
    if (cycle == 0) return false;
    if (j == 0) {  // лампа щойно згасла: шкалу спорожнюємо миттєво (sx 255 — без анімації)
      at = t0 - GAP_MS;
      body = "{\"seg\":[{\"id\":0,\"ix\":0,\"sx\":255}]}";
    } else {
      at = t0 - 300;
      body = "{\"transition\":0,\"bri\":255,\"seg\":[{\"id\":0,\"sx\":0}]}";
    }
    return true;
  }
  if (j < 2 + FILL_STEPS) {  // Percent сам заповнює за ~2 с — тому піднімаємо відсоток кроками
    int k = j - 1;
    at = t0 + FILL_MS * k / FILL_STEPS;
    body = "{\"transition\":0,\"bri\":255,\"seg\":[{\"id\":0,\"sx\":0,\"ix\":" + String(100 * k / FILL_STEPS) + "}]}";
    return true;
  }
  // Вдих-видих і згасання — плавна зміна яскравості самою лампою (transition — десяті секунди).
  // Гасимо до 1, а не 0: 0 у WLED вимикає лампу.
  uint32_t t = t0 + FILL_MS + FULL_MS;
  if (j == 2 + FILL_STEPS) {
    at = t;
    body = "{\"transition\":" + String(BREATH_MS / 100) + ",\"bri\":70}";
  } else if (j == 3 + FILL_STEPS) {
    at = t + BREATH_MS;
    body = "{\"transition\":" + String(BREATH_MS / 100) + ",\"bri\":255}";
  } else {
    at = t + 2 * BREATH_MS;
    body = "{\"transition\":" + String(FADE_MS / 100) + ",\"bri\":1}";
  }
  return true;
}

/** true — готово (показ запущено або лампа вимкнена), false — лампа недоступна, спробувати пізніше */
static bool startCharge() {
  String st;
  if (!snapshot(st) || !ensureLeds()) return false;
  if (isOff(st)) {
    Serial.println("lamp: off, no charge show");
    return true;
  }
  rememberUser(st);
  // На лампі наш сигнал (напр. прапор, що світив усе відключення) — повертаємо режим власника до нього
  String target = st;
  if (isOurs(st)) {
    String user = prefs.getString("user", "");
    if (user.length()) target = user;
  }
  chargeRestore = restoreBody(target);
  if (!post(stateBody(whole(98, 0, 0, false, C_CHARGE, "0,12,0"), 0))) return false;
  chargeActive = true;
  chargeStart = millis();
  chargeNext = 0;
  Serial.println("lamp: power is back → charge show");
  return true;
}

static void chargeTick() {
  if (!chargeActive) return;
  uint32_t elapsed = millis() - chargeStart;
  if (elapsed >= CHARGE_MS) {
    chargeActive = false;
    bool ok = chargeRestore.length() && post(chargeRestore);
    Serial.printf("lamp: charge show done, restore %s\n", ok ? "ok" : "failed");
    return;
  }
  // Лише останній крок, чий час настав: запізнілі (поки плата чекала на сервер) не наздоганяємо
  String due, body;
  uint32_t at;
  for (;; chargeNext++) {
    if (!chargeStep(chargeNext, at, body)) continue;
    if (at > elapsed) break;
    due = body;
  }
  if (due.length()) post(due);
}

// ---------- Виклики з основного циклу ----------

void begin(bool powerReturned) {
  prefs.begin("lamp", false);
  warnedOutage = prefs.getULong("warned", 0);
  chargePending = powerReturned;
}

/** Після кожного ping: code — HTTP-код (≤ 0 — мережа), reply — тіло відповіді сервера */
void afterPing(int code, const String &reply) {
  bool signalled = false;
  if (code <= 0 || code >= 500) {
    if (++fails >= LOST_AFTER_FAILS && !linkLost) {
      linkLost = true;
      signalled = show(SCAN, "no link to the server");
    }
  } else if (code == 200) {
    fails = 0;
    if (linkLost) {
      linkLost = false;
      signalled = show(LINK_OK, "link is back");
    }
    long outageAt = number(reply, "outage_at");
    if (outageAt > 0 && (uint32_t)outageAt != warnedOutage) {
      warnedOutage = outageAt;  // про кожне відключення — один раз, навіть якщо прапор вимкнули
      prefs.putULong("warned", warnedOutage);
      signalled = show(FLAG, "outage soon") || signalled;
    }
  }
  if (!chargePending) return;
  if (signalled || linkLost || millis() > CHARGE_TRY_MS) {
    chargePending = false;  // новіша подія важливіша за «Заряд»
  } else if (startCharge()) {
    chargePending = false;
  }
}

void tick() { chargeTick(); }

}  // namespace lamp
