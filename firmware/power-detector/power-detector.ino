// Детектор світла на ESP32-C3 DevKitM-1.
//
// Плата живиться від звичайної розетки: є світло — вона працює й щокілька секунд шле ping на сервер;
// світла немає — вона вимкнена, і сервер бачить тишу. Роутер на ДБЖ, тож тиша означає саме відключення.
//
// Годинника ESP не знає (і не потребує): у ping іде uptime, а сервер рахує момент увімкнення як
// «час отримання − uptime» — це і є момент, коли з'явилось світло, навіть якщо Wi-Fi піднявся пізніше.
// Якщо пропадав лише інтернет, після повернення uptime продовжує рости, і сервер бачить, що плата
// не вимикалась (той самий boot_id), — тоді хибне «світло зникло» скасовується.
//
// Тому плата НІКОЛИ не перезавантажує себе сама через проблеми з мережею: перезапуск обнулив би uptime.
// Від зависання — апаратний watchdog; причину перезапуску (reset) сервер теж отримує.
//
// Прошивка по Wi-Fi (ArduinoOTA) з Mac у тій самій мережі: ./flash.sh (див. там). Нова прошивка вважається
// робочою лише після першої успішної відповіді сервера; якщо за OTA_VERIFY_MS цього не сталося або вона
// впала/зависла раніше — завантажувач повертає попередню. Тож невдала прошивка не вимагає кабелю.
//
// Якщо в secrets.h задано LAMP_HOST, плата ще й подає сигнали на лампу WLED (див. lamp.h).

#include <ArduinoOTA.h>
#include <HTTPClient.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <esp_ota_ops.h>
#include <esp_random.h>
#include <esp_system.h>
#include <esp_task_wdt.h>
#include <esp_timer.h>

#include "root_ca.h"
#include "secrets.h"
#ifdef LAMP_HOST
#include "lamp.h"
#endif

#define FW_VERSION "1.2.0"
#define HOSTNAME "power-detector"  // у мережі: power-detector.local

// Сервер може змінити інтервал у відповіді ({"interval_ms": ...}) — без перепрошивки
static uint32_t pingEveryMs = 10000;
static const uint32_t MIN_PING_MS = 3000;
static const uint32_t MAX_PING_MS = 120000;
static const uint32_t HTTP_TIMEOUT_MS = 8000;
// Wi-Fi не підключився за стільки — перезапускаємо лише Wi-Fi, не плату
static const uint32_t WIFI_RETRY_MS = 30000;
// Цикл завис довше — апаратний перезапуск (reset = "watchdog")
static const uint32_t WDT_TIMEOUT_MS = 90000;
// Скільки чекати першої відповіді сервера після оновлення, перш ніж повернути попередню прошивку
static const uint32_t OTA_VERIFY_MS = 5 * 60000;

// Вбудований RGB-світлодіод WS2812 на DevKitM-1. Коротке тьмяне блимання, щоб не світити вночі
static const uint8_t LED_PIN = 8;
static const uint8_t LED_LEVEL = 6;

static uint32_t bootId;
static uint32_t seq = 0;
static uint32_t lastPingAt = 0;
static bool pinged = false;
static uint32_t wifiStartedAt = 0;
static WiFiClientSecure tls;
static bool otaStarted = false;
static bool pendingVerify = false;

// Не підтверджувати нову прошивку одразу при старті (як робить Arduino за замовчуванням) — лише коли
// вона довела, що працює: підключилась до Wi-Fi і отримала відповідь сервера
bool verifyRollbackLater() { return true; }

static void confirmFirmware() {
  if (!pendingVerify) return;
  pendingVerify = false;
  esp_ota_mark_app_valid_cancel_rollback();
  Serial.println("firmware confirmed");
}

static uint64_t uptimeMs() { return esp_timer_get_time() / 1000; }

static void led(uint8_t r, uint8_t g, uint8_t b) { rgbLedWrite(LED_PIN, r, g, b); }

static void flash(uint8_t r, uint8_t g, uint8_t b) {
  led(r, g, b);
  delay(40);
  led(0, 0, 0);
}

static const char *resetReason() {
  switch (esp_reset_reason()) {
    case ESP_RST_POWERON: return "poweron";
    case ESP_RST_BROWNOUT: return "brownout";
    case ESP_RST_SW: return "software";
    case ESP_RST_PANIC: return "panic";
    case ESP_RST_INT_WDT:
    case ESP_RST_TASK_WDT:
    case ESP_RST_WDT: return "watchdog";
    case ESP_RST_EXT: return "external";
    case ESP_RST_DEEPSLEEP: return "deepsleep";
    default: return "unknown";
  }
}

static void startWifi() {
  Serial.printf("Wi-Fi: connecting to %s\n", WIFI_SSID);
  WiFi.disconnect();
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  wifiStartedAt = millis();
}

/** Число з JSON-відповіді за ключем — без бібліотеки JSON, відповідь крихітна */
static long jsonNumber(const String &body, const char *key) {
  String needle = String("\"") + key + "\":";
  int at = body.indexOf(needle);
  if (at < 0) return -1;
  return body.substring(at + needle.length()).toInt();
}

/** Ping на сервер: HTTP-код (≤ 0 — помилка мережі), тіло відповіді — у reply */
static int ping(String &reply) {
  seq++;
  char body[200];
  snprintf(body, sizeof(body),
           "{\"boot_id\":\"%08lx\",\"uptime_ms\":%llu,\"seq\":%lu,\"reset\":\"%s\",\"rssi\":%d,\"fw\":\"%s\"}",
           (unsigned long)bootId, (unsigned long long)uptimeMs(), (unsigned long)seq, resetReason(), WiFi.RSSI(),
           FW_VERSION);

  HTTPClient http;
  http.setTimeout(HTTP_TIMEOUT_MS);
  http.setConnectTimeout(HTTP_TIMEOUT_MS);
  http.setReuse(true);  // тримати TLS-з'єднання між ping'ами: рукостискання на C3 — ~1 с
  if (!http.begin(tls, SERVER_URL "/device/ping")) {
    Serial.println("ping: bad SERVER_URL");
    flash(LED_LEVEL, 0, 0);
    return -1;
  }
  http.addHeader("Content-Type", "application/json");
  http.addHeader("X-Device-Key", DEVICE_KEY);
  int code = http.POST((uint8_t *)body, strlen(body));
  reply = code > 0 ? http.getString() : String();
  http.end();
  // Будь-яка HTTP-відповідь означає, що Wi-Fi, TLS і сервер досяжні — прошивка робоча
  if (code > 0) confirmFirmware();

  if (code == 200) {
    long interval = jsonNumber(reply, "interval_ms");
    if (interval >= (long)MIN_PING_MS && interval <= (long)MAX_PING_MS) pingEveryMs = interval;
    Serial.printf("ping #%lu ok: %s\n", (unsigned long)seq, reply.c_str());
    flash(0, LED_LEVEL, 0);
  } else {
    Serial.printf("ping #%lu failed: %d %s %s\n", (unsigned long)seq, code,
                  code < 0 ? HTTPClient::errorToString(code).c_str() : "", reply.c_str());
    flash(LED_LEVEL, 0, 0);
  }
  return code;
}

static void startOta() {
  ArduinoOTA.setHostname(HOSTNAME);
  ArduinoOTA.setPassword(OTA_PASSWORD);
  // Тут плата не може відповідати на ping: якщо прошивка велика, а мережа повільна, сервер побачить кілька
  // секунд тиші; перезапуск після оновлення має reset = "software", тож світло не «зникне»
  ArduinoOTA.onStart([]() {
    Serial.println("OTA: start");
    led(LED_LEVEL, 0, LED_LEVEL);
  });
  ArduinoOTA.onProgress([](unsigned int done, unsigned int total) {
    esp_task_wdt_reset();  // завантаження блокує loop() — не дати watchdog'у перезапустити плату
    static unsigned int lastPct = 101;
    unsigned int pct = total ? done * 100 / total : 0;
    if (pct / 10 != lastPct / 10) Serial.printf("OTA: %u%%\n", pct);
    lastPct = pct;
  });
  ArduinoOTA.onEnd([]() {
    Serial.println("OTA: done, rebooting");
    led(0, 0, 0);
  });
  ArduinoOTA.onError([](ota_error_t err) {
    Serial.printf("OTA: error %u\n", err);
    flash(LED_LEVEL, 0, 0);
  });
  ArduinoOTA.begin();
  otaStarted = true;
  Serial.printf("OTA: ready at %s.local (%s)\n", HOSTNAME, WiFi.localIP().toString().c_str());
}

void setup() {
  Serial.begin(115200);
  led(0, 0, 0);
  bootId = esp_random();
  Serial.printf("\npower-detector %s, boot %08lx, reset: %s\n", FW_VERSION, (unsigned long)bootId, resetReason());

  esp_task_wdt_config_t wdt = {.timeout_ms = WDT_TIMEOUT_MS, .idle_core_mask = 0, .trigger_panic = true};
  if (esp_task_wdt_reconfigure(&wdt) != ESP_OK) esp_task_wdt_init(&wdt);
  esp_task_wdt_add(NULL);

  esp_ota_img_states_t state;
  if (esp_ota_get_state_partition(esp_ota_get_running_partition(), &state) == ESP_OK &&
      state == ESP_OTA_IMG_PENDING_VERIFY) {
    pendingVerify = true;
    Serial.println("new firmware: waiting for the first server reply to confirm it");
  }

  tls.setCACert(ROOT_CA);
  // За замовчуванням 120 с — довше за watchdog; зависле рукостискання не має перезапускати плату
  tls.setHandshakeTimeout(15);
  WiFi.mode(WIFI_STA);
  WiFi.setHostname(HOSTNAME);
  WiFi.persistent(false);
  WiFi.setAutoReconnect(true);
  startWifi();
#ifdef LAMP_HOST
  // Плата живиться від розетки: ввімкнулась «з нуля» — отже, з'явилось світло
  esp_reset_reason_t why = esp_reset_reason();
  lamp::begin(why == ESP_RST_POWERON || why == ESP_RST_BROWNOUT);
#endif
}

void loop() {
  esp_task_wdt_reset();

  if (pendingVerify && millis() > OTA_VERIFY_MS) {
    Serial.println("new firmware never reached the server: rolling back");
    esp_ota_mark_app_invalid_rollback_and_reboot();
  }

  if (WiFi.status() != WL_CONNECTED) {
    if (millis() - wifiStartedAt > WIFI_RETRY_MS) startWifi();
    // Синє блимання раз на ~2 с — немає Wi-Fi
    static uint32_t blinkAt = 0;
    if (millis() - blinkAt > 2000) {
      blinkAt = millis();
      flash(0, 0, LED_LEVEL);
    }
    delay(100);
    return;
  }

  if (!otaStarted) startOta();  // заодно запускає mDNS — ним шукаємо лампу (wled.local)
  ArduinoOTA.handle();
#ifdef LAMP_HOST
  lamp::tick();
#endif

  // Перший ping — одразу після підключення: сервер дізнається про світло якнайшвидше
  if (!pinged || millis() - lastPingAt >= pingEveryMs) {
    pinged = true;
    lastPingAt = millis();
    String reply;
    int code = ping(reply);
#ifdef LAMP_HOST
    lamp::afterPing(code, reply);
#endif
  }
  delay(50);
}
