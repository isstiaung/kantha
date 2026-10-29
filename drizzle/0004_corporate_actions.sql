CREATE TABLE `corporate_actions` (
	`id` text PRIMARY KEY NOT NULL,
	`instrument_id` text NOT NULL,
	`date` text NOT NULL,
	`kind` text NOT NULL,
	`ratio` text NOT NULL,
	`source` text NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`instrument_id`) REFERENCES `instruments`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `corporate_actions_uidx` ON `corporate_actions` (`instrument_id`,`date`,`kind`);