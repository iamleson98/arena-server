CREATE TRIGGER `audit_log_no_update` BEFORE UPDATE ON `audit_log`
BEGIN
	SELECT RAISE(ABORT, 'audit_log is append-only: UPDATE forbidden');
END;--> statement-breakpoint
CREATE TRIGGER `audit_log_no_delete` BEFORE DELETE ON `audit_log`
BEGIN
	SELECT RAISE(ABORT, 'audit_log is append-only: DELETE forbidden');
END;--> statement-breakpoint
CREATE TRIGGER `audit_log_chain` BEFORE INSERT ON `audit_log`
BEGIN
	SELECT RAISE(ABORT, 'audit_log: prev_hash must equal the hash of the previous row')
	WHERE NEW.prev_hash <> COALESCE(
		(SELECT hash FROM audit_log ORDER BY seq DESC LIMIT 1),
		'0000000000000000000000000000000000000000000000000000000000000000'
	);
END;
