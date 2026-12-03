DROP TABLE IF EXISTS `subscription_grants`;
--> statement-breakpoint
CREATE TABLE `subscription_grants` (
	`user_id` char(36) NOT NULL,
	`template_id` varchar(64) NOT NULL,
	`remaining` int NOT NULL DEFAULT 0,
	CONSTRAINT `subscription_grants_user_id_template_id_pk` PRIMARY KEY(`user_id`,`template_id`),
	CONSTRAINT `subscription_grants_remaining_nonneg` CHECK(`subscription_grants`.`remaining` >= 0)
);
--> statement-breakpoint
ALTER TABLE `subscription_grants` ADD CONSTRAINT `subscription_grants_user_id_users_id_fk` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE no action ON UPDATE no action;
