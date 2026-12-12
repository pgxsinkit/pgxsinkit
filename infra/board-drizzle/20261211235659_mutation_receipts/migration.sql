CREATE SCHEMA "pgxsinkit_private";
--> statement-breakpoint
CREATE TABLE "pgxsinkit_private"."pgxsinkit_mutation_receipts" (
	"scope_hash" text,
	"mutation_id" text,
	"intent_hash" text NOT NULL,
	"acknowledgement" jsonb NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pgxsinkit_mutation_receipts_pkey" PRIMARY KEY("scope_hash","mutation_id")
);
--> statement-breakpoint
ALTER TABLE "pgxsinkit_private"."pgxsinkit_mutation_receipts" ENABLE ROW LEVEL SECURITY;