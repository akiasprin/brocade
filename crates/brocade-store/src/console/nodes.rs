//! Writes on machines: status (decommission/restore), permanent removal after retirement, field
//! updates, and parsing a relay port's transport layer.
use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};
use sqlx::{PgPool, Postgres, Row, Transaction};

use super::*;
use crate::{AdminContext, Result, StoreError};

const MAX_REMOVE_NODES: usize = 200;

/// Replace the best-effort GeoIP flag without changing desired state or creating a deployment.
/// `None` removes the correction and returns the machine to automatic detection.
pub async fn update_node_region_override(
    pool: &PgPool,
    actor: &AdminContext,
    node_id: &str,
    request: UpdateNodeRegionRequest,
) -> Result<NodeRegionOverride> {
    if !actor.is_system_admin() {
        return Err(StoreError::Forbidden(
            "only system-admin can update node regions".to_owned(),
        ));
    }
    let node_id = required_text(node_id, "node id")?;
    let country_code =
        normalize_optional_country_code(request.country_code, "node region country code")?;
    let mut tx = pool.begin().await?;
    ensure_node_exists_tx(&mut tx, &node_id).await?;
    match &country_code {
        Some(country_code) => {
            sqlx::query(
                "INSERT INTO node_region_overrides (node_id, country_code, selected_by)
                 VALUES ($1, $2, $3)
                 ON CONFLICT (node_id) DO UPDATE
                 SET country_code = EXCLUDED.country_code,
                     selected_by = EXCLUDED.selected_by,
                     selected_at = now()",
            )
            .bind(&node_id)
            .bind(country_code)
            .bind(actor.operator_id())
            .execute(&mut *tx)
            .await?;
        }
        None => {
            sqlx::query("DELETE FROM node_region_overrides WHERE node_id = $1")
                .bind(&node_id)
                .execute(&mut *tx)
                .await?;
        }
    }
    tx.commit().await?;
    Ok(NodeRegionOverride {
        node_id,
        country_code,
    })
}

/// Permanently remove terminally retired machines and every business chain containing one of
/// them. The entire operation is one model revision and one database transaction.
///
/// Retirement has to finish first. Removing an active/retiring row would erase the agent token and
/// the teardown work order before the remote services were confirmed stopped, recreating exactly
/// the unmanaged-live-machine failure that the retirement state machine exists to prevent.
pub async fn remove_retired_nodes(
    pool: &PgPool,
    actor: &AdminContext,
    request: RemoveRetiredNodesRequest,
) -> Result<RemoveRetiredNodesResult> {
    if !actor.is_system_admin() {
        return Err(StoreError::Forbidden(
            "only system-admin can remove retired nodes".to_owned(),
        ));
    }

    let mut node_ids = BTreeSet::new();
    for raw in request.node_ids {
        node_ids.insert(required_text(raw, "node id")?);
    }
    if node_ids.is_empty() {
        return Err(StoreError::InvalidData(
            "node_ids must not be empty".to_owned(),
        ));
    }
    if node_ids.len() > MAX_REMOVE_NODES {
        return Err(StoreError::InvalidData(format!(
            "at most {MAX_REMOVE_NODES} nodes can be removed at once"
        )));
    }
    let node_ids = node_ids.into_iter().collect::<Vec<_>>();

    let mut tx = pool.begin().await?;
    let previous = lock_control_state(&mut tx).await?;
    let note = format!("remove retired nodes {}", node_ids.join(","));
    let result = remove_retired_nodes_tx(&mut tx, actor, previous, &node_ids, &note).await?;
    tx.commit().await?;
    Ok(result)
}

/// The removal itself, for a caller already holding the model lock. `node_ids` must be sorted and
/// unique, and `previous` is the revision `lock_control_state` returned.
pub(crate) async fn remove_retired_nodes_tx(
    tx: &mut Transaction<'_, Postgres>,
    actor: &AdminContext,
    previous: u64,
    node_ids: &[String],
    note: &str,
) -> Result<RemoveRetiredNodesResult> {
    // Serialize with recording before taking the node row locks. A report holding its own
    // advisory lock may still need a node FK check to finish writing the rows we archive.
    for node_id in node_ids {
        crate::forwarding::lock_usage_reports_tx(tx, node_id).await?;
    }
    let rows = sqlx::query(
        "SELECT n.id, n.retired_at IS NOT NULL AS retired, lifecycle.phase
           FROM nodes n
           JOIN node_lifecycle_state lifecycle ON lifecycle.node_id = n.id
          WHERE n.id = ANY($1)
          ORDER BY n.id
          FOR UPDATE OF n, lifecycle",
    )
    .bind(node_ids)
    .fetch_all(&mut **tx)
    .await?;
    let found = rows
        .iter()
        .map(|row| row.try_get::<String, _>("id"))
        .collect::<std::result::Result<BTreeSet<_>, _>>()?;
    if found.len() != node_ids.len() {
        let missing = node_ids
            .iter()
            .filter(|id| !found.contains(id.as_str()))
            .cloned()
            .collect::<Vec<_>>();
        return Err(StoreError::NotFound(format!(
            "node(s) {}",
            missing.join(", ")
        )));
    }
    for row in &rows {
        let node_id: String = row.try_get("id")?;
        let retired: bool = row.try_get("retired")?;
        let phase: String = row.try_get("phase")?;
        if !retired || !matches!(phase.as_str(), "retired" | "abandoned") {
            return Err(StoreError::Conflict(format!(
                "node {node_id} must finish retirement before removal (current phase: {phase})"
            )));
        }
    }

    // A provider-managed WARP registration is an external resource. Normal retirement removes it
    // first; if that cleanup failed, keep the sealed token and refuse deletion so an operator can
    // retry instead of orphaning an unreachable Cloudflare device.
    let external = sqlx::query_scalar::<_, String>(
        "SELECT DISTINCT node_id
           FROM external_outbound_bindings
          WHERE node_id = ANY($1)
          ORDER BY node_id",
    )
    .bind(node_ids)
    .fetch_all(&mut **tx)
    .await?;
    if !external.is_empty() {
        return Err(StoreError::Conflict(format!(
            "node(s) {} still have external WARP resources; retry retirement cleanup first",
            external.join(", ")
        )));
    }

    let revision_id = insert_revision(tx, actor.operator_id(), note).await?;

    // A machine may be the head, an ordinary hop, or a rule-only branch. In every case the user
    // asked for its associated line to disappear, so remove the whole chain rather than trimming a
    // subtree and silently changing where the remainder exits.
    let chains = sqlx::query(
        "SELECT DISTINCT chain.app_id, chain.id
           FROM chains chain
          WHERE EXISTS (
                    SELECT 1 FROM steps step
                     WHERE step.chain_id = chain.id AND step.node_id = ANY($1)
                )
             OR EXISTS (
                    SELECT 1 FROM ingresses ingress
                     WHERE ingress.chain_id = chain.id AND ingress.node_id = ANY($1)
                )
          ORDER BY chain.app_id, chain.id",
    )
    .bind(node_ids)
    .fetch_all(&mut **tx)
    .await?;
    let mut removed_chains = Vec::with_capacity(chains.len());
    for row in chains {
        let app_id: String = row.try_get("app_id")?;
        let chain_id: String = row.try_get("id")?;
        super::steps::delete_whole_chain_tx(tx, actor, &app_id, &chain_id).await?;
        removed_chains.push(chain_id);
    }

    let accounting_revision = u64_to_i64(revision_id, "revision_id")?;
    archive_node_access_usage_tx(tx, node_ids, accounting_revision).await?;
    remove_node_forwarding_tx(tx, node_ids, accounting_revision).await?;

    // Capability/capacity reports are disposable node snapshots. Immutable CVM execution rows
    // retain the original node ID as detached historical text, while these live RESTRICT
    // references must leave in this same transaction.
    for statement in [
        "DELETE FROM cvm_nic_nodes WHERE node_id = ANY($1)",
        "DELETE FROM cvm_entry_nodes WHERE node_id = ANY($1)",
        "DELETE FROM cvm_network_quota_hosts WHERE node_id = ANY($1)",
    ] {
        sqlx::query(statement)
            .bind(node_ids)
            .execute(&mut **tx)
            .await?;
    }

    // Model-release work and its convergence rows go first because both may point at usage
    // generations. Xray binary-release targets are intentionally different: their node_id is an
    // immutable audit snapshot and survives this deletion.
    // The daily user ledger has already been detached. Raw node telemetry, replay state and
    // runtime projections can now leave with the machine without changing user accounting.
    sqlx::query("DELETE FROM deployment_targets WHERE node_id = ANY($1)")
        .bind(node_ids)
        .execute(&mut **tx)
        .await?;
    sqlx::query("DELETE FROM node_agent_state WHERE node_id = ANY($1)")
        .bind(node_ids)
        .execute(&mut **tx)
        .await?;
    sqlx::query("DELETE FROM node_applied_state WHERE node_id = ANY($1)")
        .bind(node_ids)
        .execute(&mut **tx)
        .await?;
    sqlx::query("DELETE FROM usage_samples WHERE node_id = ANY($1)")
        .bind(node_ids)
        .execute(&mut **tx)
        .await?;
    sqlx::query("DELETE FROM usage_chain_samples WHERE node_id = ANY($1)")
        .bind(node_ids)
        .execute(&mut **tx)
        .await?;
    sqlx::query("DELETE FROM usage_node_rollups WHERE node_id = ANY($1)")
        .bind(node_ids)
        .execute(&mut **tx)
        .await?;
    sqlx::query("DELETE FROM usage_user_ingress_rollups WHERE node_id = ANY($1)")
        .bind(node_ids)
        .execute(&mut **tx)
        .await?;
    sqlx::query("DELETE FROM usage_readings WHERE node_id = ANY($1)")
        .bind(node_ids)
        .execute(&mut **tx)
        .await?;
    sqlx::query("DELETE FROM usage_report_receipts WHERE node_id = ANY($1)")
        .bind(node_ids)
        .execute(&mut **tx)
        .await?;
    sqlx::query("DELETE FROM usage_counter_heads WHERE node_id = ANY($1)")
        .bind(node_ids)
        .execute(&mut **tx)
        .await?;
    sqlx::query("DELETE FROM usage_generation_activations WHERE node_id = ANY($1)")
        .bind(node_ids)
        .execute(&mut **tx)
        .await?;
    sqlx::query("DELETE FROM usage_agent_cursors WHERE node_id = ANY($1)")
        .bind(node_ids)
        .execute(&mut **tx)
        .await?;
    sqlx::query("DELETE FROM usage_generations WHERE node_id = ANY($1)")
        .bind(node_ids)
        .execute(&mut **tx)
        .await?;
    sqlx::query("DELETE FROM node_operational_isolations WHERE node_id = ANY($1)")
        .bind(node_ids)
        .execute(&mut **tx)
        .await?;
    sqlx::query("DELETE FROM node_lifecycle_state WHERE node_id = ANY($1)")
        .bind(node_ids)
        .execute(&mut **tx)
        .await?;

    // Remove references stored as JSON rather than foreign keys.
    sqlx::query(
        "UPDATE control_state
            SET overlay_disabled_links = COALESCE(
                    (SELECT jsonb_agg(link)
                       FROM jsonb_array_elements(overlay_disabled_links) link
                      WHERE NOT ((link ->> 'a') = ANY($1) OR (link ->> 'b') = ANY($1))),
                    '[]'::jsonb
                )
          WHERE id = TRUE",
    )
    .bind(node_ids)
    .execute(&mut **tx)
    .await?;
    // Legacy Agent approval is an audit baseline, not a live machine reference.
    for node_id in node_ids {
        sqlx::query(
            "UPDATE subscription_serving_state
                SET isolated_node_ids = isolated_node_ids - $1,
                    updated_at = now()
              WHERE id = TRUE",
        )
        .bind(node_id)
        .execute(&mut **tx)
        .await?;
    }

    let removed = sqlx::query("DELETE FROM nodes WHERE id = ANY($1)")
        .bind(node_ids)
        .execute(&mut **tx)
        .await?
        .rows_affected();
    if removed != node_ids.len() as u64 {
        return Err(StoreError::Conflict(format!(
            "removed {removed} of {} requested nodes",
            node_ids.len()
        )));
    }

    crate::node_removal::settle_removed_tx(tx, node_ids).await?;

    let revision_id = commit_revision(tx, revision_id, previous, true).await?;
    Ok(RemoveRetiredNodesResult {
        revision_id,
        removed_nodes: node_ids.to_vec(),
        removed_chains,
    })
}

async fn archive_node_access_usage_tx(
    tx: &mut Transaction<'_, Postgres>,
    node_ids: &[String],
    revision: i64,
) -> Result<()> {
    sqlx::query(
        "WITH removed AS (
             DELETE FROM usage_user_node_rollups WHERE node_id = ANY($1)
             RETURNING node_id,tenant_id,user_id,period_start,uplink_bytes,downlink_bytes,has_gap
         ) INSERT INTO removed_access_usage_rollups (
             removal_revision,node_id,tenant_id,user_id,period_start,uplink_bytes,downlink_bytes,has_gap
         ) SELECT $2,node_id,tenant_id,user_id,period_start,uplink_bytes,downlink_bytes,has_gap
           FROM removed WHERE uplink_bytes<>0 OR downlink_bytes<>0 OR has_gap",
    )
    .bind(node_ids)
    .bind(revision)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

async fn archive_node_forwarding_usage_tx(
    tx: &mut Transaction<'_, Postgres>,
    node_ids: &[String],
    revision: i64,
) -> Result<()> {
    // Reset shares the model lock with removal. Detach baseline keys too so an eventual new
    // machine with the same ID cannot have its new bytes deducted against the old one's reset.
    sqlx::query(
        "WITH removed AS (
             DELETE FROM forwarding_usage_rollups WHERE node_id = ANY($1)
             RETURNING node_id,tenant_id,user_id,period_start,rule_id,uplink_bytes,downlink_bytes,has_gap
         ), excluded AS (
             DELETE FROM user_cycle_forwarding_baselines WHERE node_id = ANY($1)
             RETURNING node_id,tenant_id,user_id,period_start,rule_id,uplink_bytes,downlink_bytes
         ) INSERT INTO removed_forwarding_usage_rollups (
             removal_revision,node_id,tenant_id,user_id,period_start,rule_id,rule_name,
             uplink_bytes,downlink_bytes,has_gap,reset_id_at_removal,excluded_uplink_bytes,excluded_downlink_bytes
         ) SELECT $2,s.node_id,s.tenant_id,s.user_id,s.period_start,s.rule_id,r.name,
                  s.uplink_bytes,s.downlink_bytes,s.has_gap,state.reset_id,
                  coalesce(b.uplink_bytes,0),coalesce(b.downlink_bytes,0)
             FROM removed s JOIN forwarding_rules r ON r.id=s.rule_id
             LEFT JOIN excluded b ON (b.node_id,b.tenant_id,b.user_id,b.period_start,b.rule_id)
                                   = (s.node_id,s.tenant_id,s.user_id,s.period_start,s.rule_id)
             LEFT JOIN user_cycle_reset_state state ON (state.tenant_id,state.user_id)=(s.tenant_id,s.user_id)",
    )
    .bind(node_ids)
    .bind(revision)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

async fn remove_node_forwarding_tx(
    tx: &mut Transaction<'_, Postgres>,
    node_ids: &[String],
    revision: i64,
) -> Result<()> {
    // A rule can move independently of the model revision. Lock its identity before deleting
    // node-scoped accounting so a concurrent move cannot change which history must survive.
    sqlx::query("SELECT id FROM forwarding_rules WHERE node_id = ANY($1) ORDER BY id FOR UPDATE")
        .bind(node_ids)
        .fetch_all(&mut **tx)
        .await?;
    archive_node_forwarding_usage_tx(tx, node_ids, revision).await?;
    for statement in [
        "DELETE FROM forwarding_usage_report_receipts WHERE node_id = ANY($1)",
        "DELETE FROM forwarding_usage_counter_heads WHERE node_id = ANY($1)",
        "DELETE FROM forwarding_usage_samples WHERE node_id = ANY($1)",
        "DELETE FROM forwarding_usage_windows WHERE node_id = ANY($1)",
        "DELETE FROM forwarding_rule_nodes WHERE node_id = ANY($1)",
    ] {
        sqlx::query(statement)
            .bind(node_ids)
            .execute(&mut **tx)
            .await?;
    }
    // History on surviving machines still references the rule identity after a move. Anchor
    // that identity to a surviving assignment and keep it deleted, without enabling a listener
    // or discarding another machine's billed usage to satisfy the node foreign key.
    sqlx::query(
        "UPDATE forwarding_rules rule
            SET node_id = surviving.node_id, enabled = false,
                deleted_at = COALESCE(rule.deleted_at, now()), updated_at = now()
           FROM (
               SELECT r.id, min(assignment.node_id) AS node_id
                 FROM forwarding_rules r
                 JOIN forwarding_rule_nodes assignment ON assignment.rule_id = r.id
                WHERE r.node_id = ANY($1) AND NOT (assignment.node_id = ANY($1))
                GROUP BY r.id
           ) surviving
          WHERE rule.id = surviving.id",
    )
    .bind(node_ids)
    .execute(&mut **tx)
    .await?;
    sqlx::query("DELETE FROM forwarding_rules WHERE node_id = ANY($1)")
        .bind(node_ids)
        .execute(&mut **tx)
        .await?;
    sqlx::query("DELETE FROM forwarding_entitlements WHERE node_id = ANY($1)")
        .bind(node_ids)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UpdateNodeStatusRequest {
    /// `active` or `retired`
    pub status: String,
}

pub(crate) async fn update_node_status_tx(
    tx: &mut Transaction<'_, Postgres>,
    actor: &AdminContext,
    revision_id: u64,
    node_id: &str,
    request: UpdateNodeStatusRequest,
) -> Result<bool> {
    if !actor.is_system_admin() {
        return Err(StoreError::Forbidden(
            "only system-admin can retire nodes".to_owned(),
        ));
    }
    let node_id = required_text(node_id, "node id")?;
    let retired = match request.status.trim() {
        "retired" => true,
        "active" => false,
        other => {
            return Err(StoreError::InvalidData(format!(
                "node status must be active or retired, got {other}"
            )));
        }
    };
    ensure_node_exists_tx(tx, &node_id).await?;
    if retired {
        crate::resource_coordination::lock(tx).await?;
        crate::resource_coordination::ensure_stack_idle(tx, &[node_id.as_str()]).await?;
        // Serialize retirement with CVM host admission, including its first reservation.
        sqlx::query("SELECT id FROM nodes WHERE id=$1 FOR UPDATE")
            .bind(&node_id)
            .fetch_one(&mut **tx)
            .await?;
        let occupied:bool=sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM cvm_instances i JOIN cvm_volumes v ON v.instance_id=i.id WHERE i.node_id=$1 AND (i.reserved OR v.state<>'released'))").bind(&node_id).fetch_one(&mut **tx).await?;
        if occupied {
            return Err(StoreError::Conflict(
                "请先完成 CVM 实例及系统盘清理，再退役承载机器".into(),
            ));
        }
        #[cfg(feature = "cvm")]
        {
            crate::cvm::nics::retire_provider(tx, &node_id).await?;
            crate::cvm::nics::entries::retire_node(tx, &node_id).await?;
        }
        #[cfg(not(feature = "cvm"))]
        crate::extension_state::ensure_node_released(tx, &node_id).await?;
    }
    // Decommissioning an already-decommissioned node leaves `COALESCE(retired_at, now())` at
    // the original instant, which compares equal to itself — the decommission time is not
    // refreshed, and no revision number is consumed for nothing.
    let changed = sqlx::query(
        "UPDATE nodes
         SET retired_at = CASE WHEN $2::boolean THEN COALESCE(retired_at, now()) ELSE NULL END
         WHERE id = $1
           AND retired_at IS DISTINCT FROM
               (CASE WHEN $2::boolean THEN COALESCE(retired_at, now()) ELSE NULL END)",
    )
    .bind(&node_id)
    .bind(retired)
    .execute(&mut **tx)
    .await?
    .rows_affected()
        > 0;
    if changed {
        crate::lifecycle::advance_intent_tx(tx, &node_id, retired, revision_id).await?;
    }
    Ok(changed)
}

/// Echo the machine back after a write. Node results all come through here: `update_node` and
/// `update_node_status` return the same `UpdateNodeResult`, and there should likewise be one
/// way of reading it.
pub(crate) async fn load_node_result(
    pool: &PgPool,
    node_id: &str,
    revision_id: u64,
) -> Result<UpdateNodeResult> {
    let snapshot = crate::materialize::load_current_snapshot(pool).await?;
    let node = snapshot
        .nodes
        .into_iter()
        .find(|node| node.id == node_id)
        .ok_or_else(|| StoreError::NotFound(format!("node {node_id}")))?;
    Ok(UpdateNodeResult {
        revision_id,
        node: redacted_value(node)?,
    })
}

pub async fn update_node(
    pool: &PgPool,
    actor: &AdminContext,
    node_id: &str,
    request: UpdateNodeRequest,
) -> Result<UpdateNodeResult> {
    let note = note_or(request.note.as_deref(), || format!("update node {node_id}"));
    let mut tx = pool.begin().await?;
    let previous = lock_control_state(&mut tx).await?;
    let revision_id = insert_revision(&mut tx, actor.operator_id(), &note).await?;
    let changed = update_node_tx(&mut tx, actor, revision_id, node_id, request).await?;
    let revision_id = commit_revision(&mut tx, revision_id, previous, changed).await?;
    tx.commit().await?;

    load_node_result(pool, node_id, revision_id).await
}

pub(crate) async fn update_node_tx(
    tx: &mut Transaction<'_, Postgres>,
    actor: &AdminContext,
    revision_id: u64,
    node_id: &str,
    request: UpdateNodeRequest,
) -> Result<bool> {
    crate::resource_coordination::lock(tx).await?;
    if !actor.is_system_admin() {
        return Err(StoreError::Forbidden(
            "only system-admin can update nodes".to_owned(),
        ));
    }
    let node_id = required_text(node_id, "node id")?;
    crate::resource_coordination::ensure_stack_idle(tx, &[node_id.as_str()]).await?;
    if let Some(port) = request.wg_listen_port {
        ensure_nonzero_port(port, "wg_listen_port")?;
    }
    if let Some(port) = request.api_port {
        ensure_nonzero_port(port, "api_port")?;
    }
    if let Some(dns) = &request.dns {
        validate_dns(dns)?;
    }
    let tenant_id = request.tenant_id.as_deref().and_then(optional_text);
    let name = request.name.as_deref().and_then(optional_text);
    let public_ipv4 = request.public_ipv4.as_deref().and_then(optional_text);
    let public_ipv6 = optional_ipv6_text(request.public_ipv6.as_deref(), "public_ipv6")?;
    let dns_kind = request.dns.as_ref().map(dns_kind);
    let dns_servers = request.dns.as_ref().map(dns_servers_json).transpose()?;
    let domain_strategy = request
        .domain_strategy
        .map(domain_strategy_column)
        .transpose()?;
    let mtu = match request.mtu {
        Some(0) | None => None,
        Some(value) if (1000..=9000).contains(&value) => Some(i32::from(value)),
        Some(value) => {
            return Err(StoreError::InvalidData(format!(
                "mtu 必须在 1000 到 9000 之间，收到 {value}"
            )));
        }
    };
    if let Some(connection) = &request.connection {
        crate::settings::validate_node_connection(connection)?;
    }
    // Four separate binds rather than one JSON blob: they are four columns, and the compiler
    // reads them as four. `conn_secs` narrows to what the columns hold — a value past i32 was
    // already refused above, so the fallback is unreachable and exists only to avoid a panic
    // path.
    let conn_secs = |value: Option<u32>| value.map(|v| i32::try_from(v).unwrap_or(i32::MAX));
    // The same two-stage form as `mtu` and `public_ipv4`: one boolean says whether the request
    // spoke about the policy at all, and the values are only consulted when it did.
    let sets_connection = request.connection.is_some();
    let connection = request.connection.unwrap_or_default();

    ensure_node_exists_tx(tx, &node_id).await?;
    if let Some(tenant_id) = tenant_id {
        ensure_tenant_exists_tx(tx, tenant_id).await?;
    }
    // A fake-TCP port colliding with another on this machine is reported by node.port-clash at
    // compile time, but the revision has been stamped by then. This blocks the most common
    // self-collisions first — against this machine's own wg / overlay / api ports.
    if let Some(WgTransport::FakeTcp { port }) = &request.wg_transport {
        ensure_nonzero_port(*port, "wg_transport.fake_tcp.port")?;
    }
    // The bulk of that WHERE mirrors SET field by field: compute what it would look like
    // afterwards, compare against now, and touch not one row when they match. This page submits
    // the whole form (fields not supplied keep their value through COALESCE), so "open the
    // detail view, change nothing, press save" is the most-travelled path — and it used to
    // stamp a new revision every time. Both sides must be edited together; missing one field
    // means a change to it is judged as no change and the revision number stays put, while the
    // value has in fact been written.
    let changed = sqlx::query(
        "UPDATE nodes
         SET tenant_id = COALESCE($2, tenant_id),
             name = COALESCE($3, name),
             public_ipv4 = CASE WHEN $4::boolean THEN $5 ELSE public_ipv4 END,
             public_ipv6 = CASE WHEN $6::boolean THEN $7 ELSE public_ipv6 END,
             wg_listen_port = COALESCE($8, wg_listen_port),
             api_port = CASE WHEN $9::boolean THEN $10 ELSE api_port END,
             overlay = COALESCE($11, overlay),
             xray_enabled = COALESCE($27, xray_enabled),
             egress_allowed = COALESCE($12, egress_allowed),
             dns_kind = COALESCE($13, dns_kind),
             dns_servers = COALESCE($14, dns_servers),
             domain_strategy = COALESCE($21, domain_strategy),
             mtu = CASE WHEN $16::boolean THEN $17 ELSE mtu END,
             wg_transport = COALESCE($18, wg_transport),
             public_ipv4_nat = COALESCE($19, public_ipv4_nat),
             public_ipv6_nat = COALESCE($20, public_ipv6_nat),
             conn_idle_secs = CASE WHEN $22::boolean THEN $23 ELSE conn_idle_secs END,
             conn_uplink_only_secs = CASE WHEN $22::boolean THEN $24 ELSE conn_uplink_only_secs END,
             conn_downlink_only_secs = CASE WHEN $22::boolean THEN $25 ELSE conn_downlink_only_secs END,
             conn_buffer_size_kb = CASE WHEN $22::boolean THEN $26 ELSE conn_buffer_size_kb END,
             created_revision = COALESCE(created_revision, $15)
         WHERE id = $1
           AND ROW(tenant_id, name, public_ipv4, public_ipv6, wg_listen_port, api_port,
                   overlay, xray_enabled, egress_allowed, dns_kind, dns_servers, domain_strategy, mtu,
                   wg_transport, public_ipv4_nat, public_ipv6_nat,
                   conn_idle_secs, conn_uplink_only_secs, conn_downlink_only_secs,
                   conn_buffer_size_kb)
            IS DISTINCT FROM
               ROW(COALESCE($2, tenant_id),
                   COALESCE($3, name),
                   CASE WHEN $4::boolean THEN $5 ELSE public_ipv4 END,
                   CASE WHEN $6::boolean THEN $7 ELSE public_ipv6 END,
                   COALESCE($8, wg_listen_port),
                   CASE WHEN $9::boolean THEN $10 ELSE api_port END,
                   COALESCE($11, overlay),
                   COALESCE($27, xray_enabled),
                   COALESCE($12, egress_allowed),
                   COALESCE($13, dns_kind),
                   COALESCE($14, dns_servers),
                   COALESCE($21, domain_strategy),
                   CASE WHEN $16::boolean THEN $17 ELSE mtu END,
                   COALESCE($18, wg_transport),
                   COALESCE($19, public_ipv4_nat),
                   COALESCE($20, public_ipv6_nat),
                   CASE WHEN $22::boolean THEN $23 ELSE conn_idle_secs END,
                   CASE WHEN $22::boolean THEN $24 ELSE conn_uplink_only_secs END,
                   CASE WHEN $22::boolean THEN $25 ELSE conn_downlink_only_secs END,
                   CASE WHEN $22::boolean THEN $26 ELSE conn_buffer_size_kb END)",
    )
    .bind(&node_id)
    .bind(tenant_id)
    .bind(name)
    .bind(request.public_ipv4.is_some())
    .bind(public_ipv4)
    .bind(request.public_ipv6.is_some())
    .bind(public_ipv6)
    .bind(request.wg_listen_port.map(i32::from))
    .bind(request.api_port.is_some())
    .bind(request.api_port.map(i32::from))
    .bind(request.overlay)
    .bind(request.egress_allowed)
    .bind(dns_kind)
    .bind(dns_servers)
    .bind(u64_to_i64(revision_id, "revision_id")?)
    // The same two-stage form as public_ipv4: a field that appeared is written (an empty string
    // normalizing to NULL = cleared), one that did not keeps its value. Without this switch,
    // "this request did not mention the field" and "clear it" look identical in JSON.
    .bind(request.mtu.is_some())
    .bind(mtu)
    .bind(
        request
            .wg_transport
            .as_ref()
            .map(serde_json::to_value)
            .transpose()?,
    )
    .bind(request.public_ipv4_nat)
    .bind(request.public_ipv6_nat)
    .bind(domain_strategy)
    .bind(sets_connection)
    .bind(conn_secs(connection.conn_idle_secs))
    .bind(conn_secs(connection.uplink_only_secs))
    .bind(conn_secs(connection.downlink_only_secs))
    .bind(conn_secs(connection.buffer_size_kb))
    .bind(request.xray_enabled)
    .execute(&mut **tx)
    .await?
    .rows_affected()
        > 0;
    Ok(changed)
}

/// Turn "which kind is wanted" into a `HopWire` carrying its material.
///
/// An unchanged kind keeps its keys. Changing the keys costs every relay dialing this machine
/// its handshake until the next release, whereas changing REALITY's borrowed site has nothing
/// to do with the keys at all. New material is generated only when moving from one kind to
/// another — which is a chain-breaking change to begin with.
///
/// This moved from the node onto the chain, and the test moved with it: from "what this
/// machine is now" to "what this chain on this machine is now".
pub(crate) async fn resolve_hop_security(
    tx: &mut Transaction<'_, Postgres>,
    chain_id: &str,
    node_id: &str,
    wanted: &HopWireRequest,
) -> Result<Value> {
    let existing: Option<Value> =
        sqlx::query("SELECT hop_in_wire FROM steps WHERE chain_id = $1 AND node_id = $2")
            .bind(chain_id)
            .bind(node_id)
            .fetch_optional(&mut **tx)
            .await?
            .and_then(|row| row.try_get("hop_in_wire").ok())
            .flatten();
    let existing: HopWire = match existing {
        Some(value) => serde_json::from_value(value).map_err(|error| {
            StoreError::InvalidData(format!("steps.hop_in_wire 解不开：{error}"))
        })?,
        None => HopWire::None,
    };

    let resolved = match wanted {
        HopWireRequest::None => HopWire::None,
        // Same rule as the pairs below: an unchanged kind keeps its key, because rotating it
        // costs every relay dialing this port its connection until the next release.
        HopWireRequest::Shadowsocks2022 => match &existing {
            HopWire::Shadowsocks2022 {
                server_psk,
                user_psk,
            } => HopWire::Shadowsocks2022 {
                server_psk: server_psk.clone(),
                user_psk: user_psk.clone(),
            },
            // Drawn separately rather than one derived from the other: the account key is
            // layered under the port-wide one, and a derivation would mean anyone holding the
            // port could compute the account and the layering would buy nothing.
            _ => HopWire::Shadowsocks2022 {
                server_psk: generate_shadowsocks_psk()?,
                user_psk: generate_shadowsocks_psk()?,
            },
        },
        HopWireRequest::Encryption => match &existing {
            HopWire::Encryption(keys) => HopWire::Encryption(keys.clone()),
            _ => {
                // VLESS Encryption and REALITY are both X25519, base64url without padding,
                // from one generator.
                let keypair = generate_reality_keypair()?;
                HopWire::Encryption(HopEncryption {
                    private_key: keypair.private_key,
                    public_key: keypair.public_key,
                })
            }
        },
        HopWireRequest::Reality {
            dest,
            server_names,
            fingerprint,
        } => {
            let dest = brocade_core::text::normalize_host_port(&required_text(
                dest.clone(),
                "hop_security.dest",
            )?);
            if server_names.is_empty() {
                return Err(StoreError::InvalidData(
                    "hop_security.server_names 不能为空：REALITY 得知道伪装成哪个站点".to_owned(),
                ));
            }
            let (private_key, public_key, short_ids) = match &existing {
                HopWire::Reality(reality) => (
                    reality.private_key.clone(),
                    reality.public_key.clone(),
                    reality.short_ids.clone(),
                ),
                _ => {
                    let keypair = generate_reality_keypair()?;
                    (
                        keypair.private_key,
                        keypair.public_key,
                        vec![generate_reality_short_id()?],
                    )
                }
            };
            HopWire::Reality(Reality {
                private_key,
                public_key,
                short_ids,
                dest,
                server_names: server_names.clone(),
                fingerprint: fingerprint
                    .clone()
                    .and_then(|value| optional_text(&value).map(str::to_owned))
                    .unwrap_or_else(|| "chrome".to_owned()),
                // A relay hop carries no flow: any disagreement between the two ends takes it
                // down outright, and vision's gain on this segment is small (argued on
                // `HopDialWire::Reality` in ir/hops.rs).
                flow: None,
            })
        }
    };

    serde_json::to_value(resolved)
        .map_err(|error| StoreError::InvalidData(format!("hop_security 序列化不了：{error}")))
}
