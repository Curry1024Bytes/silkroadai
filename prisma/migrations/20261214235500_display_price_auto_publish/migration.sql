-- Daily checks must remain review-only until a platform admin explicitly opts in.
ALTER TABLE "display_price_feeds" ADD COLUMN "auto_publish" BOOLEAN NOT NULL DEFAULT false;
