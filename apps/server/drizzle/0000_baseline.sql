CREATE TABLE `households` (
	`id` char(36) NOT NULL,
	`name` varchar(64) NOT NULL,
	`timezone` varchar(64) NOT NULL DEFAULT 'Asia/Shanghai',
	`created_at` datetime(3) NOT NULL DEFAULT (now(3)),
	`closed_at` datetime(3),
	CONSTRAINT `households_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `invites` (
	`token` varchar(64) NOT NULL,
	`household_id` char(36) NOT NULL,
	`inviter_id` char(36) NOT NULL,
	`created_at` datetime(3) NOT NULL DEFAULT (now(3)),
	`expires_at` datetime(3) NOT NULL,
	CONSTRAINT `invites_token` PRIMARY KEY(`token`)
);
--> statement-breakpoint
CREATE TABLE `memberships` (
	`household_id` char(36) NOT NULL,
	`user_id` char(36) NOT NULL,
	`is_cook` boolean NOT NULL DEFAULT false,
	`is_owner` boolean NOT NULL DEFAULT false,
	`joined_at` datetime(3) NOT NULL DEFAULT (now(3)),
	`left_at` datetime(3),
	`removed_at` datetime(3),
	`owner_flag` tinyint GENERATED ALWAYS AS ((case when `is_owner` and `left_at` is null then 1 end)) VIRTUAL,
	CONSTRAINT `memberships_household_id_user_id_pk` PRIMARY KEY(`household_id`,`user_id`),
	CONSTRAINT `memberships_one_owner` UNIQUE(`household_id`,`owner_flag`)
);
--> statement-breakpoint
CREATE TABLE `sessions` (
	`token_hash` varchar(64) NOT NULL,
	`user_id` char(36) NOT NULL,
	`expires_at` datetime(3) NOT NULL,
	CONSTRAINT `sessions_token_hash` PRIMARY KEY(`token_hash`)
);
--> statement-breakpoint
CREATE TABLE `users` (
	`id` char(36) NOT NULL,
	`openid` varchar(64) NOT NULL,
	`nickname` varchar(64),
	`avatar_image_id` char(36),
	`created_at` datetime(3) NOT NULL DEFAULT (now(3)),
	CONSTRAINT `users_id` PRIMARY KEY(`id`),
	CONSTRAINT `users_openid_unique` UNIQUE(`openid`)
);
--> statement-breakpoint
CREATE TABLE `dish_categories` (
	`id` char(36) NOT NULL,
	`household_id` char(36) NOT NULL,
	`name` varchar(32) NOT NULL,
	`sort_order` int NOT NULL,
	CONSTRAINT `dish_categories_id` PRIMARY KEY(`id`),
	CONSTRAINT `dish_categories_household_id_id_unique` UNIQUE(`household_id`,`id`),
	CONSTRAINT `dish_categories_household_id_name_unique` UNIQUE(`household_id`,`name`)
);
--> statement-breakpoint
CREATE TABLE `dish_revision_images` (
	`household_id` char(36) NOT NULL,
	`revision_id` char(36) NOT NULL,
	`image_id` char(36) NOT NULL,
	`position` int,
	CONSTRAINT `dish_revision_images_revision_id_image_id_pk` PRIMARY KEY(`revision_id`,`image_id`),
	CONSTRAINT `dish_revision_images_position_unique` UNIQUE(`revision_id`,`position`),
	CONSTRAINT `dish_revision_images_position_range` CHECK(`dish_revision_images`.`position` between 0 and 8)
);
--> statement-breakpoint
CREATE TABLE `dish_revisions` (
	`id` char(36) NOT NULL,
	`household_id` char(36) NOT NULL,
	`dish_id` char(36) NOT NULL,
	`name` varchar(64) NOT NULL,
	`description` text NOT NULL DEFAULT (''),
	`ingredients` json NOT NULL,
	`steps` json NOT NULL,
	`status` enum('pending','approved','blocked') NOT NULL DEFAULT 'pending',
	`created_at` datetime(3) NOT NULL DEFAULT (now(3)),
	CONSTRAINT `dish_revisions_id` PRIMARY KEY(`id`),
	CONSTRAINT `dish_revisions_dish_id_id_unique` UNIQUE(`dish_id`,`id`),
	CONSTRAINT `dish_revisions_household_id_id_unique` UNIQUE(`household_id`,`id`)
);
--> statement-breakpoint
CREATE TABLE `dishes` (
	`id` char(36) NOT NULL,
	`household_id` char(36) NOT NULL,
	`author_id` char(36) NOT NULL,
	`listing` enum('listed','unlisted') NOT NULL DEFAULT 'listed',
	`published_revision_id` char(36),
	`latest_revision_id` char(36),
	`category_id` char(36),
	`created_at` datetime(3) NOT NULL DEFAULT (now(3)),
	CONSTRAINT `dishes_id` PRIMARY KEY(`id`),
	CONSTRAINT `dishes_household_id_id_unique` UNIQUE(`household_id`,`id`)
);
--> statement-breakpoint
CREATE TABLE `images` (
	`id` char(36) NOT NULL,
	`household_id` char(36),
	`owner_id` char(36) NOT NULL,
	`purpose` enum('dish','avatar') NOT NULL,
	`object_key` varchar(255) NOT NULL,
	`check_status` enum('uploading','checking','pass','blocked') NOT NULL DEFAULT 'uploading',
	`trace_id` varchar(128),
	`submitted_at` datetime(3),
	`created_at` datetime(3) NOT NULL DEFAULT (now(3)),
	CONSTRAINT `images_id` PRIMARY KEY(`id`),
	CONSTRAINT `images_object_key_unique` UNIQUE(`object_key`),
	CONSTRAINT `images_trace_id_unique` UNIQUE(`trace_id`),
	CONSTRAINT `images_household_id_id_unique` UNIQUE(`household_id`,`id`),
	CONSTRAINT `images_dish_has_household` CHECK((`images`.`purpose` = 'dish') = (`images`.`household_id` is not null))
);
--> statement-breakpoint
CREATE TABLE `notification_outbox` (
	`id` bigint AUTO_INCREMENT NOT NULL,
	`user_id` char(36) NOT NULL,
	`household_id` char(36) NOT NULL,
	`meal_id` char(36) NOT NULL,
	`template_type` enum('order_rejected','meal_time_changed','meal_cancelled','meal_served','meal_claimed') NOT NULL,
	`payload` json NOT NULL,
	`page_path` varchar(255) NOT NULL,
	`status` enum('pending','sent','skipped','failed') NOT NULL DEFAULT 'pending',
	`attempts` int NOT NULL DEFAULT 0,
	`grant_reserved` boolean NOT NULL DEFAULT false,
	`created_at` datetime(3) NOT NULL DEFAULT (now(3)),
	`processed_at` datetime(3),
	CONSTRAINT `notification_outbox_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `subscription_grants` (
	`user_id` char(36) NOT NULL,
	`template_type` enum('order_rejected','meal_time_changed','meal_cancelled','meal_served','meal_claimed') NOT NULL,
	`remaining` int NOT NULL DEFAULT 0,
	CONSTRAINT `subscription_grants_user_id_template_type_pk` PRIMARY KEY(`user_id`,`template_type`),
	CONSTRAINT `subscription_grants_remaining_nonneg` CHECK(`subscription_grants`.`remaining` >= 0)
);
--> statement-breakpoint
CREATE TABLE `meals` (
	`id` char(36) NOT NULL,
	`household_id` char(36) NOT NULL,
	`date` date NOT NULL,
	`slot` enum('breakfast','lunch','dinner') NOT NULL,
	`expected_at` datetime(3) NOT NULL,
	`status` enum('pending_claim','open','locked','served','cancelled','expired') NOT NULL DEFAULT 'pending_claim',
	`initiator_id` char(36) NOT NULL,
	`cook_id` char(36),
	`cancel_reason` text,
	`created_at` datetime(3) NOT NULL DEFAULT (now(3)),
	`active_slot` tinyint GENERATED ALWAYS AS ((case when `status` not in ('cancelled', 'expired') then 1 end)) VIRTUAL,
	CONSTRAINT `meals_id` PRIMARY KEY(`id`),
	CONSTRAINT `meals_household_id_id_unique` UNIQUE(`household_id`,`id`),
	CONSTRAINT `meals_active_per_slot` UNIQUE(`household_id`,`date`,`slot`,`active_slot`)
);
--> statement-breakpoint
CREATE TABLE `order_items` (
	`id` char(36) NOT NULL,
	`household_id` char(36) NOT NULL,
	`meal_id` char(36) NOT NULL,
	`dish_id` char(36) NOT NULL,
	`orderer_id` char(36) NOT NULL,
	`note` varchar(255),
	`status` enum('submitted','accepted','rejected','withdrawn','completed','void') NOT NULL DEFAULT 'submitted',
	`reject_reason` varchar(255),
	`created_at` datetime(3) NOT NULL DEFAULT (now(3)),
	CONSTRAINT `order_items_id` PRIMARY KEY(`id`),
	CONSTRAINT `order_items_household_id_id_unique` UNIQUE(`household_id`,`id`)
);
--> statement-breakpoint
CREATE TABLE `reviews` (
	`id` char(36) NOT NULL,
	`household_id` char(36) NOT NULL,
	`order_item_id` char(36) NOT NULL,
	`dish_id` char(36) NOT NULL,
	`author_id` char(36) NOT NULL,
	`rating` smallint NOT NULL,
	`text` text,
	`created_at` datetime(3) NOT NULL DEFAULT (now(3)),
	`updated_at` datetime(3) NOT NULL DEFAULT (now(3)),
	CONSTRAINT `reviews_id` PRIMARY KEY(`id`),
	CONSTRAINT `reviews_order_item_id_unique` UNIQUE(`order_item_id`),
	CONSTRAINT `reviews_rating_range` CHECK(`reviews`.`rating` between 1 and 5)
);
--> statement-breakpoint
CREATE TABLE `job_runs` (
	`name` varchar(64) NOT NULL,
	`last_run_at` datetime(3) NOT NULL,
	CONSTRAINT `job_runs_name` PRIMARY KEY(`name`)
);
--> statement-breakpoint
ALTER TABLE `invites` ADD CONSTRAINT `invites_household_id_households_id_fk` FOREIGN KEY (`household_id`) REFERENCES `households`(`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `invites` ADD CONSTRAINT `invites_inviter_id_users_id_fk` FOREIGN KEY (`inviter_id`) REFERENCES `users`(`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `memberships` ADD CONSTRAINT `memberships_household_id_households_id_fk` FOREIGN KEY (`household_id`) REFERENCES `households`(`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `memberships` ADD CONSTRAINT `memberships_user_id_users_id_fk` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `sessions` ADD CONSTRAINT `sessions_user_id_users_id_fk` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `users` ADD CONSTRAINT `users_avatar_image_id_images_id_fk` FOREIGN KEY (`avatar_image_id`) REFERENCES `images`(`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `dish_categories` ADD CONSTRAINT `dish_categories_household_id_households_id_fk` FOREIGN KEY (`household_id`) REFERENCES `households`(`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `dish_revision_images` ADD CONSTRAINT `dish_revision_images_revision_fk` FOREIGN KEY (`household_id`,`revision_id`) REFERENCES `dish_revisions`(`household_id`,`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `dish_revision_images` ADD CONSTRAINT `dish_revision_images_image_fk` FOREIGN KEY (`household_id`,`image_id`) REFERENCES `images`(`household_id`,`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `dish_revisions` ADD CONSTRAINT `dish_revisions_dish_fk` FOREIGN KEY (`household_id`,`dish_id`) REFERENCES `dishes`(`household_id`,`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `dishes` ADD CONSTRAINT `dishes_household_id_households_id_fk` FOREIGN KEY (`household_id`) REFERENCES `households`(`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `dishes` ADD CONSTRAINT `dishes_author_id_users_id_fk` FOREIGN KEY (`author_id`) REFERENCES `users`(`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `dishes` ADD CONSTRAINT `dishes_published_revision_fk` FOREIGN KEY (`id`,`published_revision_id`) REFERENCES `dish_revisions`(`dish_id`,`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `dishes` ADD CONSTRAINT `dishes_latest_revision_fk` FOREIGN KEY (`id`,`latest_revision_id`) REFERENCES `dish_revisions`(`dish_id`,`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `dishes` ADD CONSTRAINT `dishes_category_fk` FOREIGN KEY (`household_id`,`category_id`) REFERENCES `dish_categories`(`household_id`,`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `images` ADD CONSTRAINT `images_household_id_households_id_fk` FOREIGN KEY (`household_id`) REFERENCES `households`(`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `images` ADD CONSTRAINT `images_owner_id_users_id_fk` FOREIGN KEY (`owner_id`) REFERENCES `users`(`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `notification_outbox` ADD CONSTRAINT `notification_outbox_user_id_users_id_fk` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `notification_outbox` ADD CONSTRAINT `notification_outbox_household_id_households_id_fk` FOREIGN KEY (`household_id`) REFERENCES `households`(`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `subscription_grants` ADD CONSTRAINT `subscription_grants_user_id_users_id_fk` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `meals` ADD CONSTRAINT `meals_household_id_households_id_fk` FOREIGN KEY (`household_id`) REFERENCES `households`(`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `meals` ADD CONSTRAINT `meals_initiator_id_users_id_fk` FOREIGN KEY (`initiator_id`) REFERENCES `users`(`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `meals` ADD CONSTRAINT `meals_cook_id_users_id_fk` FOREIGN KEY (`cook_id`) REFERENCES `users`(`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `order_items` ADD CONSTRAINT `order_items_household_id_households_id_fk` FOREIGN KEY (`household_id`) REFERENCES `households`(`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `order_items` ADD CONSTRAINT `order_items_orderer_id_users_id_fk` FOREIGN KEY (`orderer_id`) REFERENCES `users`(`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `order_items` ADD CONSTRAINT `order_items_meal_fk` FOREIGN KEY (`household_id`,`meal_id`) REFERENCES `meals`(`household_id`,`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `order_items` ADD CONSTRAINT `order_items_dish_fk` FOREIGN KEY (`household_id`,`dish_id`) REFERENCES `dishes`(`household_id`,`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `reviews` ADD CONSTRAINT `reviews_household_id_households_id_fk` FOREIGN KEY (`household_id`) REFERENCES `households`(`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `reviews` ADD CONSTRAINT `reviews_author_id_users_id_fk` FOREIGN KEY (`author_id`) REFERENCES `users`(`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `reviews` ADD CONSTRAINT `reviews_order_item_fk` FOREIGN KEY (`household_id`,`order_item_id`) REFERENCES `order_items`(`household_id`,`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `reviews` ADD CONSTRAINT `reviews_dish_fk` FOREIGN KEY (`household_id`,`dish_id`) REFERENCES `dishes`(`household_id`,`id`) ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `memberships_by_user` ON `memberships` (`user_id`);--> statement-breakpoint
CREATE INDEX `sessions_by_expires_at` ON `sessions` (`expires_at`);--> statement-breakpoint
CREATE INDEX `dish_revision_images_by_image` ON `dish_revision_images` (`image_id`);--> statement-breakpoint
CREATE INDEX `dishes_by_category` ON `dishes` (`household_id`,`category_id`);--> statement-breakpoint
CREATE INDEX `images_by_check_status` ON `images` (`check_status`,`submitted_at`);--> statement-breakpoint
CREATE INDEX `notification_outbox_by_status` ON `notification_outbox` (`status`,`id`);--> statement-breakpoint
CREATE INDEX `meals_by_expected_at` ON `meals` (`household_id`,`expected_at`);--> statement-breakpoint
CREATE INDEX `meals_by_status_expected_at` ON `meals` (`status`,`expected_at`);--> statement-breakpoint
CREATE INDEX `order_items_by_meal` ON `order_items` (`meal_id`);--> statement-breakpoint
CREATE INDEX `reviews_by_dish` ON `reviews` (`dish_id`,`created_at`);