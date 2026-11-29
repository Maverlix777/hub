CREATE TABLE promo_click_counts (
  day_utc TEXT NOT NULL CHECK (day_utc GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  app TEXT NOT NULL CHECK (app IN ('doktor', 'mera', 'detailscan', 'cozyblocks')),
  source TEXT NOT NULL CHECK (
    source = 'site' OR (source = 'test' AND app = 'doktor') OR
    (length(source) = 27 AND source GLOB 'yt-UC*' AND source NOT GLOB '*[^A-Za-z0-9_-]*')
  ),
  raw_count INTEGER NOT NULL CHECK (raw_count >= 0),
  likely_human_count INTEGER NOT NULL CHECK (
    likely_human_count >= 0 AND likely_human_count <= raw_count AND (source <> 'test' OR likely_human_count = 0)
  ),
  PRIMARY KEY (day_utc, app, source)
) WITHOUT ROWID, STRICT;

CREATE VIEW promo_click_report AS
SELECT day_utc, app, source, raw_count, likely_human_count
FROM promo_click_counts WHERE source <> 'test';
