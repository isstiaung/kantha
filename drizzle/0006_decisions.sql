CREATE TABLE `decisions` (
	`id` text PRIMARY KEY NOT NULL,
	`seq` integer NOT NULL,
	`kind` text NOT NULL,
	`payload` text NOT NULL,
	`requires` text NOT NULL,
	`recorded_at` text NOT NULL,
	`status` text NOT NULL,
	`message` text,
	`applied_at` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `decisions_seq_uidx` ON `decisions` (`seq`);