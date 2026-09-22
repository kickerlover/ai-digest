# AI-дайджест — версия для Cloudflare Workers

Собирает новости из RSS-лент, пересказывает их на русском через LLM и отправляет
подборку в Telegram-группу два раза в день. Постоянно работающий сервер не нужен:
воркер просыпается по расписанию.

## Что заменилось по сравнению с Python-версией

| Было | Стало |
|---|---|
| SQLite (`news.db`) | база D1 (таблица та же) |
| feedparser | свой разборщик лент в `src/rss.js` |
| aiogram | запрос к `api.telegram.org` |
| библиотека anthropic | запрос к `api.anthropic.com` |
| APScheduler | крон Cloudflare в `wrangler.toml` |
| `.env` | переменные в `wrangler.toml` и секреты |
| `python ai_digest_bot.py --now` | `/digest?token=…` в браузере |

## Перед деплоем

В `wrangler.toml` подставь свой `CHAT_ID` (id группы). Расписание там задано в UTC:
`0 9` — это 12:00 по Москве, дайджест выходит раз в день. Если нужен другой часовой пояс,
поменяй часы и продублируй новые строки в `DIGEST_CRONS`.

## Порядок команд

```bash
npm install
npx wrangler login
npx wrangler d1 create ai-digest-db
# полученный database_id вставить в wrangler.toml
npx wrangler d1 execute ai-digest-db --remote --file=./schema.sql
npx wrangler secret put BOT_TOKEN
npx wrangler secret put ANTHROPIC_API_KEY
npx wrangler secret put TRIGGER_TOKEN
npm run deploy
```

## Проверка

Открой в браузере `https://адрес-воркера/digest?token=ТВОЙ_TRIGGER_TOKEN` —
дайджест соберётся и уйдёт в группу сразу, не дожидаясь расписания.
Смотреть, что происходит на сервере: `npx wrangler tail`.

### Первый запуск всегда пустой

Когда у ленты в базе ещё нет ни одной записи (первый деплой или новый источник в `FEEDS`),
её первая пачка помечается как списанная (`sent=2`): иначе в выпуск ушёл бы архив
за двое суток. Поэтому `/digest`, открытый сразу после деплоя, ответит
«Отправлено новостей: 0» — это не поломка. Первые новости появятся в выпуске,
когда после этого сбора в лентах выйдут свежие статьи (сбор идёт каждый час).
Новый источник, добавленный позже, работает так же: его первая пачка пропускается.
