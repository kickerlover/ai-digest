CREATE TABLE IF NOT EXISTS news(
    link TEXT PRIMARY KEY,
    source TEXT,
    title TEXT,
    body TEXT,
    ru_title TEXT,
    ru_summary TEXT,
    added INTEGER,
    sent INTEGER DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_news_sent ON news(sent, added);
