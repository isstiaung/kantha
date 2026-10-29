CREATE TABLE `fund_events` (
	`id` text PRIMARY KEY NOT NULL,
	`instrument_id` text NOT NULL,
	`account_id` text NOT NULL,
	`kind` text NOT NULL,
	`date` text NOT NULL,
	`params` text DEFAULT '{}' NOT NULL,
	`note` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`instrument_id`) REFERENCES `instruments`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`account_id`) REFERENCES `accounts`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `fund_events_instrument_idx` ON `fund_events` (`instrument_id`,`date`);--> statement-breakpoint
CREATE INDEX `fund_events_account_idx` ON `fund_events` (`account_id`);