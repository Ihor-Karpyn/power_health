-- Що бот востаннє написав у канал про графік: {"YYYY-MM-DD": [{start, end}, ...]} — щоб повідомити, коли він змінився
ALTER TABLE state ADD COLUMN sched_sent TEXT;
-- Чи були аварійні відключення під час останньої перевірки (NULL — ще не дивились): повідомляємо про зміну
ALTER TABLE state ADD COLUMN sched_emergency INTEGER;
