-- Accounting facts outlive their live node and rule foreign keys. The removal revision
-- distinguishes successive machines that use the same model ID.
CREATE TABLE removed_access_usage_rollups (
    removal_revision BIGINT NOT NULL REFERENCES revisions(id),
    node_id TEXT NOT NULL,
    tenant_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    period_start TIMESTAMPTZ NOT NULL,
    uplink_bytes BIGINT NOT NULL CHECK (uplink_bytes >= 0),
    downlink_bytes BIGINT NOT NULL CHECK (downlink_bytes >= 0),
    has_gap BOOLEAN NOT NULL,
    PRIMARY KEY (tenant_id, user_id, period_start, removal_revision, node_id),
    FOREIGN KEY (tenant_id, user_id) REFERENCES users(tenant_id, id) ON DELETE RESTRICT
);

CREATE TABLE removed_forwarding_usage_rollups (
    removal_revision BIGINT NOT NULL REFERENCES revisions(id),
    node_id TEXT NOT NULL,
    tenant_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    period_start TIMESTAMPTZ NOT NULL,
    rule_id BIGINT NOT NULL,
    rule_name TEXT NOT NULL,
    uplink_bytes BIGINT NOT NULL CHECK (uplink_bytes >= 0),
    downlink_bytes BIGINT NOT NULL CHECK (downlink_bytes >= 0),
    has_gap BOOLEAN NOT NULL,
    reset_id_at_removal BIGINT,
    excluded_uplink_bytes BIGINT NOT NULL CHECK (excluded_uplink_bytes >= 0),
    excluded_downlink_bytes BIGINT NOT NULL CHECK (excluded_downlink_bytes >= 0),
    PRIMARY KEY (period_start, removal_revision, node_id, tenant_id, user_id, rule_id),
    FOREIGN KEY (tenant_id, user_id) REFERENCES users(tenant_id, id) ON DELETE RESTRICT
);
CREATE INDEX removed_forwarding_usage_by_user
    ON removed_forwarding_usage_rollups (tenant_id, user_id, period_start);

-- Only user-level reporting uses the complete ledger. Machine quotas and runtime queries
-- read the live tables so a replacement machine cannot inherit a former machine's usage.
CREATE VIEW user_forwarding_ledger AS
SELECT u.period_start, u.node_id, u.tenant_id, u.user_id, u.rule_id, r.name AS rule_name,
       u.uplink_bytes, u.downlink_bytes, u.has_gap, false AS removed
FROM forwarding_usage_rollups u JOIN forwarding_rules r ON r.id=u.rule_id
UNION ALL
SELECT period_start, node_id, tenant_id, user_id, rule_id, rule_name,
       uplink_bytes, downlink_bytes, has_gap, true AS removed
FROM removed_forwarding_usage_rollups;

CREATE FUNCTION user_cycle_removed_forwarding_usage(
    owner_tenant TEXT, owner_user TEXT, starts_at TIMESTAMPTZ, ends_at TIMESTAMPTZ
) RETURNS TABLE(node_id TEXT, rule_id BIGINT, rule_name TEXT, uplink_bytes BIGINT, downlink_bytes BIGINT, has_gap BOOLEAN)
LANGUAGE SQL STABLE AS $$
    -- Reset and removal share the model lock. If the applicable reset is the one at removal,
    -- honor its frozen exclusions. A later reset includes the entire archived row in its
    -- baseline; an out-of-cycle reset has no effect on that cycle's use.
    SELECT s.node_id, s.rule_id, s.rule_name,
           sum(CASE WHEN reset.id IS NULL THEN s.uplink_bytes
                    WHEN reset.id=s.reset_id_at_removal THEN greatest(0,s.uplink_bytes-s.excluded_uplink_bytes)
                    ELSE 0 END)::bigint,
           sum(CASE WHEN reset.id IS NULL THEN s.downlink_bytes
                    WHEN reset.id=s.reset_id_at_removal THEN greatest(0,s.downlink_bytes-s.excluded_downlink_bytes)
                    ELSE 0 END)::bigint,
           bool_or(s.has_gap)
    FROM removed_forwarding_usage_rollups s
    LEFT JOIN user_cycle_reset_state state USING(tenant_id,user_id)
    LEFT JOIN user_cycle_resets reset ON reset.id=state.reset_id AND reset.reset_at>=starts_at AND reset.reset_at<ends_at
    WHERE s.tenant_id=owner_tenant AND s.user_id=owner_user
      AND s.period_start>=starts_at AND s.period_start<ends_at
    GROUP BY s.node_id,s.rule_id,s.rule_name
$$;

CREATE FUNCTION user_cycle_forwarding_usage_with_history(
    owner_tenant TEXT, owner_user TEXT, starts_at TIMESTAMPTZ, ends_at TIMESTAMPTZ
) RETURNS TABLE(node_id TEXT, rule_id BIGINT, rule_name TEXT, uplink_bytes BIGINT, downlink_bytes BIGINT, has_gap BOOLEAN, removed BOOLEAN)
LANGUAGE SQL STABLE AS $$
    SELECT u.node_id, u.rule_id, r.name, u.uplink_bytes, u.downlink_bytes, u.has_gap, false
    FROM user_cycle_forwarding_usage(owner_tenant,owner_user,starts_at,ends_at) u
    JOIN forwarding_rules r ON r.id=u.rule_id
    UNION ALL
    SELECT u.node_id, u.rule_id, u.rule_name, u.uplink_bytes, u.downlink_bytes, u.has_gap, true
    FROM user_cycle_removed_forwarding_usage(owner_tenant,owner_user,starts_at,ends_at) u
$$;

CREATE OR REPLACE FUNCTION user_traffic_usage(owner_tenant TEXT,owner_user TEXT,traffic_kind TEXT,app_scope TEXT DEFAULT '')
RETURNS BIGINT LANGUAGE SQL STABLE AS $$
    SELECT (CASE traffic_kind WHEN 'access' THEN
        (SELECT COALESCE(sum(s.uplink_bytes+s.downlink_bytes),0)
         FROM user_cycle_access_usage(u.tenant_id,u.id,c.starts_at,c.ends_at) s WHERE s.app_id=app_scope)
        WHEN 'forwarding' THEN
        (SELECT COALESCE(sum(s.uplink_bytes+s.downlink_bytes),0)
         FROM user_cycle_forwarding_usage_with_history(u.tenant_id,u.id,c.starts_at,c.ends_at) s)
        END * CASE u.traffic_accounting_mode WHEN 'double' THEN 2 ELSE 1 END)::bigint
    FROM users u CROSS JOIN LATERAL user_traffic_cycle(u.traffic_reset_day,now()) c
    WHERE u.tenant_id=owner_tenant AND u.id=owner_user
$$;
