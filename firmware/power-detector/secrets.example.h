// Скопіюй у secrets.h (він у .gitignore) і заповни. Репозиторій публічний — справжні значення не комітити.
#pragma once

#define WIFI_SSID "назва-мережі"
#define WIFI_PASSWORD "пароль"
// Без слеша в кінці
#define SERVER_URL "https://power-health.<акаунт>.workers.dev"
// Те саме, що DEVICE_SECRET у секретах Cloudflare
#define DEVICE_KEY "..."
// Пароль для прошивки по Wi-Fi (ArduinoOTA); flash.sh бере його звідси
#define OTA_PASSWORD "..."
