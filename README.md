# Status — внешний мониторинг доступности инфраструктуры

Автономный сервис внешнего HTTP-мониторинга на бесплатном тарифе **Cloudflare Workers Free** с хранением истории в **Cloudflare D1**, запуском по расписанию через **Cron Triggers** и уведомлениями в **Telegram**.

Сервис полностью независим от отслеживаемой инфраструктуры и не требует отдельного сервера или контейнеров.

---

## Основные возможности

- Минутные проверки `GET` указанного health-эндпоинта (таймаут 10 секунд, без кеширования, без автоматического следования перенаправлениям).
- Строгий критерий доступности: `HTTP 200` и точное тело ответа `OK`.
- Подтверждение сбоя после **3 последовательных ошибок** (время начала сбоя фиксируется по первой ошибке).
- Подтверждение восстановления после **2 последовательных успешных проверок** (время восстановления фиксируется по первой успешной проверке).
- Защита от параллельных запусков и дублирования минутных событий через атомарную блокировку в D1 (`lock_owner` + `lock_until` + `last_scheduled_minute`).
- Учёт пропущенных проверок планировщика: серии ошибок/успехов не склеиваются через пропуск, а открытый инцидент не закрывается автоматически.
- Надёжная очередь уведомлений в D1 с арендой (`attempt_id`, `sending_expires_at`), восстановлением зависших записей, экспоненциальным backoff, поддержкой `HTTP 429 retry_after` и сохранением порядка `outage` → `recovery`.
- Персональный Telegram-бот: доступ только для владельца (`ALLOWED_TELEGRAM_USER_ID`) в приватном чате, проверка `X-Telegram-Bot-Api-Secret-Token`, дедупликация и повторная доставка ответов `telegram_updates`.
- Автоматическая очистка устаревших записей старше 365 дней (незавершённые инциденты и недоставленные уведомления сохраняются).

---

## Архитектура

```mermaid
flowchart LR
    Cron["Cloudflare Cron Trigger (* * * * *)"] --> Worker["Cloudflare Worker (src/index.ts)"]
    TG["Telegram Bot API (Webhook)"] -->|POST /telegram/webhook| Worker
    Worker -->|"GET (10s timeout, no-cache)"| Target["Целевой Health Endpoint"]
    Worker -->|"Атомарный db.batch()"| D1[("Cloudflare D1 (status-db)")]
    Worker -->|"Очередь уведомлений / ответы"| TG
```

---

## Используемые технологии

- **TypeScript** (`strict: true`)
- **Cloudflare Workers Free**
- **Cloudflare D1** (SQLite)
- **Cloudflare Cron Triggers**
- **Telegram Bot API**
- **Wrangler CLI**
- **Vitest** + `node:sqlite` (модульные и интеграционные тесты)

---

## Принцип мониторинга и порядок плановых операций

Планировщик (`scheduled`) выполняет 5 независимых этапов с изолированной обработкой ошибок (`try / catch`), чтобы сбой вспомогательных операций не останавливал мониторинг:

1. **Проверка доступности (`runMonitoringCycle`)**: атомарный захват блокировки (`lock_owner`, `lock_until`, `last_scheduled_minute`), `GET`-запрос к `MONITOR_URL` (без кеша, `redirect: 'manual'`), подтверждение сбоя (3 ошибки подряд) или восстановления (2 успеха подряд), атомарная запись в `checks`, `hourly_stats`, `incidents` и `notification_queue`.
2. **Доставка уведомлений (`processNotificationQueue`)**: отправка ожидающих и повторных уведомлений с арендой `attempt_id` и учётом `retry_after`.
3. **Повтор ответов на команды (`retryPendingTelegramReplies`)**: восстановление и повторная отправка незавершённых ответов `telegram_updates`.
4. **Восстановление исторических агрегатов (`recomputeHourlyStatsBatch`)**: порционный пересчёт (`12` часов за запуск) с блокировкой `backfill_lock_owner` и оптимистичной проверкой `revision` + отсутствия более новых проверок.
5. **Очистка устаревших данных (`runScheduledCleanupIfDue`)**: удаление записей старше 365 дней раз в 6 часов.

При пропуске проверок (> 90 секунд) незавершённые счётчики `pending_down` / `pending_up` сбрасываются, а открытый инцидент остаётся открытым.

---

## Примеры Telegram-уведомлений

### Недоступность

```text
🔴 Домашняя инфраструктура недоступна

Адрес: example.com

Начало сбоя: 11.12.2026 20:45:00

Причина: таймаут соединения.
```

### Восстановление

```text
🟢 Домашняя инфраструктура восстановлена

Начало сбоя: 11.12.2026 20:45:00

Восстановление: 11.12.2026 20:52:00

Продолжительность простоя: 7 минут.
```

---

## Команды бота

- `/status` — текущее состояние инфраструктуры, последний HTTP-код, время ответа, время последней проверки, время работы без сбоев или длительность текущего сбоя (отдельно отображает ожидание подтверждения и отсутствие актуальных проверок).
- `/uptime` — доступность за `24 часа`, `7 дней`, `30 дней`, `365 дней` с точностью до `0.01%`, раздельным выводом доступности, полноты наблюдений по времени и количества проверок (`Проверки: X из Y`) через единый **Uptime Engine** (`src/uptime.ts`):
  - **Модель состояний**: каждый интервал относится строго к одной категории — `available` (доступность), `unavailable` (подтверждённая недоступность) или `unknown` (отсутствие достаточных наблюдений). Для любого завершённого периода выполняется `available_ms + unavailable_ms + unknown_ms = period_ms`.
  - **Правила классификации**: между двумя последовательными проверками (`≤ 90` сек) учитывается фактическая продолжительность интервала в миллисекундах; первая проверка и интервалы после пропуска (`> 90` сек) не получают фиктивных 60 секунд и классифицируются как `unknown` (включая пропуски внутри инцидента). Одиночные ошибки (1–2 подряд) не считаются подтверждённым простоем; при подтверждении сбоя (3 ошибки подряд) или восстановления (2 успеха подряд) затронутые часовые агрегаты пересчитываются атомарно. При инкрементальном обновлении исторического агрегата с `engine_version = 0` его версия не повышается до `1` без полного пересчёта.
  - **Формулы**:
    - `Uptime = available_ms / (available_ms + unavailable_ms) × 100` (при отсутствии известных наблюдений Uptime не определён).
    - `Coverage = (available_ms + unavailable_ms) / period_ms × 100`.
  - **Временные границы**: во всех расчётах, агрегатах, подсчёте проверок и очистке истории используются полуоткрытые интервалы `[rangeStart, rangeEnd)` — проверка на конечной границе относится к следующему интервалу и никогда не учитывается дважды.
  - **Защита конкурентного восстановления**: пересчёт `recomputeHourlyStatsBatch` проверяет `backfill_lock_owner`, актуальный срок действия блокировки `backfill_lock_until` на момент записи, `revision` агрегата и отсутствие более новых проверок в `checks`.
  - **Только чтение в `/uptime`**: команда `/uptime` является строго операцией чтения и никогда не изменяет D1 (если фоновый пересчёт ещё не завершён, выводится сообщение о временной недоступности статистики).
  - **Ограничение точности**: периодический мониторинг оценивает состояние по дискретным проверкам раз в 60 секунд и не является непрерывным наблюдением между точками замера.
- `/history` — последние 10 подтверждённых сбоев (текущий незавершённый сбой выводится первым).
- `/help` (и `/start` для владельца) — справка по командам и параметрам мониторинга.

---

## Требования к окружению

- Node.js `>= 22` (для локального запуска тестов требуется встроенный модуль `node:sqlite`)
- npm
- Аккаунт Cloudflare (тариф **Free**) и авторизованный Wrangler CLI (`npx wrangler login`)
- Токен Telegram-бота от `@BotFather`
- Ваш числовой Telegram User ID (например, через `@userinfobot`)

---

## Структура проекта

```text
.
├── migrations/
│   ├── 0001_init.sql                # Начальная схема D1
│   ├── 0002_reliability.sql         # Блокировки, аренда очереди и ретраи команд
│   ├── 0003_m12_reliability.sql     # Блокировки telegram_updates и индекс инцидентов
│   ├── 0004_m13_uptime.sql          # Продолжительность состояний в hourly_stats
│   ├── 0005_m14_uptime_engine.sql   # Версионирование агрегатов Uptime Engine
│   └── 0006_m15_aggregate_guards.sql # Ревизии hourly_stats и блокировка backfill
├── src/
│   ├── checker.ts                   # HTTP-проверка health endpoint
│   ├── commands.ts                  # /status, /uptime, /history, /help
│   ├── index.ts                     # Точка входа Worker (fetch + 5-этапный scheduled)
│   ├── monitor.ts                   # Конечный автомат, блокировки, очистка истории
│   ├── notifications.ts             # Очередь уведомлений и Telegram Bot API
│   ├── telegram.ts                  # Webhook, авторизация, дедупликация и ретраи
│   ├── time.ts                      # Форматирование дат и длительности
│   ├── types.ts                     # TypeScript-типы
│   └── uptime.ts                    # Единый Uptime Engine (интервалы, агрегаты, пересчёт)
├── test/
│   ├── d1.integration.test.ts       # Интеграционные тесты на локальном Cloudflare D1 (workerd)
│   ├── m15.regression.test.ts       # Регрессионные тесты изоляции, конкурентности и границ
│   ├── m16.acceptance.test.ts       # Приёмочные тесты M1.6, эталон и бенчмарк 365д
│   ├── m16_1.verification.test.ts   # Верификация V01-V13, блокировок F30 и 365д (F32.2)
│   ├── mockD1.ts                    # Транзакционный тестовый адаптер на node:sqlite
│   ├── monitor.test.ts              # Модульные и интеграционные тесты
│   ├── regression.test.ts           # Регрессионные тесты F16
│   └── uptime.m14.test.ts           # Тесты Uptime Engine, backfill и генеративные тесты
├── package.json
├── tsconfig.json
├── wrangler.example.toml       # Шаблон конфигурации Wrangler без секретов
└── .gitignore
```

---

## Развёртывание с нуля

### 1. Клонирование и установка зависимостей

```bash
git clone https://github.com/lybkov/status.git
cd status
npm install
```

### 2. Создание базы данных Cloudflare D1

```bash
npx wrangler login
npx wrangler d1 create status-db
```

Скопируйте полученный `database_id` и создайте рабочую конфигурацию:

```bash
cp wrangler.example.toml wrangler.toml
```

В `wrangler.toml` укажите свой `MONITOR_URL`, `MONITOR_HOST`, `TIMEZONE` и `database_id`. Файл `wrangler.toml` добавлен в `.gitignore` и не попадёт в Git.

### 3. Применение миграций D1

```bash
npx wrangler d1 migrations apply status-db --remote
```

### 4. Настройка секретов Worker

```bash
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put ALLOWED_TELEGRAM_USER_ID
openssl rand -hex 32 | npx wrangler secret put TELEGRAM_WEBHOOK_SECRET
```

*(Сохраните сгенерированный `TELEGRAM_WEBHOOK_SECRET` в переменную окружения на время шага 6, чтобы передать его в `setWebhook`.)*

### 5. Развёртывание Worker и Cron Triggers

Cron Trigger `* * * * *` уже описан в `wrangler.toml` в секции `[triggers]` и активируется при деплое:

```bash
npx wrangler deploy
```

### 6. Настройка Telegram Webhook и регистрация команд

Откройте созданного бота в Telegram и нажмите **Start** (`/start`), чтобы бот мог отправлять вам сообщения.

Зарегистрируйте webhook:

```bash
curl -X POST "https://api.telegram.org/bot<TELEGRAM_BOT_TOKEN>/setWebhook" \
  -H "Content-Type: application/json" \
  -d '{
    "url": "https://<ВАШ_WORKER>.workers.dev/telegram/webhook",
    "secret_token": "<TELEGRAM_WEBHOOK_SECRET>",
    "allowed_updates": ["message"]
  }'
```

Зарегистрируйте меню команд:

```bash
curl -X POST "https://api.telegram.org/bot<TELEGRAM_BOT_TOKEN>/setMyCommands" \
  -H "Content-Type: application/json" \
  -d '{
    "commands": [
      {"command": "status", "description": "Текущее состояние инфраструктуры"},
      {"command": "uptime", "description": "Доступность за 24ч, 7д, 30д, 365д"},
      {"command": "history", "description": "Последние 10 подтверждённых сбоев"},
      {"command": "help", "description": "Справка по командам и мониторингу"}
    ]
  }'
```

---

## Обновление существующего приложения

```bash
npm install
npm run typecheck
npm test
npx wrangler d1 export status-db --remote --output=backup.sql
npx wrangler d1 migrations apply status-db --remote
npx wrangler deploy
```

Действующие секреты (`TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET`, `ALLOWED_TELEGRAM_USER_ID`) и накопленная история в D1 сохраняются.

---

## Запуск тестов

```bash
npm run typecheck
npm test
npx vitest run test/m16_1.verification.test.ts -t "F32.2"
```

Набор тестов включает:
- Модульные и регрессионные тесты (`test/monitor.test.ts`, `test/regression.test.ts`) на транзакционном `node:sqlite`.
- Интеграционные тесты (`test/d1.integration.test.ts`) на официальном локальном окружении Cloudflare Workers и D1 (`wrangler getPlatformProxy` / `workerd`, `persist: false` с `wrangler.example.toml`).

Ограничения локального тестового окружения:
- Внешние HTTP-запросы к целевому эндпоинту и Telegram Bot API в тестах подменяются контролируемыми `fetch`-обработчиками.
- Локальный D1 работает в эфемерном режиме (`persist: false`) и не затрагивает удалённую базу `status-db`.

---

## Резервное копирование и восстановление D1

Экспорт удалённой базы:

```bash
npx wrangler d1 export status-db --remote --output=backup.sql
```

Восстановление из дампа:

```bash
npx wrangler d1 execute status-db --remote --file=backup.sql
```

---

## Диагностика типовых проблем

- **Проверка состояния webhook**:
  ```bash
  curl "https://api.telegram.org/bot<TELEGRAM_BOT_TOKEN>/getWebhookInfo"
  ```
- **Ошибки `chat not found` при отправке**: пользователь ещё не нажал `/start` в чате с ботом.
- **Ошибки `Temporary failure in name resolution` при `setWebhook`**: DNS нового поддомена `workers.dev` ещё не обновился на серверах Telegram; повторите запрос через несколько минут.
- **Просмотр логов Worker в реальном времени**:
  ```bash
  npx wrangler tail
  ```
- **Проверка записей в D1**:
  ```bash
  npx wrangler d1 execute status-db --remote --command "SELECT * FROM monitor_state;"
  ```

---

## Ограничения бесплатного тарифа Cloudflare

- **Workers Free**: 100 000 запросов/сутки, 10 мс CPU на вызов, 50 подзапросов на вызов, до 3 Cron Triggers (минимум 1 раз в минуту).
- **D1 Free**: 5 000 000 прочитанных строк/сутки, 100 000 записанных строк/сутки, 500 МБ на базу.
- При 1 440 проверках в сутки сервис потребляет ~1.5% лимита запросов Worker, ~7.2% лимита записей D1 и < 0.4% лимита чтений D1 благодаря таблице почасовых агрегатов `hourly_stats`.

---

## Особенности доставки уведомлений и хранения данных

- При сбое доставки (HTTP 5xx, сетевой таймаут) уведомление остаётся в `notification_queue` и повторяется с экспоненциальной задержкой до 30 минут; при `HTTP 429` полностью соблюдается `retry_after` от Telegram без искусственного ограничения.
- Зависшие записи `sending` и `processing` (как с истёкшим `sending_expires_at` / `lock_expires_at` = 30 секунд, так и с отсутствующей блокировкой `lock_expires_at IS NULL`) автоматически восстанавливаются планировщиком с сохранением ранее сформированного ответа и строгим соблюдением `next_retry_at` как в webhook, так и в планировщике.
- Telegram Bot API не гарантирует строгую однократную доставку при неопределённом сетевом результате (`network_uncertain`); приоритет отдаётся гарантированной доставке уведомления.
- Постоянные ошибки клиента (`400`, `401`, `403`, `404`) переводятся в режим отложенной повторной проверки (раз в 6 часов), чтобы не блокировать очередь и автоматически возобновить доставку после устранения причины.
- **Политика хранения (365 дней)**: завершённые инциденты удаляются по дате завершения (`recovered_at`), активные инциденты, недавно завершённые длительные инциденты, недоставленные уведомления и незавершённые команды не удаляются; граничный час `hourly_stats` сохраняется.

---

## Меры безопасности

- Webhook принимает только `POST /telegram/webhook` с валидным `X-Telegram-Bot-Api-Secret-Token` (сравнение за постоянное время).
- Любые другие HTTP-маршруты возвращают `404 Not Found` без раскрытия внутреннего состояния.
- Доступ к командам разрешён только для `ALLOWED_TELEGRAM_USER_ID` в приватном чате (`chat.type === 'private'`); сообщения посторонних пользователей и сообщения из групп/каналов полностью игнорируются без ответа и записи в D1.
- Централизованная проверка получателя выполняется непосредственно перед каждым вызовом Telegram API `sendMessage`.
- Все секреты хранятся в **Cloudflare Workers Secrets** и отсутствуют в исходном коде и Git.
