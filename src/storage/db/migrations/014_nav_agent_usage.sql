-- Site-map measurement (src/sitemap): what phase C spent on jobright.ai
-- and whether its start was moved off it, per navigation attempt. The
-- sidecar's own counters; token usage is best-effort and NULL on
-- browser-use releases that do not report it.
ALTER TABLE navigation_attempts ADD COLUMN agent_jobright_steps INTEGER;
ALTER TABLE navigation_attempts ADD COLUMN agent_start_moved INTEGER;
ALTER TABLE navigation_attempts ADD COLUMN agent_input_tokens INTEGER;
ALTER TABLE navigation_attempts ADD COLUMN agent_output_tokens INTEGER;
ALTER TABLE navigation_attempts ADD COLUMN agent_cache_read_tokens INTEGER;
ALTER TABLE navigation_attempts ADD COLUMN agent_site_hints INTEGER;
