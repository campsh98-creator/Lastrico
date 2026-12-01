CREATE TABLE `road_surface_predictions` (
	`id` text PRIMARY KEY NOT NULL,
	`area` text NOT NULL,
	`tile_key` text NOT NULL,
	`osm_way_id` integer,
	`segment_hash` text,
	`start_lng` real NOT NULL,
	`start_lat` real NOT NULL,
	`end_lng` real NOT NULL,
	`end_lat` real NOT NULL,
	`material` text,
	`verification_status` text NOT NULL,
	`confidence` real NOT NULL,
	`source` text NOT NULL,
	`model_version` text NOT NULL,
	`imagery_license` text NOT NULL,
	`image_count` integer DEFAULT 0 NOT NULL,
	`observed_at` text,
	`ingested_at` text NOT NULL,
	CONSTRAINT "road_surface_predictions_status_check" CHECK("road_surface_predictions"."verification_status" IN ('probable', 'unknown', 'rejected')),
	CONSTRAINT "road_surface_predictions_confidence_check" CHECK("road_surface_predictions"."confidence" >= 0 AND "road_surface_predictions"."confidence" <= 1)
);
--> statement-breakpoint
CREATE INDEX `road_surface_predictions_probable_tile_idx` ON `road_surface_predictions` (`area`,`tile_key`,`confidence`,`id`) WHERE "road_surface_predictions"."verification_status" = 'probable';--> statement-breakpoint
CREATE TABLE `road_surface_tiles` (
	`area` text NOT NULL,
	`tile_key` text NOT NULL,
	`payload` text NOT NULL,
	`segment_count` integer NOT NULL,
	`known_meters` integer NOT NULL,
	`unknown_meters` integer NOT NULL,
	`source` text NOT NULL,
	`license` text NOT NULL,
	`source_timestamp` text,
	`ingested_at` text NOT NULL,
	PRIMARY KEY(`area`, `tile_key`),
	CONSTRAINT "road_surface_tiles_payload_len_check" CHECK(length("road_surface_tiles"."payload") <= 950000)
);
