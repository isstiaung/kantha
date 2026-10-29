CREATE TABLE `reported_lots` (
	`id` text PRIMARY KEY NOT NULL,
	`account_id` text NOT NULL,
	`instrument_id` text,
	`import_batch_id` text,
	`symbol` text,
	`isin` text,
	`section` text NOT NULL,
	`entry_date` text NOT NULL,
	`exit_date` text NOT NULL,
	`quantity` text NOT NULL,
	`buy_value` text NOT NULL,
	`sell_value` text NOT NULL,
	`source` text NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`account_id`) REFERENCES `accounts`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`instrument_id`) REFERENCES `instruments`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`import_batch_id`) REFERENCES `import_batches`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `reported_lots_acct_idx` ON `reported_lots` (`account_id`,`instrument_id`,`entry_date`);