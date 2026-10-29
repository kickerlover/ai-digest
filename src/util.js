/**
 * Вспомогательные функции без обращений к сети и базе.
 * Вынесены отдельно, чтобы их можно было проверить тестами.
 */

/**
 * Подставляет значения в шаблон вида «…<<LIST>>…» за один проход.
 * Функция-заменитель нужна, чтобы «$&» и «$'» в тексте статьи не считались
 * спецшаблонами String.replace, а текст статьи с «<<LIST>>» не раскрывался повторно.
 */
export function fill(template, vars) {
  return template.replace(/<<([A-Z_]+)>>/g, (match, key) =>
    key in vars ? String(vars[key]) : match,
  );
}

/** Достаёт JSON из ответа модели, даже если перед ним есть «Вот результат:». */
export function extractJson(text) {
  const raw = String(text || "");
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start === -1 || end < start) {
    throw new SyntaxError(`в ответе модели нет JSON: ${raw.slice(0, 200)}`);
  }
  return JSON.parse(raw.slice(start, end + 1));
}

/** Целое число из настроек; опечатка не отключает лимит молча, а даёт значение по умолчанию. */
export function intVar(env, name, fallback, min = 0) {
  const raw = env ? env[name] : undefined;
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
  const value = Number(String(raw).trim());
  if (Number.isInteger(value) && value >= min) return value;
  console.log(`Настройка ${name} = "${raw}" не похожа на число — беру ${fallback}`);
  return fallback;
}

// ------------------------------------------------------------------ расписание

const fieldCount = (cron) => cron.trim().split(/\s+/).filter(Boolean).length;
const normalizeCron = (cron) => cron.trim().split(/\s+/).join(" ");

/**
 * Разбирает DIGEST_CRONS. Надёжнее всего разделять выпуски точкой с запятой:
 * "0 8 * * *; 0 16 * * *". Запятая тоже понимается: кусок считается новым
 * расписанием, только если предыдущее уже полное (5 полей), а сам кусок — тоже
 * полное расписание. Поэтому "0 8,16 * * *" остаётся одним кроном.
 */
export function parseCronList(value) {
  const text = String(value || "").trim();
  if (!text) return [];
  if (/[;|]/.test(text)) {
    return text.split(/[;|]/).map(normalizeCron).filter(Boolean);
  }
  const crons = [];
  for (const piece of text.split(",")) {
    const last = crons.length - 1;
    if (last >= 0 && (fieldCount(crons[last]) < 5 || fieldCount(piece) < 5)) {
      crons[last] = `${crons[last]},${piece.trim()}`;
    } else {
      crons.push(piece.trim());
    }
  }
  return crons.map(normalizeCron).filter(Boolean);
}

/** Часы (UTC), в которые срабатывает крон: "0 8,16 * * *" → [8, 16]. */
export function cronHours(cron) {
  const field = normalizeCron(cron).split(" ")[1];
  if (!field) return [];
  const hours = new Set();
  for (const part of field.split(",")) {
    const [range, stepText] = part.split("/");
    const step = stepText ? Number(stepText) : 1;
    let from;
    let to;
    if (range === "*") {
      from = 0;
      to = 23;
    } else if (range.includes("-")) {
      [from, to] = range.split("-").map(Number);
    } else {
      from = Number(range);
      to = stepText ? 23 : from;
    }
    if (!Number.isInteger(from) || !Number.isInteger(to) || !(step > 0)) continue;
    for (let h = from; h <= to && h <= 23; h += step) if (h >= 0) hours.add(h);
  }
  return [...hours].sort((a, b) => a - b);
}

/**
 * Порядковый номер выпуска: сутки × число выпусков в день + номер выпуска за день.
 * Номера идут подряд, поэтому шапки перебираются все, а утро и вечер не совпадают.
 * Если время не попадает в час выпуска (ручной запуск) — номер часа.
 */
export function issueNumber(timeMs, digestCrons) {
  const hours = [...new Set(digestCrons.flatMap(cronHours))].sort((a, b) => a - b);
  const index = hours.indexOf(new Date(timeMs).getUTCHours());
  if (index === -1) return Math.floor(timeMs / 3600000);
  return Math.floor(timeMs / 86400000) * hours.length + index;
}

// ------------------------------------------------------------------ сборка выпуска

/**
 * Собирает выпуск из групп, которые вернула модель.
 * Первыми идут до maxHr позиций про найм. Остаток найма (сверх лимита) встаёт
 * после picks и перед backup: он прошёл жёсткие критерии, а backup — нет.
 * С одного издания не больше maxPerSource позиций (считается по главной статье).
 */
export function assemble({ startups = [], hr = [], picks = [], backup = [] }, { maxHr, maxStartups = 2, total, maxPerSource }) {
  const perSource = {};
  const take = (events, limit) => {
    const picked = [];
    const left = [];
    for (const event of events) {
      const source = event[0].source;
      const used = perSource[source] || 0;
      if (picked.length >= limit || used >= maxPerSource) {
        left.push(event);
        continue;
      }
      perSource[source] = used + 1;
      picked.push(event);
    }
    return { picked, left };
  };

  const startupPart = take(startups, Math.min(maxStartups, total));
  const remaining = total - startupPart.picked.length;
  const hrPart = take(hr, Math.min(maxHr, remaining));
  const restPart = take([...picks, ...hrPart.left, ...backup], remaining - hrPart.picked.length);
  return { startupSelected: startupPart.picked, hrSelected: hrPart.picked, restSelected: restPart.picked };
}

/**
 * Длина текста, который увидит читатель. Лимит Telegram (4096) считается после разбора
 * разметки, поэтому теги и адреса ссылок в него не входят, а &amp; и прочие — один символ.
 */
export function visibleLength(html) {
  return String(html)
    .replace(/<[^>]+>/g, "")
    .replace(/&(?:quot|lt|gt|amp);/g, "x").length;
}

/**
 * Режет выпуск на сообщения по лимиту Telegram, не разрывая новости.
 * Возвращает [{ text, items }], где items — номера новостей в этой части:
 * по ним после успешной отправки помечаются опубликованные.
 */
export function splitMessage(header, items, limit = 4090) {
  const chunks = [];
  let current = { text: "", items: [], length: 0 };
  const parts = [{ text: header, index: -1 }, ...items.map((text, index) => ({ text, index }))];
  for (const part of parts) {
    const length = visibleLength(part.text) + 1;
    if (current.text && current.length + length > limit) {
      chunks.push(current);
      current = { text: "", items: [], length: 0 };
    }
    current.text += part.text + "\n";
    current.length += length;
    if (part.index >= 0) current.items.push(part.index);
  }
  if (current.text) chunks.push(current);
  return chunks;
}

/**
 * Первые n предложений: модель иногда пишет пересказ длиннее, чем просили.
 * Граница — знак конца предложения, пробел и заглавная буква или кавычка,
 * поэтому «$3,5 млрд. и» и «GPT-6.» внутри фразы не режутся.
 */
export function firstSentences(text, n) {
  const sentences = String(text).split(/(?<=[.!?…])\s+(?=[A-ZА-ЯЁ«"])/);
  return sentences.slice(0, n).join(" ");
}

// ------------------------------------------------------------------ HTML

export function escapeHtml(text) {
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** В ссылку пускаем только http(s): javascript: и прочее Telegram всё равно отвергнет. */
export function safeHref(link) {
  return /^https?:\/\//i.test(String(link || "").trim()) ? escapeHtml(String(link).trim()) : null;
}

/** Запасной вариант, если Telegram не разобрал разметку: простой текст, ссылки в скобках. */
export function htmlToText(html, withLinks = true) {
  return String(html)
    .replace(/<a\s+href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, (_, href, label) =>
      withLinks ? `${label} (${href})` : label,
    )
    .replace(/<[^>]+>/g, "")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

// ------------------------------------------------------------------ прочее

/** Не больше `limit` одновременных вызовов fn, порядок результатов сохраняется. */
export async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index]);
    }
  });
  await Promise.all(workers);
  return results;
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
