-- Rolls back 001_quota.sql. Deletes only the two tables it added; accounts and inventory are untouched.
DROP TABLE IF EXISTS ai_usage;
DROP TABLE IF EXISTS entitlements;
