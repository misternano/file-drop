-- Record where a drop came from. (links.submitter_name is no longer written — the
-- recipient form only has a description now — but it's kept so old rows survive.)
ALTER TABLE links ADD COLUMN submitter_ip TEXT;
ALTER TABLE links ADD COLUMN submitter_country TEXT;
ALTER TABLE files ADD COLUMN uploader_ip TEXT;
