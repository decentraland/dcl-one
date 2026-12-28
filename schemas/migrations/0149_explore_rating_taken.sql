-- Whether the place took the rating. NULL: written before this column.
ALTER TABLE IF EXISTS explore.place_content_ratings ADD COLUMN IF NOT EXISTS taken boolean;
