CREATE TRIGGER `trophy_shared_insert` BEFORE INSERT ON `trophy`
WHEN NEW.revoked_at IS NULL
BEGIN
	SELECT RAISE(ABORT, 'trophy: every holder of a shared rank must carry shared = 1')
	WHERE EXISTS (
		SELECT 1 FROM trophy
		WHERE season_id = NEW.season_id AND rank = NEW.rank AND revoked_at IS NULL
			AND shared <> NEW.shared
	);
END;--> statement-breakpoint
CREATE TRIGGER `trophy_shared_update` BEFORE UPDATE OF season_id, rank, shared, revoked_at ON `trophy`
WHEN NEW.revoked_at IS NULL
BEGIN
	SELECT RAISE(ABORT, 'trophy: every holder of a shared rank must carry shared = 1')
	WHERE EXISTS (
		SELECT 1 FROM trophy
		WHERE id <> NEW.id AND season_id = NEW.season_id AND rank = NEW.rank AND revoked_at IS NULL
			AND shared <> NEW.shared
	);
END;
