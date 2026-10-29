CREATE TABLE `reported_income` (
	`id` text PRIMARY KEY NOT NULL,
	`account_id` text NOT NULL,
	`instrument_id` text,
	`import_batch_id` text,
	`kind` text NOT NULL,
	`date` text NOT NULL,
	`quantity` text,
	`per_unit` text,
	`amount` text NOT NULL,
	`currency` text NOT NULL,
	`symbol` text,
	`isin` text,
	`source` text NOT NULL,
	`matched_txn_id` text,
	`matched_prior_type` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`account_id`) REFERENCES `accounts`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`instrument_id`) REFERENCES `instruments`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`import_batch_id`) REFERENCES `import_batches`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`matched_txn_id`) REFERENCES `transactions`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `reported_income_acct_date_idx` ON `reported_income` (`account_id`,`date`);--> statement-breakpoint
CREATE INDEX `reported_income_txn_idx` ON `reported_income` (`matched_txn_id`);