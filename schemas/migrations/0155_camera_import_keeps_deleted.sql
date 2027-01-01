-- The import's record of a photo outlives the photo, so a photo deleted here
-- is not imported again.
-- running build: camera_reel.imported_images.imported_images_id_fkey it writes a record with its photo and never deletes one itself
ALTER TABLE IF EXISTS camera_reel.imported_images
    DROP CONSTRAINT IF EXISTS imported_images_id_fkey;
