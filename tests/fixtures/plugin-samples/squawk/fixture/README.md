# Squawk fixture

migrations/001_create_users.sql is already on the base branch. It creates an
index without CONCURRENTLY, which Squawk flags, so the default mode, which
lints only added or changed migrations, passes on it.
