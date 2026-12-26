-- Store lossless pixel dimensions parsed on upload (NULL for legacy assets)

ALTER TABLE assets ADD COLUMN width INTEGER;
ALTER TABLE assets ADD COLUMN height INTEGER;
