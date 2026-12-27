CREATE TABLE `tax_documents` (
	`id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`fy` integer NOT NULL,
	`as_of` text,
	`form` text,
	`filing` text,
	`filed_on` text,
	`regime` text,
	`entries` text NOT NULL,
	`import_batch_id` text NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`import_batch_id`) REFERENCES `import_batches`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `tax_documents_kind_fy_idx` ON `tax_documents` (`kind`,`fy`);--> statement-breakpoint
CREATE INDEX `tax_documents_batch_idx` ON `tax_documents` (`import_batch_id`);