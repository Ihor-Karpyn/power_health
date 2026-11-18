-- Детектор — плата ESP32 замість телефона: ping з id завантаження і uptime, тиша = світла немає.
-- Колонки телефона (phone_charging, phone_ts, battery) лишаються в таблиці, але більше не використовуються.
ALTER TABLE state ADD COLUMN device_boot_id TEXT;
ALTER TABLE state ADD COLUMN device_boot_ts INTEGER;   -- ms, момент увімкнення плати (= появи живлення)
ALTER TABLE state ADD COLUMN device_reset TEXT;        -- причина перезапуску: poweron, software, watchdog…
ALTER TABLE state ADD COLUMN device_rssi INTEGER;      -- dBm
ALTER TABLE state ADD COLUMN device_fw TEXT;
-- detector_offline тепер означає «тишу від плати вже помітили»; прапорець від телефона скидаємо
UPDATE state SET detector_offline = 0 WHERE id = 1;
