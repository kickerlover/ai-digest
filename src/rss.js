/**
 * Разбор RSS 2.0 и Atom без внешних библиотек.
 *
 * parseFeed(xml) возвращает [{ link, title, body, published }]:
 * - link — адрес статьи без меток utm_*;
 * - title и body — чистый текст без HTML, body обрезан до 3000 символов;
 * - published — время публикации в секундах Unix или null, если в ленте его нет.
 * Записи без ссылки или заголовка пропускаются.
 */

const BODY_LIMIT = 3000;
const RAW_BODY_LIMIT = 8000;

export function parseFeed(xml, limit = Infinity) {
  const text = String(xml || "");
  const items = [];

  // разбираем только первые limit записей: у OpenAI и Josh Bersin в ленте
  // сотни статей, а процессорное время на бесплатном тарифе ограничено
  for (const block of blocks(text, "item", limit)) {
    const guid = tagWithAttrs(block, "guid");
    const guidLink =
      guid && guid.attrs.ispermalink !== "false" && /^https?:\/\//i.test(clean(guid.value))
        ? clean(guid.value)
        : "";
    items.push({
      link: clean(tag(block, "link")) || guidLink,
      title: tag(block, "title"),
      body: tag(block, "content:encoded", RAW_BODY_LIMIT) || tag(block, "description", RAW_BODY_LIMIT),
      date: tag(block, "pubDate") || tag(block, "dc:date") || tag(block, "published"),
    });
  }

  // Atom: записи называются entry; в RSS их не бывает, лишний проход не нужен
  for (const block of items.length ? [] : blocks(text, "entry", limit)) {
    items.push({
      link: atomLink(block),
      title: tag(block, "title"),
      body: tag(block, "content", RAW_BODY_LIMIT) || tag(block, "summary", RAW_BODY_LIMIT),
      date: tag(block, "published") || tag(block, "updated") || tag(block, "dc:date"),
    });
  }

  return items
    .map((item) => ({
      link: cleanLink(item.link),
      title: toText(item.title),
      body: toText(item.body).slice(0, BODY_LIMIT),
      published: parseDate(item.date),
    }))
    .filter((item) => item.link && item.title);
}

// ------------------------------------------------------------------ XML

function blocks(xml, name, limit) {
  const re = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, "gi");
  const found = [];
  let m;
  while (found.length < limit && (m = re.exec(xml))) found.push(m[1]);
  return found;
}

/**
 * Содержимое тега. limit обрезает сырую разметку ещё до раскодирования: многие ленты
 * кладут статью целиком (десятки КБ HTML), а на пересказ нужно 3000 символов текста —
 * чистить остальное значит зря тратить процессорное время, которое на бесплатном тарифе
 * Cloudflare ограничено 10 мс.
 */
function tag(block, name, limit) {
  const found = tagWithAttrs(block, name, limit);
  return found ? found.value : "";
}

function tagWithAttrs(block, name, limit = Infinity) {
  const re = new RegExp(`<${escapeRe(name)}(\\s[^>]*)?>([\\s\\S]*?)</${escapeRe(name)}>`, "i");
  const m = block.match(re);
  if (!m) return null;
  return { attrs: attrs(m[1] || ""), value: unwrapCdata(m[2].slice(0, limit)) };
}

/** В Atom ссылка лежит в атрибуте: <link rel="alternate" href="…"/>. */
function atomLink(block) {
  const links = [...block.matchAll(/<link\b([^>]*?)\/?>/gi)].map((m) => attrs(m[1]));
  const best =
    links.find((a) => a.href && (!a.rel || a.rel === "alternate")) || links.find((a) => a.href);
  return best ? decodeEntities(best.href) : "";
}

function attrs(source) {
  const result = {};
  for (const m of source.matchAll(/([\w:-]+)\s*=\s*("([^"]*)"|'([^']*)')/g)) {
    result[m[1].toLowerCase()] = m[3] ?? m[4];
  }
  return result;
}

function unwrapCdata(value) {
  // внутри CDATA лежит сырой HTML, снаружи — текст, закодированный сущностями
  if (!value.includes("<![CDATA[")) return decodeEntities(value);
  // CDATA может быть обрезан лимитом — тогда он заканчивается концом строки, а не «]]>»
  return value.replace(/<!\[CDATA\[([\s\S]*?)(?:\]\]>|$)|([^<]+|<)/g, (_, cdata, plain) =>
    cdata !== undefined ? cdata : decodeEntities(plain),
  );
}

function escapeRe(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// ------------------------------------------------------------------ текст

const NAMED = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ",
  ndash: "–", mdash: "—", hellip: "…", laquo: "«", raquo: "»",
  lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", bull: "•", middot: "·",
  copy: "©", reg: "®", trade: "™", euro: "€", pound: "£", shy: "",
};

export function decodeEntities(text) {
  return String(text).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, code) => {
    if (code[0] === "#") {
      const n = code[1].toLowerCase() === "x" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
    }
    const named = NAMED[code.toLowerCase()];
    return named !== undefined ? named : m;
  });
}

/**
 * HTML → одна строка чистого текста.
 * Сырая разметка бывает обрезана лимитом посреди <style> или тега с длинным атрибутом
 * (MarkTechPost кладёт в <iframe srcdoc="…"> целую страницу), поэтому незакрытые
 * комментарий, <script>, <style> удаляются до конца строки, а оборванный тег — в хвосте.
 */
export function toText(html) {
  return decodeEntities(
    String(html || "")
      .replace(/<!--[\s\S]*?(?:-->|$)/g, " ")
      .replace(/<(script|style)\b[\s\S]*?(?:<\/\1>|$)/gi, " ")
      .replace(/<br\s*\/?>|<\/(p|div|li|h\d)>/gi, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/<[a-z!/][^>]*$/i, " "),
  )
    .replace(/\s+/g, " ")
    .trim();
}

/** Убирает метки utm_*: иначе смена меток превращает старую статью в «новую». */
export function cleanLink(link) {
  const raw = clean(link);
  if (!raw) return "";
  // адрес без меток не трогаем: пересборка URL могла бы поменять ключ уже сохранённой статьи
  if (!/[?&]utm_/i.test(raw)) return raw;
  try {
    const url = new URL(raw);
    for (const key of [...url.searchParams.keys()]) {
      if (key.toLowerCase().startsWith("utm_")) url.searchParams.delete(key);
    }
    return url.toString();
  } catch {
    return raw;
  }
}

function clean(value) {
  return String(value || "").trim();
}

function parseDate(value) {
  const text = clean(toText(value));
  if (!text) return null;
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}
