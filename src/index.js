/**
 * AI-дайджест для Telegram-группы — версия для Cloudflare Workers.
 *
 * Собирает новости из RSS-лент, пересказывает их на русском через LLM
 * и по расписанию отправляет подборку в группу.
 *
 * Расписание задано в wrangler.toml (крон Cloudflare всегда в UTC).
 * Ручной запуск: https://адрес-воркера/digest?token=TRIGGER_TOKEN
 *
 * Пометка sent в базе: 0 — ждёт выпуска, 1 — опубликована, 2 — списана
 * (модель её отвергла, она устарела или пришла первой пачкой с новой ленты).
 */
import { parseFeed } from "./rss.js";
import {
  assemble,
  escapeHtml,
  extractJson,
  fill,
  htmlToText,
  intVar,
  issueNumber,
  mapLimit,
  parseCronList,
  cronHours,
  firstSentences,
  safeHref,
  sleep,
  splitMessage,
} from "./util.js";

// Источники. Проверь, что каждый адрес открывается в браузере.
const FEEDS = {
  // технологии и модели
  "Unite.AI": "https://www.unite.ai/feed/",
  "TechCrunch AI": "https://techcrunch.com/category/artificial-intelligence/feed/",
  "The Verge AI": "https://www.theverge.com/rss/ai-artificial-intelligence/index.xml",
  "Ars Technica AI": "https://arstechnica.com/ai/feed/",
  // основной /feed/ закрыт капчей SiteGround для IP Cloudflare; FeedBurner отдаёт ту же ленту
  "MarkTechPost": "https://feeds.feedburner.com/marktechpost",
  "MIT Tech Review": "https://www.technologyreview.com/feed/",
  "Wired AI": "https://www.wired.com/feed/tag/ai/latest/rss",
  "IEEE Spectrum AI": "https://spectrum.ieee.org/feeds/topic/artificial-intelligence.rss",
  "Google DeepMind": "https://deepmind.google/blog/rss.xml",
  "OpenAI": "https://openai.com/news/rss.xml",
  // найм и HR
  "HR Dive": "https://www.hrdive.com/feeds/news/",
  "Josh Bersin": "https://joshbersin.com/feed/",
  "Хабр · HR": "https://habr.com/ru/rss/flows/human_resources/articles/",
  // продукты HRtech и инвестиции в стартапы; нерелевантные темы отсеивает редактор
  "HR Tech Feed": "https://hrtechfeed.com/feed/",
  "Tech Funding News": "https://techfundingnews.com/feed/",
};

// HR-издания пишут обо всём подряд, поэтому лишнее отсеивается при отборе,
// а доля новостей про найм в дайджесте ограничена настройкой MAX_HR_ITEMS.

const SELECT_PROMPT = `Ты редактор телеграм-канала об искусственном интеллекте.
Ниже пронумерованный список новостей. Раздели подходящие на четыре группы.

startups — интересные стартапы и молодые продукты в HRtech и HR AI.
Приоритет: поиск кандидатов, подбор, скрининг, интервью, оценка и онбординг.
Обучение, удержание и HR-аналитика подходят, если есть конкретный полезный продукт.
Нужен содержательный повод: запуск, новая функция, независимый кейс применения
или инвестиции с объяснением, какую задачу и для кого решает продукт.
В этой группе допустим HRtech без ИИ, если технология автоматизирует HR-задачу.
Не включай обычные HR-услуги, аутсорсинг, зарплатные новости и раунды без описания продукта.
Новая функция крупной устоявшейся платформы сама по себе не делает её стартапом:
такие новости отправляй в hr или picks по обычным правилам.
Сортируй по практической пользе для рекрутера. Не больше <<MAX_STARTUPS>> позиций;
если подходящих нет — пустой массив. Стартапы не дублируй в остальных группах.

hr — главная рубрика канала: искусственный интеллект в рекрутменте.
В первую очередь — новые инструменты: запуск ИИ-продуктов для найма, свежие функции
в существующих платформах (ATS, джоб-борды, системы оценки), ИИ-агенты и ассистенты
рекрутера, автоматизация подбора, скрининга, интервью и онбординга, любопытные стартапы
в HR-tech и разборы того, как эти инструменты работают на практике.
Также подходит: как ИИ меняет сам процесс найма и требования к кандидатам,
поведение соискателей и рекрутеров, исследования и данные о найме в эпоху ИИ,
а также аналитика, разборы и мнения — если материал прямо о найме и рекрутменте.
Конкретное событие для hr не обязательно, но при равной важности бери новость
с событием, а не рассуждение.
Найм и рекрутмент должны быть предметом материала. Не бери сюда сокращения штата,
корпоративные перестройки из-за ИИ, влияние ИИ на рынок труда в целом, ИИ на рабочем месте
(продуктивность, навыки, отношение сотрудников к ИИ), ИИ в зарплатах и оценке персонала,
опросы сотрудников и руководителей об ИИ — это в backup, даже если материал из HR-издания.
Если новостей про найм нет, оставь hr пустой: не заполняй её соседними темами.
Новость может быть из любого издания, не только из HR-изданий.

picks — прочие главные темы канала:
<<FOCUS>>

Жёсткие требования к группе picks — новость должна проходить все три.
Для группы hr обязательны только пункты 2 и 3, пункт 1 для неё не нужен;
для startups обязательны все три, с учётом описанных выше поводов:
1. Есть конкретное событие: что-то вышло, запустилось, произошло, опубликовано, решено.
   Обзоры чужих обсуждений, «в сети спорят», «эксперты задумались», колонки без новости — не годятся.
2. Если несколько статей об одном и том же событии (пусть из разных изданий, пусть
   с разным углом) — объедини их в одну позицию: массив номеров, первым идёт самый
   содержательный материал. Одиночная новость — массив из одного номера.
   Объединяй только статьи об одном конкретном событии, а не всё об одной компании:
   запуск продукта и уязвимость в нём — две разные позиции. Обычно в позиции 1–4 статьи.
3. Читатель узнаёт что-то новое, а не общие рассуждения о будущем ИИ.

backup — то, что требованиям выше не отвечает, но всё же интересно читателю канала про ИИ:
аналитика и разборы, мнения и прогнозы, обзоры трендов, применение ИИ в индустриях,
регулирование и политика, влияние ИИ на рынок труда и занятость, инциденты безопасности.
И здесь ИИ должен быть предметом новости, а не упоминанием.
Эта группа идёт в выпуск только когда startups, hr и picks не набрали нужное количество.

Исключение для startups: инвестиции допустимы только по правилам этой группы;
сумма раунда не должна быть единственной причиной отбора.
Для остальных новостей не включай никуда: раунды инвестиций и оценки компаний (в том числе крупные раунды
и новости о росте оценки, даже если в них объясняют, чем занимается компания), маркетинговые партнёрства,
скидки и рекламу, статьи-подборки («5 лучших ИИ-инструментов», «как заработать на нейросетях»),
а также назначения и уходы руководителей (кто кого нанял или уволил из топ-менеджмента),
спонсорские и рекламные материалы, кейсы и пресс-релизы компаний без независимой новости,
потребительское железо (ноутбуки, телефоны, гаджеты), продукты для безопасности данных
и комплаенса, где ИИ лишь упомянут, анонсы вебинаров, круглых столов, конференций
и других мероприятий.
Выход нового инструмента или функции — это picks, а не подборка.
Кроме описанного выше исключения для startups, из HR-изданий бери только материалы, где ИИ или автоматизация названы прямо в заголовке
или очевидны из него. Общие HR-новости и советы без ИИ (визы, льготы, трудовые споры,
судебная практика, «поддержка важнее функций», опросы финдиректоров) не нужны нигде,
даже если издание — HR-tech.

Уже публиковали в прошлых выпусках — эти события не бери никуда, даже если о них
вышла новая статья или она подаёт событие с другой стороны:
<<RECENT>>

Разнообразие важнее полноты:
- не больше двух позиций об одной компании или продукте во всём ответе;
- в picks и backup не больше двух позиций на один сюжет (например, регулирование ИИ
  или генерация видео), даже если они о разных компаниях; на hr это правило
  не распространяется — это главная рубрика;
- при равной важности предпочитай новость, которая добавляет в подборку новую тему.

В каждой группе сортируй по убыванию важности для читателя: самое значимое первым.
Всего во всех четырёх группах вместе — не больше <<COUNT>> позиций, но это потолок, а не цель:
не добирай слабыми новостями ради количества. Если новость пограничная — клади её
в backup, а не выбрасывай.
Один номер не может быть в двух группах или в двух позициях. Пустая группа — нормально.

Каждая позиция — массив номеров одного события: [12] или [12, 7, 3].
Ответь только JSON без markdown и пояснений:
{"startups": [[4]], "hr": [[12], [7, 3]], "picks": [[1], [5]], "backup": [[9]]}

Список:
<<LIST>>`;

const PROMPT = `Ты редактор телеграм-канала об искусственном интеллекте.
По заголовку и тексту статьи подготовь новость НА РУССКОМ языке, даже если статья на английском.

Требования:
- title: короткий информативный заголовок, без кликбейта, до 100 символов
- summary: 2–3 коротких предложения, всего до 250 символов: что произошло и почему это важно.
  Без вводных и общих выводов вроде «Это свидетельствует о…», «Инцидент подчёркивает…»
- в оригинале оставляй только имена собственные: компании, модели, продукты (OpenAI, Gemini, Llama)
- всё остальное пиши по-русски: термины, должности, названия законов и ведомств переводи
  («антимонопольные исключения», а не «antitrust exemptions»)
- не добавляй фактов, которых нет в тексте
- если это HRtech-стартап или новый HR-продукт: назови продукт, кому он полезен
  и какую задачу решает. Инвестиции — второстепенная деталь, не весь пересказ.
  Не называй продукт ИИ-продуктом, если это не подтверждается статьёй.

Ответь только JSON без markdown и пояснений:
{"title": "...", "summary": "..."}

Заголовок: <<TITLE>>
Текст: <<BODY>>`;

// спонсорские материалы (реклама под видом статей) в выпуск не нужны
const SPONSORED_RE = /\/(spons|sponsored|sponsor|partner-content|paid-content|advertorial)\//i;
const SPONSORED_SQL = ["spons", "sponsored", "sponsor", "partner-content", "paid-content", "advertorial"]
  .map((s) => `link NOT LIKE '%/${s}/%'`)
  .join(" AND ");

const FEED_TIMEOUT_MS = 10_000;
const LLM_TIMEOUT_MS = 30_000;
const TELEGRAM_TIMEOUT_MS = 15_000;
const CANDIDATES_LIMIT = 100; // сколько заголовков видит модель при отборе (главная статья расхода токенов)
const PER_SOURCE_CANDIDATES = 30; // чтобы одна болтливая лента не вытеснила остальные
const RECENT_LIMIT = 40; // сколько недавних выпущенных заголовков показываем модели
const BODY_TTL_DAYS = 7; // через сколько дней у обработанных записей стирается текст

export default {
  /** Запуск по расписанию из wrangler.toml. */
  async scheduled(event, env) {
    const digestCrons = parseCronList(env.DIGEST_CRONS);
    if (!digestCrons.length) {
      console.log("DIGEST_CRONS пуст — по расписанию будет только сбор, без выпусков");
    }

    const cron = String(event.cron || "").trim().split(/\s+/).join(" ");
    if (digestCrons.includes(cron)) {
      await sendDigest(env, { issue: issueNumber(event.scheduledTime, digestCrons) });
      return;
    }

    // в час выпуска ленты обойдёт сам дайджест — ежечасный сбор пропускаем,
    // чтобы не дёргать источники дважды подряд
    const hour = new Date(event.scheduledTime).getUTCHours();
    if (digestCrons.flatMap(cronHours).includes(hour)) {
      console.log("Сбор пропущен: в этот час работает дайджест");
      return;
    }

    await collect(env);
  },

  /** Ручной запуск через браузер — замена режима `--now` из Python-версии. */
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!env.TRIGGER_TOKEN || url.searchParams.get("token") !== env.TRIGGER_TOKEN) {
      return new Response("Not found", { status: 404 });
    }
    try {
      if (url.pathname === "/collect") {
        const { checked, added } = await collect(env);
        return new Response(`Проверено записей: ${checked}, новых: ${added}`);
      }
      if (url.pathname === "/digest") {
        const issue = issueNumber(Date.now(), parseCronList(env.DIGEST_CRONS));
        return new Response(`Отправлено новостей: ${await sendDigest(env, { issue })}`);
      }
    } catch (err) {
      console.log(`Ошибка: ${err && err.stack ? err.stack : err}`);
      return new Response(`Ошибка: ${err}`, { status: 500 });
    }
    return new Response("Доступно: /collect?token=… и /digest?token=…");
  },
};

// ------------------------------------------------------------------- сборщик

async function fetchFeed(source, url) {
  const res = await fetch(url, {
    headers: {
      // браузерный user-agent не годится: Unite.AI на него отвечает 403
      "user-agent": "ai-digest-bot/1.0 (+https://workers.dev)",
      accept: "application/rss+xml, application/atom+xml, application/xml;q=0.9, */*;q=0.8",
    },
    signal: AbortSignal.timeout(FEED_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`лента ответила ${res.status}`);
  const text = await res.text();
  const items = parseFeed(text, 20).filter((item) => !SPONSORED_RE.test(item.link));
  if (!items.length) {
    // пустой разбор при ответе 200: чаще всего это страница защиты от ботов вместо XML
    const type = res.headers.get("content-type") || "?";
    const head = text.slice(0, 200).replace(/\s+/g, " ");
    console.log(`[${source}] 0 записей: статус ${res.status}, ${type}, ${text.length} байт, начало: ${head}`);
  }
  return items;
}

async function collect(env) {
  const now = Math.floor(Date.now() / 1000);
  const oldest = now - intVar(env, "MAX_AGE_HOURS", 48, 1) * 3600;

  // все ленты опрашиваются одновременно, зависшая не держит остальные дольше тайм-аута
  const sources = Object.entries(FEEDS);
  const results = await Promise.allSettled(sources.map(([source, url]) => fetchFeed(source, url)));

  const report = [];
  const bySource = [];
  results.forEach((result, i) => {
    const source = sources[i][0];
    if (result.status === "rejected") {
      console.log(`[${source}] ${result.reason && result.reason.message ? result.reason.message : result.reason}`);
      report.push(`${source} ✗`);
      return;
    }
    // старьё не берём: иначе новая лента вываливает архив за несколько месяцев
    const fresh = result.value.filter((item) => item.published === null || item.published >= oldest);
    report.push(`${source} ${fresh.length}/${result.value.length}`);
    if (fresh.length) bySource.push({ source, items: fresh });
  });
  console.log(`Ленты (свежих/всего): ${report.join(", ")}`);
  if (!bySource.length) {
    console.log("Проверено записей: 0, новых: 0");
    return { checked: 0, added: 0 };
  }

  // лента, от которой в базе ещё ничего нет, — новая: её первую пачку списываем сразу
  const known = await env.DB.batch(
    bySource.map(({ source }) => env.DB.prepare("SELECT 1 AS found FROM news WHERE source=? LIMIT 1").bind(source)),
  );

  const insert = env.DB.prepare(
    "INSERT OR IGNORE INTO news(link, source, title, body, added, sent) VALUES (?,?,?,?,?,?)",
  );
  const statements = [];
  bySource.forEach(({ source, items }, i) => {
    const isNew = !(known[i] && known[i].results && known[i].results.length);
    if (isNew) console.log(`[${source}] новая лента: первая пачка списана, в выпуск пойдут следующие`);
    for (const item of items) {
      // added — время публикации, если лента его отдаёт, иначе время сбора
      const added = item.published === null ? now : Math.min(item.published, now);
      statements.push(insert.bind(item.link, source, item.title, item.body, added, isNew ? 2 : 0));
    }
  });

  // каждый вызов D1 — подзапрос, а на бесплатном тарифе их не больше 50 за запуск,
  // поэтому пишем крупными пачками
  let added = 0;
  for (let i = 0; i < statements.length; i += 100) {
    const done = await env.DB.batch(statements.slice(i, i + 100));
    for (const r of done) added += (r.meta && r.meta.changes) || 0;
  }

  const checked = bySource.reduce((sum, s) => sum + s.items.length, 0);
  console.log(`Проверено записей: ${checked}, новых: ${added}`);
  return { checked, added };
}

// ------------------------------------------------------------------ пересказ

/**
 * Один запрос к модели с ответом в формате JSON.
 * При 429, 5xx и тайм-ауте — один повтор с паузой.
 */
async function askLLM(env, prompt, maxTokens, model) {
  if (!env.OPENAI_API_KEY) throw new Error("Не задан OPENAI_API_KEY");
  const modelId = model || env.LLM_MODEL || "gpt-5.4-mini";
  let lastError;
  for (let attempt = 1; attempt <= 2; attempt++) {
    if (attempt > 1) await sleep(lastError.waitMs || 2000);

    let res;
    try {
      res = await fetch("https://api.openai.com/v1/responses", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${env.OPENAI_API_KEY}`,
        },
        body: JSON.stringify({
          model: modelId,
          max_output_tokens: maxTokens,
          reasoning: { effort: "none" },
          text: { format: { type: "json_object" } },
          store: false,
          input: [{ role: "user", content: prompt }],
        }),
        signal: AbortSignal.timeout(LLM_TIMEOUT_MS),
      });
    } catch (err) {
      lastError = new Error(`модель не ответила: ${err}`);
      continue;
    }

    if (res.ok) {
      const data = await res.json();
      if (data.status !== "completed") {
        throw new Error(`ответ OpenAI не завершён: ${data.incomplete_details?.reason || data.status || "unknown"}`);
      }
      const content = (data.output || []).filter((item) => item.type === "message")
        .flatMap((item) => item.content || []);
      if (content.some((b) => b.type === "refusal")) throw new Error("OpenAI отказался обработать запрос");
      const raw = content
        .filter((b) => b.type === "output_text")
        .map((b) => b.text)
        .join("");
      if (!raw.trim()) throw new Error("OpenAI вернул пустой ответ");
      return extractJson(raw);
    }

    const detail = `${res.status} ${(await res.text()).slice(0, 300)}`;
    if (res.status !== 429 && res.status < 500) throw new Error(detail);
    lastError = new Error(detail);
    const retryAfter = Number(res.headers.get("retry-after"));
    lastError.waitMs = Math.min(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : 2, 10) * 1000;
  }
  throw lastError;
}

/**
 * Показывает модели заголовки неотправленных новостей и просит разложить
 * подходящие по группам. Возвращает { startups, hr, picks, backup, seen } или null,
 * если модель дважды не справилась — тогда выпуск пропускается, а не уходит без фильтра.
 */
async function selectNews(env, rows, count, recentTitles) {
  const oneLine = (text) => String(text).replace(/\s+/g, " ").trim().slice(0, 200);
  const list = rows.map((row, i) =>
    `${i + 1}. [${row.source}] ${oneLine(row.title)}` +
    (row.excerpt ? ` — ${oneLine(row.excerpt)}` : ""),
  ).join("\n");
  const recent = recentTitles.length
    ? recentTitles.map((title) => `- ${oneLine(title)}`).join("\n")
    : "(пока ничего)";
  const focus = env.SELECTION_FOCUS ||
    "новые модели ИИ и их возможности, научные исследования и прорывы, ИИ-агенты, " +
    "выход новых инструментов для работы с ИИ и заметных функций в существующих ИИ-продуктах. " +
    "Сам ИИ должен быть предметом новости, а не упоминанием";
  const prompt = fill(SELECT_PROMPT, {
    FOCUS: focus, COUNT: count, RECENT: recent, LIST: list,
    MAX_STARTUPS: intVar(env, "MAX_STARTUP_ITEMS", 2),
  });

  for (let attempt = 1; attempt <= 2; attempt++) {
    let parsed;
    try {
      parsed = await askLLM(env, prompt, 1000, env.SELECT_MODEL || "gpt-5.4");
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("ответ не похож на группы startups/hr/picks/backup");
      }
    } catch (err) {
      console.log(`Отбор не удался (попытка ${attempt} из 2): ${err}`);
      continue;
    }

    // каждая позиция — событие: массив из одной или нескольких статей о нём
    const seen = new Set();
    const byGroups = (groups) =>
      (Array.isArray(groups) ? groups : [])
        .map((group) =>
          (Array.isArray(group) ? group : [group])
            .map((n) => rows[Number(n) - 1])
            .filter((row) => row && !seen.has(row.link) && seen.add(row.link)),
        )
        .filter((event) => event.length);

    const startups = byGroups(parsed.startups);
    const hr = byGroups(parsed.hr);
    const picks = byGroups(parsed.picks);
    const backup = byGroups(parsed.backup);
    const merged = [...startups, ...hr, ...picks, ...backup].filter((event) => event.length > 1).length;
    console.log(
      `Отобрано моделью: ${startups.length} стартапов + ${hr.length} про найм + ${picks.length + backup.length} прочих ` +
        `(из них запасных ${backup.length}) из ${rows.length}` +
        (merged ? `, объединено событий: ${merged}` : ""),
    );
    return { startups, hr, picks, backup, seen };
  }
  return null;
}

/**
 * Пересказ одной новости. В базу результат здесь не пишется: выпуск сохраняет
 * все пересказы одним пакетом, чтобы не тратить подзапросы на каждую новость.
 */
async function rewrite(env, row, body, alsoAbout = []) {
  // если о событии писали несколько изданий, показываем модели и их заголовки
  const extra = alsoAbout.length
    ? `\n\nОб этом же писали: ${alsoAbout.map((r) => `${r.source}: ${r.title}`).join("; ")}`
    : "";
  const prompt = fill(PROMPT, {
    TITLE: row.title,
    BODY: (body || "(текста нет)").slice(0, 3000) + extra,
  });

  let parsed;
  try {
    parsed = await askLLM(env, prompt, 600);
  } catch (err) {
    console.log(`LLM не справилась с ${row.link}: ${err}`);
    return null;
  }

  const ruTitle = typeof parsed.title === "string" ? parsed.title.trim().slice(0, 200) : "";
  const ruSummary = typeof parsed.summary === "string" ? firstSentences(parsed.summary.trim(), 3).slice(0, 800) : "";
  if (!ruTitle || !ruSummary) {
    console.log(`Модель вернула неполный пересказ для ${row.link} — новость пропущена`);
    return null;
  }
  return { ruTitle, ruSummary };
}

// ------------------------------------------------------------------ отправка

const MAX_LINKS = 4;

function formatItem(title, summary, event) {
  // у объединённого события несколько ссылок: «— TechCrunch AI · The Verge AI»;
  // одно издание — одна ссылка, всего не больше MAX_LINKS
  const bySource = new Map();
  for (const row of event) if (!bySource.has(row.source)) bySource.set(row.source, row);
  const links = [...bySource.values()]
    .slice(0, MAX_LINKS)
    .map((row) => {
      const href = safeHref(row.link);
      return href ? `<a href="${href}">${escapeHtml(row.source)}</a>` : escapeHtml(row.source);
    })
    .join(" · ");
  return `<b>${escapeHtml(title)}</b>\n${escapeHtml(summary)} — ${links}\n`;
}

/**
 * Отправляет одно сообщение. Возвращает true, только если Telegram его принял.
 * 429 — ждёт и повторяет; ошибка разметки — повторяет простым текстом;
 * группа стала супергруппой — отправляет по новому id и подсказывает поправить CHAT_ID.
 */
async function sendMessage(env, html) {
  let text = html;
  let parseMode = "HTML";
  let chatId = env.CHAT_ID;

  for (let attempt = 1; attempt <= 3; attempt++) {
    let res;
    let data = {};
    try {
      res = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/sendMessage`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          chat_id: chatId,
          text,
          ...(parseMode ? { parse_mode: parseMode } : {}),
          link_preview_options: { is_disabled: true },
        }),
        signal: AbortSignal.timeout(TELEGRAM_TIMEOUT_MS),
      });
      data = await res.json().catch(() => ({}));
    } catch (err) {
      console.log(`Telegram не ответил: ${err}`);
      return false;
    }

    if (res.ok && data.ok !== false) return true;

    const description = data.description || "";
    const params = data.parameters || {};
    if (attempt < 3) {
      if (res.status === 429) {
        const wait = Math.min(Number(params.retry_after) || 5, 60);
        console.log(`Telegram просит подождать ${wait} с`);
        await sleep(wait * 1000);
        continue;
      }
      if (params.migrate_to_chat_id) {
        chatId = params.migrate_to_chat_id;
        console.log(
          `Группа стала супергруппой, её новый id: ${chatId}. ` +
            `Впиши его в CHAT_ID в wrangler.toml и сделай npm run deploy`,
        );
        continue;
      }
      if (res.status === 400 && parseMode && /parse entities/i.test(description)) {
        console.log(`Telegram не разобрал разметку (${description}) — отправляю простым текстом`);
        text = htmlToText(html);
        // адреса ссылок в простом тексте видны и могут не влезть в лимит одного сообщения
        if (text.length > 4096) text = htmlToText(html, false);
        parseMode = null;
        continue;
      }
    }
    console.log(`Telegram вернул ошибку: ${res.status} ${description}`);
    return false;
  }
  return false;
}

/** Ставит пометку sent тем записям, что ещё ждут выпуска. */
/**
 * Запросы, которые ставят пометку sent записям, ещё ждущим выпуска.
 * По 90 ссылок в запросе: у D1 не больше 100 параметров на запрос.
 * Выполняются пачкой через env.DB.batch — это один подзапрос вместо десятков.
 */
function markStatements(env, links, value) {
  const statements = [];
  for (let i = 0; i < links.length; i += 90) {
    const part = links.slice(i, i + 90);
    statements.push(
      env.DB
        .prepare(`UPDATE news SET sent=? WHERE sent=0 AND link IN (${part.map(() => "?").join(",")})`)
        .bind(value, ...part),
    );
  }
  return statements;
}

/** Тексты статей по ссылкам — одним обращением к базе. */
async function loadBodies(env, links) {
  const bodies = new Map();
  if (!links.length) return bodies;
  const queries = [];
  for (let i = 0; i < links.length; i += 90) {
    const part = links.slice(i, i + 90);
    queries.push(
      env.DB.prepare(`SELECT link, body FROM news WHERE link IN (${part.map(() => "?").join(",")})`).bind(...part),
    );
  }
  for (const result of await env.DB.batch(queries)) {
    for (const row of result.results || []) bodies.set(row.link, row.body || "");
  }
  return bodies;
}

// Заголовок выпуска меняется с каждым выпуском по кругу.
const HEADERS = [
  "🤖 AI-дайджест для лучшей команды",
  "📡 AI-дайджест · всё важное за сутки",
  "👋 Что нового в ИИ, команда",
  "☕️ AI-дайджест · свежая порция",
  "🔥 Команда, вот что произошло в ИИ",
  "⏱️ AI-дайджест · читаем за пять минут",
  "🧠 Главное про ИИ для нашей команды",
  "💧 AI-дайджест · без воды",
  "🌅 Привет, команда! Новости ИИ",
  "🎯 AI-дайджест · отобрано машиной",
  "💬 Что обсуждают в ИИ сегодня",
  "🍿 AI-дайджест · порция на сегодня",
  "📬 Команда, держите сводку по ИИ",
  "⚡️ AI-дайджест · самое заметное",
];

function digestHeader(env, issue) {
  // номер выпуска идёт подряд (утро, вечер, следующее утро…), поэтому за неделю
  // при двух выпусках в день показываются все четырнадцать вариантов
  return `<b>${HEADERS[issue % HEADERS.length]} · ${todayLabel(env)}</b>\n`;
}

function todayLabel(env) {
  return new Intl.DateTimeFormat("ru-RU", {
    timeZone: env.TZ || "Europe/Moscow",
    day: "2-digit",
    month: "2-digit",
  }).format(new Date());
}

async function sendDigest(env, { issue = Math.floor(Date.now() / 3600000) } = {}) {
  // сбой сбора не отменяет выпуск: соберём его из того, что уже лежит в базе
  try {
    await collect(env);
  } catch (err) {
    console.log(`Сбор перед выпуском не удался, беру то, что уже в базе: ${err}`);
  }

  const now = Math.floor(Date.now() / 1000);
  const oldest = now - intVar(env, "MAX_AGE_HOURS", 48, 1) * 3600;

  // кандидаты: свежие неотправленные, не больше PER_SOURCE_CANDIDATES с одной ленты;
  // queued — сколько всего свежих в очереди (считается тем же запросом)
  const { results: rows } = await env.DB
    .prepare(
      "SELECT link, source, title, excerpt, ru_title, ru_summary, queued FROM (" +
        " SELECT link, source, title, substr(body, 1, 240) AS excerpt, ru_title, ru_summary, added, rowid AS rid," +
        " ROW_NUMBER() OVER (PARTITION BY source ORDER BY added DESC, rowid DESC) AS rn," +
        " COUNT(*) OVER () AS queued" +
        " FROM news WHERE sent=0 AND added>=? AND added<=? AND " + SPONSORED_SQL +
        ") WHERE rn<=? ORDER BY added DESC, rid DESC LIMIT ?",
    )
    .bind(oldest, now, PER_SOURCE_CANDIDATES, CANDIDATES_LIMIT)
    .all();

  if (!rows.length) {
    console.log("Новых новостей нет");
    return 0;
  }
  if (rows[0].queued > rows.length) {
    console.log(`В очереди ${rows[0].queued} новостей, модель увидит ${rows.length} — остальные дождутся следующего выпуска`);
  }

  // память между выпусками: что уже публиковали, чтобы не повторять событие
  const { results: recent } = await env.DB
    .prepare(
      "SELECT ru_title FROM news WHERE sent=1 AND ru_title IS NOT NULL ORDER BY added DESC LIMIT ?",
    )
    .bind(RECENT_LIMIT)
    .all();

  const maxPerSource = intVar(env, "MAX_PER_SOURCE", 3, 1);
  const maxItems = intVar(env, "MAX_ITEMS", 12);
  const maxHr = intVar(env, "MAX_HR_ITEMS", 3);
  const maxStartups = intVar(env, "MAX_STARTUP_ITEMS", 2);
  const total = maxHr + maxItems;

  const selection = await selectNews(env, rows, total * 2, recent.map((r) => r.ru_title));
  if (!selection) {
    console.log("Выпуск пропущен: отбор не удался дважды. Новости остаются в очереди до следующего раза");
    return 0;
  }

  // уборка одним пакетом:
  // - модель видела и не взяла ни в одну группу — списываем;
  //   взятое в группу, но не влезшее в выпуск, остаётся в очереди на второй шанс;
  // - не попавшее в выпуск за двое суток списывается — вечно в очереди не висит;
  // - строки удалять нельзя (удалённая вставится заново как новая),
  //   поэтому у давно обработанных стираем только текст статьи;
  // - если модель не взяла ничего (пустой JSON, `{}`, все номера мимо списка), это скорее сбой
  //   ответа, чем оценка «весь список негоден»: очередь не списываем, а устаревшее уйдёт
  //   само через MAX_AGE_HOURS
  if (!selection.seen.size) {
    console.log("Модель не отобрала ни одной новости — очередь не списываю, чтобы не потерять её из-за сбоя ответа");
  }
  const rejected = selection.seen.size
    ? rows.filter((row) => !selection.seen.has(row.link)).map((row) => row.link)
    : [];
  await env.DB.batch([
    ...markStatements(env, rejected, 2),
    env.DB.prepare("UPDATE news SET sent=2 WHERE sent=0 AND added<?").bind(oldest),
    env.DB
      .prepare("UPDATE news SET body=NULL WHERE sent IN (1, 2) AND added<? AND body IS NOT NULL")
      .bind(now - BODY_TTL_DAYS * 86400),
  ]);

  const { startupSelected, hrSelected, restSelected } = assemble(selection, { maxHr, maxStartups, total, maxPerSource });
  const events = [...startupSelected, ...hrSelected, ...restSelected];
  if (!events.length) {
    console.log("Подходящих новостей нет, дайджест пропущен");
    return 0;
  }

  // тексты нужны только тем, у кого ещё нет готового пересказа
  const needRewrite = events.map((event) => event[0]).filter((row) => !(row.ru_title && row.ru_summary));
  const bodies = await loadBodies(env, needRewrite.map((row) => row.link));

  const rewritten = [];
  const prepare = async (event) => {
    const main = event[0];
    if (main.ru_title && main.ru_summary) return formatItem(main.ru_title, main.ru_summary, event);
    const result = await rewrite(env, main, bodies.get(main.link) || "", event.slice(1));
    if (!result) return null;
    rewritten.push({ link: main.link, ...result });
    return formatItem(result.ruTitle, result.ruSummary, event);
  };

  // общий пул: не больше трёх одновременных запросов к модели на весь выпуск
  const parts = await mapLimit(events, 3, prepare);

  // пересказы сохраняем одним пакетом; сбой записи не выбрасывает их из выпуска
  if (rewritten.length) {
    try {
      const save = env.DB.prepare("UPDATE news SET ru_title=?, ru_summary=? WHERE link=?");
      await env.DB.batch(rewritten.map((r) => save.bind(r.ruTitle, r.ruSummary, r.link)));
    } catch (err) {
      console.log(`Пересказы не сохранились в базу: ${err}`);
    }
  }
  // единый список без рубрик: сначала стартапы и найм, затем остальные темы;
  // непересказанное остаётся в очереди и попробует попасть в следующий выпуск
  const ready = events.map((event, i) => ({ event, html: parts[i] })).filter((item) => item.html);
  if (!ready.length) {
    console.log("Не удалось подготовить ни одной новости");
    return 0;
  }

  // выпуск — всегда одно сообщение: новости, не влезшие в лимит Telegram,
  // остаются в очереди и попробуют попасть в следующий выпуск
  const [chunk, ...overflow] = splitMessage(digestHeader(env, issue), ready.map((item) => item.html));
  if (overflow.length) {
    const left = overflow.reduce((sum, part) => sum + part.items.length, 0);
    console.log(`В одно сообщение не влезло новостей: ${left} — они остаются в очереди`);
  }
  let delivered = 0;
  if (await sendMessage(env, chunk.text)) {
    const sentLinks = chunk.items.flatMap((k) => ready[k].event.map((row) => row.link));
    if (sentLinks.length) await env.DB.batch(markStatements(env, sentLinks, 1));
    delivered = chunk.items.length;
  } else {
    console.log("Выпуск не отправился — новости остаются в очереди до следующего выпуска");
  }

  console.log(
    `Отправлено новостей: ${delivered}` + (delivered < ready.length ? ` из ${ready.length} подготовленных` : ""),
  );
  return delivered;
}
