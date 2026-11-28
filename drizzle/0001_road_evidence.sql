CREATE TABLE `road_evidence` (
  `id` text PRIMARY KEY NOT NULL,
  `segment_hash` text,
  `start_lng` real NOT NULL,
  `start_lat` real NOT NULL,
  `end_lng` real NOT NULL,
  `end_lat` real NOT NULL,
  `material` text,
  `status` text NOT NULL CHECK (`status` IN ('pending', 'verified', 'rejected')),
  `source` text NOT NULL,
  `confidence` real NOT NULL CHECK (`confidence` >= 0 AND `confidence` <= 1),
  `observed_at` text,
  `ingested_at` text NOT NULL,
  `gps_evidence` text
);
--> statement-breakpoint
CREATE INDEX `road_evidence_status_idx` ON `road_evidence` (`status`);
