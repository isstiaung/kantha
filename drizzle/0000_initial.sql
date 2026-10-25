CREATE TABLE `accounts` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`institution` text NOT NULL,
	`type` text NOT NULL,
	`currency` text NOT NULL,
	`country` text NOT NULL,
	`status` text DEFAULT 'active' NOT NULL,
	`opened_at` text,
	`closed_at` text,
	`notes` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `checkpoints` (
	`id` text PRIMARY KEY NOT NULL,
	`account_id` text NOT NULL,
	`date` text NOT NULL,
	`kind` text NOT NULL,
	`instrument_id` text,
	`quantity` text,
	`value` text,
	`currency` text NOT NULL,
	`source` text NOT NULL,
	`import_batch_id` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`account_id`) REFERENCES `accounts`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`instrument_id`) REFERENCES `instruments`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`import_batch_id`) REFERENCES `import_batches`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `checkpoints_acct_date_idx` ON `checkpoints` (`account_id`,`date`);--> statement-breakpoint
CREATE TABLE `fx_rates` (
	`base` text NOT NULL,
	`quote` text NOT NULL,
	`date` text NOT NULL,
	`rate` text NOT NULL,
	`source` text NOT NULL,
	PRIMARY KEY(`base`, `quote`, `date`)
);
--> statement-breakpoint
CREATE TABLE `goal_links` (
	`id` text PRIMARY KEY NOT NULL,
	`goal_id` text NOT NULL,
	`account_id` text,
	`instrument_id` text,
	`allocation_pct` text NOT NULL,
	FOREIGN KEY (`goal_id`) REFERENCES `goals`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`account_id`) REFERENCES `accounts`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`instrument_id`) REFERENCES `instruments`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `goals` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`target_amount` text NOT NULL,
	`target_date` text NOT NULL,
	`expected_return_pct` text NOT NULL,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `import_batches` (
	`id` text PRIMARY KEY NOT NULL,
	`source` text NOT NULL,
	`account_id` text,
	`filename` text NOT NULL,
	`sha256` text NOT NULL,
	`stored_path` text,
	`row_count` integer NOT NULL,
	`params` text DEFAULT '{}' NOT NULL,
	`imported_at` text NOT NULL,
	FOREIGN KEY (`account_id`) REFERENCES `accounts`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `import_presets` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`account_id` text,
	`mapping` text NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`account_id`) REFERENCES `accounts`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `instrument_aliases` (
	`source` text NOT NULL,
	`raw_identifier` text NOT NULL,
	`instrument_id` text NOT NULL,
	PRIMARY KEY(`source`, `raw_identifier`),
	FOREIGN KEY (`instrument_id`) REFERENCES `instruments`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `instruments` (
	`id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`name` text NOT NULL,
	`symbol` text,
	`isin` text,
	`exchange` text,
	`currency` text NOT NULL,
	`asset_class` text NOT NULL,
	`sub_class` text,
	`geography` text NOT NULL,
	`liquidity` text DEFAULT 'liquid' NOT NULL,
	`identifiers` text DEFAULT '{}' NOT NULL,
	`price_source` text,
	`manual_valued` integer DEFAULT false NOT NULL,
	`notes` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `instruments_isin_idx` ON `instruments` (`isin`);--> statement-breakpoint
CREATE INDEX `instruments_symbol_idx` ON `instruments` (`symbol`);--> statement-breakpoint
CREATE TABLE `prices` (
	`instrument_id` text NOT NULL,
	`date` text NOT NULL,
	`price` text NOT NULL,
	`currency` text NOT NULL,
	`source` text NOT NULL,
	PRIMARY KEY(`instrument_id`, `date`),
	FOREIGN KEY (`instrument_id`) REFERENCES `instruments`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `settings` (
	`key` text PRIMARY KEY NOT NULL,
	`value` text NOT NULL,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `targets` (
	`dimension` text NOT NULL,
	`key` text NOT NULL,
	`target_pct` text NOT NULL,
	PRIMARY KEY(`dimension`, `key`)
);
--> statement-breakpoint
CREATE TABLE `transactions` (
	`id` text PRIMARY KEY NOT NULL,
	`account_id` text NOT NULL,
	`instrument_id` text,
	`type` text NOT NULL,
	`trade_date` text NOT NULL,
	`trade_at` text,
	`quantity` text,
	`price` text,
	`amount` text NOT NULL,
	`fees` text NOT NULL,
	`taxes` text NOT NULL,
	`currency` text NOT NULL,
	`fx_rate_to_inr` text,
	`narration` text,
	`notes` text,
	`group_id` text,
	`flow_class` text,
	`import_batch_id` text,
	`source_row_hash` text,
	`raw` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`account_id`) REFERENCES `accounts`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`instrument_id`) REFERENCES `instruments`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`import_batch_id`) REFERENCES `import_batches`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `txn_account_date_idx` ON `transactions` (`account_id`,`trade_date`);--> statement-breakpoint
CREATE INDEX `txn_instrument_date_idx` ON `transactions` (`instrument_id`,`trade_date`);--> statement-breakpoint
CREATE UNIQUE INDEX `txn_source_hash_uidx` ON `transactions` (`source_row_hash`);--> statement-breakpoint
CREATE TABLE `transfer_links` (
	`id` text PRIMARY KEY NOT NULL,
	`out_txn_id` text NOT NULL,
	`in_txn_id` text NOT NULL,
	`confidence` text NOT NULL,
	`confirmed` integer DEFAULT false NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`out_txn_id`) REFERENCES `transactions`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`in_txn_id`) REFERENCES `transactions`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `valuations` (
	`id` text PRIMARY KEY NOT NULL,
	`account_id` text NOT NULL,
	`instrument_id` text,
	`date` text NOT NULL,
	`value` text NOT NULL,
	`currency` text NOT NULL,
	`note` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`account_id`) REFERENCES `accounts`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`instrument_id`) REFERENCES `instruments`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `valuations_acct_date_idx` ON `valuations` (`account_id`,`instrument_id`,`date`);