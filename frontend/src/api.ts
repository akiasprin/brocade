export * from './api/ip-maintenance';
import { CVM_ENABLED } from './product';
import { api } from './api/client';
export { api, ApiError } from './api/client';
export * from './api/cvm';
export * from './api/cvm-nics';
export * from './api/cvm-entries';

// admin 面的数据获取入口。浏览器默认使用 HttpOnly session cookie；Bearer token 用于
// API/自动化调用，以及创建首个管理员时的一次性初始化凭据。类型定义与服务端逐字段对应。

import { draft, type ModelOp } from './draft';
import { newRealityFallbackLimits } from './reality-fallback';

// Share only outstanding reads. A completed plan/verification must never survive a change in
// Agent observations or certificate state merely because its model revision stayed the same.
const deploymentReadFlights = new Map<string, Promise<unknown>>();
export function invalidateDeploymentReads() {
  deploymentReadFlights.clear();
}
function deploymentRead<T>(path: string, body: unknown, token = ''): Promise<T> {
  if (token) return post<T>(path, body, token);
  const key = JSON.stringify([draft.operatorScope(), path, body]);
  const existing = deploymentReadFlights.get(key) as Promise<T> | undefined;
  if (existing) return existing;
  const request = post<T>(path, body);
  if (deploymentReadFlights.size < 16) deploymentReadFlights.set(key, request);
  const release = () => {
    if (deploymentReadFlights.get(key) === request) deploymentReadFlights.delete(key);
  };
  void request.then(release, release);
  return request;
}

export type AdminRole = 'user' | 'readonly' | 'editor' | 'publisher' | 'tenant-admin' | 'system-admin';

/* GET /whoami = brocade_store::AuthenticatedAdmin */
export interface Whoami {
  operator_id: string;
  role: AdminRole;
  tenant_scope: string | null;
  token_prefix: string | null;
  self_user?: { tenant_id: string; user_id: string };
  /**
   * 该角色看到的 IP、域名和端口均为 `123.123.***.***` 形式的掩码值，也无法获取产物。
   * 掩码在服务端出口处生成，与界面无关；该字段只用于决定是否渲染那些点击后会被拒绝的入口。
   */
  masked_assets: boolean;
}

/** Identity-scoped inventory returned before the application shell mounts. */
export interface ConsoleInitialData {
  node_count: number;
  /** Each JSON tuple is `[group_id, member_count]`, in the same order as the chain page. */
  chain_group_count: [groupId: string, memberCount: number][];
  /** Older Consoles omit this field; absence is equivalent to an established installation. */
  onboarding?: OnboardingStatus;
}

export type OnboardingStatus = 'active' | 'complete' | 'not-applicable';

export interface OnboardingState {
  status: OnboardingStatus;
  root_tenant_id: string | null;
  started_at: string | null;
  node_id: string | null;
  app_id: string | null;
  chain_id: string | null;
  ingress_id: string | null;
  user_tenant_id: string | null;
  user_id: string | null;
  target_revision_id: number | null;
  deployment_id: number | null;
  completed_at: string | null;
}

export type OnboardingCheckpoint =
  | { step: 'node'; node_id: string }
  | {
      step: 'model';
      app_id: string;
      chain_id: string;
      ingress_id: string;
      user_tenant_id: string;
      user_id: string;
      target_revision_id: number;
    }
  | { step: 'deployment'; deployment_id: number };

export interface ConsoleBootstrap {
  features: { cvm: boolean };
  who: Whoami;
  initial: ConsoleInitialData;
}

const req = <T>(path: string, init: RequestInit) => api<T>(path, '', init);

// ── 草稿 ──
// 会改变机器产物或需要跨表原子落地的编辑在前端累积，提交时才写库；纯控制面字段走下方
// 各自的即时接口。草稿读取由服务端在一个最终回滚的事务中计算（见 draft.ts 开头）。
export interface DraftPreview {
  snapshot: ConsoleSnapshot;
  compile: CompileView;
  // 草稿生效后的产物索引。产物是快照的纯函数，因此草稿同样有产物——本次改动会修改
  // 哪些配置、修改为什么内容，是提交前需要确认的信息。
  artifacts: { revision: number; artifacts: ArtifactIndexEntry[] };
}

export const previewDraft = (ops: ModelOp[], signal?: AbortSignal) =>
  api<DraftPreview>('/model/preview', '', {
    method: 'POST',
    body: JSON.stringify({ ops }),
    signal,
  });

// 一次渲染中读取快照的页面不止一个，编译摘要还需再读一次——同一份草稿不应重复预览三次。
// 缓存键包含操作者作用域和实际操作；提交状态等纯 UI 通知不会重启编译。另加一个较短
// 的 TTL，使服务端被其他人修改后不会长期读取到旧数据。
let previewCache: {
  key: string;
  settledAt: number | null;
  controller: AbortController;
  p: Promise<DraftPreview>;
} | null = null;
const PREVIEW_TTL_MS = 1500;
const activeDraftPreviewControllers = new Set<AbortController>();

function trackDraftPreview<T>(controller: AbortController, request: Promise<T>): Promise<T> {
  activeDraftPreviewControllers.add(controller);
  void request.then(
    () => activeDraftPreviewControllers.delete(controller),
    () => activeDraftPreviewControllers.delete(controller),
  );
  return request;
}

function abortDraftPreviews() {
  for (const controller of activeDraftPreviewControllers) controller.abort();
  activeDraftPreviewControllers.clear();
}

let observedDraftContent = draft.previewKey();
draft.subscribe(() => {
  const content = draft.previewKey();
  // beginSubmission/finishSubmission also notify subscribers. They do not change the model and
  // must not restart an expensive preview; edits, undo, discard, cross-tab sync and operator
  // changes do change this exact wire document and cancel every stale preview lane.
  if (content === observedDraftContent) return;
  observedDraftContent = content;
  invalidateDeploymentReads();
  abortDraftPreviews();
  previewCache = null;
});

// A first in-flight query has no cached data, so invalidation alone may leave it running.
// Never return a response (or error) from an earlier draft generation to a current-view reader.
async function currentDraftRead<T>(read: () => Promise<T>): Promise<T> {
  for (;;) {
    const version = draft.version();
    try {
      const value = await read();
      if (version === draft.version()) return value;
    } catch (error) {
      const aborted = error instanceof Error && error.name === 'AbortError';
      if (version === draft.version() && !aborted) throw error;
    }
  }
}

export function draftPreview(): Promise<DraftPreview> {
  const ops = draft.ops();
  const key = draft.previewKey();
  const now = Date.now();
  if (
    previewCache &&
    previewCache.key === key &&
    (previewCache.settledAt === null || now - previewCache.settledAt < PREVIEW_TTL_MS)
  ) {
    return previewCache.p;
  }
  if (previewCache?.settledAt === null) previewCache.controller.abort();
  const controller = new AbortController();
  const p = trackDraftPreview(controller, previewDraft(ops, controller.signal));
  previewCache = { key, settledAt: null, controller, p };
  // TTL starts after completion. A slow request remains the one authoritative in-flight request;
  // expiring it from its start time was what allowed the same draft to fan out repeatedly.
  void p.then(
    () => {
      if (previewCache?.p === p) previewCache.settledAt = Date.now();
    },
    () => {},
  );
  /* 失败结果不写入缓存，否则一次网络异常会导致该草稿在 TTL 内始终无法读取 */
  p.catch(() => {
    if (previewCache?.p === p) previewCache = null;
  });
  return p;
}

/** Write state outside the browser draft and invalidate projections based on the old committed state. */
async function immediateModelWrite<T>(write: () => Promise<T>): Promise<T> {
  const result = await write();
  invalidateDeploymentReads();
  abortDraftPreviews();
  previewCache = null;
  return result;
}

// Drag events can finish before the preceding request returns. Serialize each independent order
// scope so the final gesture, rather than the slowest response, determines the stored order.
const immediateOrderWrites = new Map<string, Promise<unknown>>();
function enqueueImmediateOrder<T>(scope: string, write: () => Promise<T>): Promise<T> {
  const previous = immediateOrderWrites.get(scope) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(write);
  immediateOrderWrites.set(scope, next);
  next.then(
    () => {
      if (immediateOrderWrites.get(scope) === next) immediateOrderWrites.delete(scope);
    },
    () => {
      if (immediateOrderWrites.get(scope) === next) immediateOrderWrites.delete(scope);
    },
  );
  return next;
}

export interface ClientConfigCommitResult {
  snapshot_id: number;
  status: 'unchanged' | 'activated' | 'awaiting-first-topology';
  serving_generation: number | null;
  pending_topology: string[];
}

export interface FrontClientConfigState {
  front_id: string;
  head_snapshot_id: number;
  serving_snapshot_id: number | null;
  topology_revision_id: number | null;
  permissions_revision_id: number | null;
  serving_generation: number | null;
  active: boolean;
  pending_topology: string[];
}

export type FrontRouteStatus = 'reachable' | 'blocked' | 'conditional' | 'unknown' | 'external' | 'pending';

export interface FrontRouteDecision {
  status: FrontRouteStatus;
  chain_id: string | null;
  node_id: string | null;
  rule_index: number | null;
  selector: string | null;
  action: string | null;
  reason: string;
}

export interface FrontRouteMember {
  id: string;
  kind: 'internal' | 'external';
  chain_id: string | null;
  node_id: string | null;
  pending: boolean;
}

export interface FrontRouteTarget {
  id: string;
  chain_id: string | null;
  node_id: string | null;
  endpoints: string[];
  landing: FrontRouteDecision;
  pending: boolean;
}

export interface FrontRouteCell {
  member_id: string;
  target_id: string;
  endpoints: { endpoint: string; decision: FrontRouteDecision }[];
  relay: FrontRouteDecision;
  landing: FrontRouteDecision;
  combined: FrontRouteDecision;
}

export interface FrontRouteAnalysisView {
  base_client_snapshot_id: number;
  topology_revision_id: number | null;
  permissions_revision_id: number | null;
  serving_generation: number | null;
  pending_topology: string[];
  analysis: {
    front_id: string;
    members: FrontRouteMember[];
    targets: FrontRouteTarget[];
    cells: FrontRouteCell[];
    blocking: boolean;
  };
}

export const applyDraft = (ops: ModelOp[], note?: string) =>
  post<{
    revision_id: number;
    changed: number;
    client_config: ClientConfigCommitResult;
  }>('/model/apply', { ops, note: note ?? null });

/* 草稿中某一份产物的内容。索引只提供清单和 sha256，展开某一份时才拉取其内容。 */
export const previewDraftArtifact = (ops: ModelOp[], targetKind: string, targetId: string, artifactKind: string) => {
  const controller = new AbortController();
  return trackDraftPreview(
    controller,
    api<ArtifactContent>('/model/preview/artifact', '', {
      method: 'POST',
      body: JSON.stringify({
        ops,
        target_kind: targetKind,
        target_id: targetId,
        artifact_kind: artifactKind,
      }),
      signal: controller.signal,
    }),
  );
};

const post = <T>(path: string, body?: unknown, token = '') =>
  api<T>(path, token, {
    method: 'POST',
    body: body === undefined ? undefined : JSON.stringify(body),
  }).then(value => {
    const route = path.split('?')[0];
    if (
      route === '/model/apply' ||
      (route.startsWith('/deployments') &&
        !['/deployments/verify', '/deployments/plan', '/deployments/plan/artifacts'].includes(route))
    ) {
      invalidateDeploymentReads();
    }
    return value;
  });

export const fetchWhoami = (token = '') => api<Whoami>('/whoami', token);

export interface AuthState {
  initialized: boolean;
  /** 开启时，无登录凭据的请求可直接读取经过脱敏的访客页面，不创建登录会话。 */
  public_open: boolean;
}

export interface IssuedAdminToken {
  operator_id: string;
  token: string;
  token_prefix: string;
}

export interface InitAdminResponse {
  admin: Whoami;
  session_expires_at: string;
}

export interface LoginAdminResponse {
  admin: Whoami;
  session_expires_at: string;
}

export const fetchAuthState = () => api<AuthState>('/auth/state');
export const setVisitorAccess = (enabled: boolean) =>
  api<AuthState>('/visitor-access', '', { method: 'PUT', body: JSON.stringify({ enabled }) });
export const fetchSessionWhoami = () => api<Whoami>('/whoami', '', { cache: 'no-store' });
export const fetchConsoleBootstrap = async () => {
  const bootstrap = await api<ConsoleBootstrap>('/bootstrap');
  if (typeof bootstrap.features?.cvm !== 'boolean' || bootstrap.features.cvm !== CVM_ENABLED)
    throw new Error('Console 与前端产品变体不匹配，请刷新或检查部署资源。');
  return bootstrap;
};
export const fetchOnboarding = () => api<OnboardingState>('/onboarding');
export const checkpointOnboarding = (body: OnboardingCheckpoint) =>
  api<OnboardingState>('/onboarding', '', { method: 'PUT', body: JSON.stringify(body) });
export const completeOnboarding = (probeId: string, itemId: string) =>
  post<OnboardingState>('/onboarding/complete', { probe_id: probeId, item_id: itemId });
export const initAdmin = (
  bootstrapToken: string,
  body: { operator_id: string; display_name: string; password: string; root_tenant: string },
) => api<InitAdminResponse>('/auth/init', bootstrapToken, { method: 'POST', body: JSON.stringify(body) });
export const loginAdmin = (body: { operator_id: string; password: string }) =>
  api<LoginAdminResponse>('/auth/login', '', { method: 'POST', body: JSON.stringify(body) }).then(result => {
    invalidateDeploymentReads();
    return result;
  });
export const loginUserDirect = (body: { uuid: string; token: string }) =>
  api<LoginAdminResponse>('/auth/direct-login', '', { method: 'POST', body: JSON.stringify(body) }).then(result => {
    invalidateDeploymentReads();
    return result;
  });
export const logoutAdmin = () =>
  api<{ revoked: boolean }>('/auth/logout', '', { method: 'POST' }).then(result => {
    invalidateDeploymentReads();
    return result;
  });

/* ── 修订与编译 ── */

export interface RevisionListItem {
  id: number;
  created_at: string;
  author: string | null;
  note: string | null;
  status: string;
  current: boolean;
  has_snapshot: boolean;
}
export interface RevisionList {
  current_revision: number;
  /** Coverage of the last successful configuration release; this does not assert convergence. */
  last_config_revision_id?: number | null;
  revisions: RevisionListItem[];
}

export interface Diagnostic {
  level: 'error' | 'warn' | 'info';
  code: string;
  location: string;
  message: string;
}
export interface CompileView {
  revision: number;
  summary: { errors: number; warnings: number; infos: number; can_publish: boolean };
  diagnostics: Diagnostic[];
  system: unknown;
  apps: unknown;
  redacted: boolean;
}

// 此处曾有一份硬编码的静音列表（`MUTED_DIAGNOSTIC_CODES`），其中只有 `hop.plaintext`。
// 引入它的原因成立：明文跳在当前部署中是常态，编译器对每一条跳各报一次，导致面板上
// 长期存在大量相同的警告，需要关注的内容被淹没。
//
// 但按诊断码静音是在错误的层面处理该问题：编译器将一项无法判定的事项报为警告，
// 界面只能逐条隐藏，而隐藏后「该跳是明文」这一事实也一并丢失。
//
// 编译器现已支持 `info` 级别（`Level::Info`，见 ir.md §10.3）：需要操作者留意、但不表示
// 配置存在问题的细节报为 info，不计入警告数、不触发顶栏角标，但正常显示为灰色。噪音
// 问题由级别机制解决，静音列表不再需要，已删除。
//
// 删除它同时修复了一个关联问题：静音会使面板上的条数与 `summary` 不一致，而概览页
// 当时用「总数 - errors」反推警告数，导致 2 条 info 被计为 2 条警告。

/** 面板上需要显示的诊断。两处渲染（顶栏气泡、概览页）都调用它，避免两处过滤结果不一致。 */
export const visibleDiagnostics = (list: Diagnostic[] | undefined): Diagnostic[] => list ?? [];

// 诊断的 `location` 是供程序读取的 id 字符串，编译器只能生成该形式——它不涉及名称，
// 名称是控制面的概念（`ir.md`：IR 中只有 id）。但面板面向使用者，`app-hk-01.c2/sg-01->au-01`
// 中的四个 id 都不便于识别，而同一信息用名称表示为
// 「港新线路 · 新加坡中转 → 澳洲落地」。
//
// 有两种格式，均来自 crates/：
//   `{chain}/{from}->{to}`  —— 链上的一跳（hops.rs 拼接的 `at`）
//   `{a}|{b}`               —— 一对 overlay 成员（system.rs 的链路诊断）
// 无法识别的格式原样返回：显示 id 优于显示推测的名称。
export interface DiagNames {
  node: (id: string) => string | undefined;
  chain: (id: string) => string | undefined;
}

export function formatLocation(location: string, names: DiagNames): string {
  const node = (id: string) => names.node(id) ?? id;

  const hop = location.match(/^(.+?)\/(.+?)->(.+)$/);
  if (hop) {
    const [, chainId, from, to] = hop;
    const chain = names.chain(chainId);
    const path = `${node(from)} → ${node(to)}`;
    return chain ? `${chain} · ${path}` : path;
  }

  const pair = location.match(/^([^|]+)\|([^|]+)$/);
  if (pair) return `${node(pair[1])} ↔ ${node(pair[2])}`;

  return location;
}

export const fetchRevisions = (token = '') => api<RevisionList>('/revisions?limit=50', token);
export const fetchCompile = (revision: number, token = '') => api<CompileView>(`/compile/${revision}`, token);

// 顶栏角标和诊断窗使用的数据。存在草稿时编译草稿——角标显示「0 错」而草稿中存在
// 无法通过校验的改动，会给出错误的状态。
export const fetchCompileView = (revision: number): Promise<CompileView> =>
  currentDraftRead(() => (draft.isEmpty() ? fetchCompile(revision) : draftPreview().then(p => p.compile)));

/* ── 节点 ── */

/* 与 brocade_deployment::protocol 中的同名结构逐字段对应 */
export const AGENT_PROTOCOL_VERSION = 79;
export const FORWARDING_TARGET_POLICY_PROTOCOL_VERSION = 43;
export const MIN_AGENT_PROTOCOL_VERSION = 20;
export const REALTIME_USER_TRAFFIC_PROTOCOL_VERSION = 27;
export const XRAY_HANDOFF_PROTOCOL_VERSION = 30;
export const XRAY_HANDOFF_RESTART_FALLBACK_PROTOCOL_VERSION = 40;
export const CONFIG_XRAY_FORCE_RETIREMENT_PROTOCOL_VERSION = 33;
export const VPNGATE_MAX_CANDIDATES = 16;
export const VPNGATE_CONNECT_THRESHOLD_MAX_MS = 35_000;
export const VPNGATE_DEFAULT_PROBE_WORKERS = 16;
export const VPNGATE_MAX_PROBE_WORKERS = 128;

export interface NodeVersions {
  agent_flavor?: 'base' | 'cvm' | null;
  unlock_ip_families?: boolean | null;
  unlock_connection_trace?: boolean | null;
  agent: string;
  xray: string | null;
  /** 受管路径上的 Xray 与实际服务进程分别取摘要；原子替换后、重启前两者会短暂不同。 */
  xray_installed_sha256?: string | null;
  xray_running_sha256?: string | null;
  xray_handoff?: {
    state: 'unsupported' | 'ready' | 'busy' | 'blocked';
    reason?: string | null;
  } | null;
  phantun: string | null;
  /** 可选能力；OpenVPN 或 /dev/net/tun 不可用时为 null，该机器不纳入 VPN Gate 接入节点。 */
  openvpn?: string | null;
  /** VPN Gate 目录拨测的有界并发能力；旧 Agent 缺失时按串行处理。 */
  vpngate_catalog_probe_workers?: number | null;
  wg_tools: string | null;
  /** WG 启用时为 `kernel` 或 `userspace`；WG 关闭时为 null。内核版本低于 5.6 时
      wg-quick 回退到 wireguard-go，`wg show` 的输出与内核态相同，但吞吐相差一个数量级。 */
  wg_backend: string | null;
}
export interface SpoolBacklog {
  observation: number;
  usage: number;
  /** 最近一小时内等待补报的 30 秒主机指标窗口。 */
  load?: number;
  /** 所有类型的累计总数，供旧 Console/Agent 滚动兼容。 */
  dropped: number;
  /** 新 Agent 才有；非零表示用量时间分辨率曾永久丢失。 */
  usage_dropped?: number | null;
  /** 新 Agent 才有；非零表示发布收敛证据曾被永久丢弃。 */
  observation_dropped?: number | null;
  /** 新 Agent 才有；累计被本机队列淘汰或被 Console 永久拒收的主机指标窗口。 */
  load_dropped?: number | null;
}
export interface LocalReconcileReport {
  at: number;
  actions: string[];
  /** 有值表示配置已偏移且 agent 无法自行修复，严重程度高于 actions 非空。 */
  error: string | null;
}
export type WireGuardPeerStatus = 'up' | 'down' | 'unknown';
export interface WireGuardPeerHealth {
  peer_node_id: string;
  overlay_ip: string | null;
  handshake_age_secs: number | null;
  status: WireGuardPeerStatus;
  detail: string | null;
}
export interface WireGuardHealth {
  enabled: boolean;
  error: string | null;
  peers: WireGuardPeerHealth[];
}
export interface GeodataFileState {
  sha256: string;
  bytes: number;
  modified_at: number;
}
export interface GeodataObservation {
  geoip: GeodataFileState | null;
  geosite: GeodataFileState | null;
  asset_dir: string;
}

export interface NodeInitialization {
  state: 'waiting-agent' | 'queued' | 'running' | 'succeeded' | 'manual' | 'failed';
  revision_id: number;
  deployment_id: number | null;
  reason: string | null;
}

export interface NodeAgentStateItem {
  /** Missing on older Consoles; these flags describe automatic policy, not a running round. */
  ip_maintenance?: { configured: boolean; enabled: boolean } | null;
  initialization?: NodeInitialization | null;
  node_id: string;
  tenant_id: string;
  name: string;
  public_ipv4: string | null;
  public_ipv4_country?: string | null;
  /** GeoIP answer before an operator correction is applied. */
  public_ipv4_country_detected?: string | null;
  /** Durable operator correction; absent means the displayed country follows GeoIP. */
  public_ipv4_country_override?: string | null;
  public_ipv6: string | null;
  public_ipv4_nat: boolean;
  public_ipv6_nat: boolean;
  route_ipv4: string | null;
  route_ipv6: string | null;
  observed_public_ipv4?: NodePublicIpState | null;
  observed_public_ipv6?: NodePublicIpState | null;
  token_prefix: string | null;
  token_created_at: string | null;
  token_last_used_at: string | null;
  token_revoked_at: string | null;
  agent_version: string | null;
  agent_protocol_version: number | null;
  /** Selected to probe the shared, outbound-independent VPN Gate catalogue. */
  vpngate_probe_enabled: boolean;
  /** Per-machine catalogue probe concurrency; null or absent means the machine is not selected. */
  vpngate_probe_workers?: number | null;
  /** Console receipt time of the latest accepted catalogue-probe samples; absent on older Consoles. */
  vpngate_probe_reported_at?: string | null;
  /** True after a selected machine has supplied no accepted catalogue-probe samples for thirty minutes. */
  vpngate_probe_data_stale?: boolean;
  /** Selected to collect the upstream VPN Gate directory; absent on older Consoles. */
  vpngate_catalog_enabled?: boolean;
  /** Selected to query three-provider exit-IP intelligence; absent on older Consoles. */
  vpngate_intelligence_enabled?: boolean;
  // 运行时对账。null 表示尚未上报（刚纳管尚未轮到，或协议尚未恢复），
  // 需要与上报值为零区分——界面显示为「—」而非 0，否则状态最差的机器
  // 会显示为状态最好的。
  runtime_versions: NodeVersions | null;
  /** 仅在一次 Xray 发布执行期间存在；发布结束后由 Agent 明确清空。 */
  xray_upgrade?: XrayUpgradeRuntime | null;
  spool_backlog: SpoolBacklog | null;
  last_local_reconcile: LocalReconcileReport | null;
  wireguard_health: WireGuardHealth | null;
  runtime_reported_at: string | null;
  runtime_report_fresh: boolean;
  geodata_observed: GeodataObservation | null;
  last_poll_at: string | null;
  desired_poll_fresh: boolean;
  last_usage_report_at: string | null;
  usage_generation_id?: number | null;
  usage_last_result?: {
    accepted_readings: number;
    inserted_samples: number;
    skipped_counters: number;
    /** 仅由控制面进程内的相邻轮次比较产生；重启后重新建立基线。 */
    growing_unknown_counters?: number;
    rejected_counters: number;
    gap_samples: number;
    duplicate?: boolean;
  } | null;
  xray_started_at: string | null;
  /* 该机器单独设置的 wg0 MTU；null 表示使用全局默认值 */
  mtu: number | null;
  /* 该机器覆盖的连接策略项，各字段为 null 表示使用全局默认值。
     不是合并后的结果：详情页需要区分该机器设置为 600 和全局值为 600 两种情况，
     否则清除某个字段后无法确认是否发生变化。 */
  connection: NodeConnection;
  // 是否加入 overlay。false 表示不生成 wg 配置、不加入任何链路；该机器仍可作为中继，
  // 只要有链在其上开启了中转端口——此时使用公网地址。
  overlay: boolean;
  // 该机器允许出网。编译器为链末端补全默认动作时读取该字段：允许时补 Egress，
  // 不允许时补 Block 并报 step.no-egress。它与「该链从此处出网」不同——后者取决于规则表中
  // 是否显式写有 Egress，允许出网的中继同样可能只做转发。与 overlay 一致：修改时当前值
  // 读取编译视图（经过草稿预览的那一份），此字段是编译结果尚未返回时的回退值。
  egress_allowed: boolean;
  /** Live per-node bell preference; older responses inherit enabled. */
  public_ip_change_notifications?: boolean;
  xray_enabled?: boolean;
  // 该机器的 DNS 解析器及其解析结果的使用方式。两者都是模型字段而非 agent 观测值，
  // 在此返回是为了详情页能够显示和修改——此前它们只出现在建机器表单中。
  dns: Dns;
  domain_strategy: DomainStrategy;
  // 非空表示已有退役意图。该机器在停用收敛前仍在发布计划中，期望四类产物全部关闭——
  // agent 据此移除 wg0 和 xray，而不是保持原状继续运行。
  retired_at: string | null;
  lifecycle_phase: 'active' | 'retiring' | 'retired' | 'abandoned';
  lifecycle_epoch: number;
  lifecycle_deployment_id: number | null;
  lifecycle_completed_at: string | null;
  lifecycle_last_error: string | null;
  /* 「退役完成后移出」的服务端意图，只对应当前这次退役。queued：等待退役完成，或某次尝试失败后
     正在退避重试（此时 removal_last_error 非空）；failed：有限次重试后放弃，需要手动移出。
     恢复机器会在服务端撤销它；没有安排时为 null 或缺省。 */
  removal_status?: 'queued' | 'failed' | null;
  removal_requested_at?: string | null;
  removal_last_error?: string | null;
  operationally_isolated: boolean;
  isolated_at: string | null;
  convergence_debt_count: number;
  convergence_debt_failed: boolean;
  service_reentry_ready: boolean;
  service_reentry_blockers: string[];
  /* 外部连接该机器 wg 端口的方式。`fake_tcp` 表示入站 UDP 被封禁，使用 phantun 的 TCP 封装。 */
  wg_transport_kind: 'udp' | 'fake_tcp';
  wg_fake_tcp_port: number | null;
  applied: Record<string, unknown> | null;
}

export interface NodePublicIpState {
  current_ip: string;
  country_code: string | null;
  since_at: string;
  last_seen_at: string;
  candidate_ip: string | null;
  candidate_first_seen_at: string | null;
  candidate_observations: number;
}

export type PublicIpFamily = 'v4' | 'v6';

export interface NodePublicIpEvent {
  id: number;
  family: PublicIpFamily;
  event_kind: 'first_observed' | 'changed';
  previous_ip: string | null;
  current_ip: string;
  previous_country_code: string | null;
  current_country_code: string | null;
  observed_at: string;
}

export interface NodePublicIpHistory {
  node_id: string;
  visible_days: number;
  retention_days: number;
  events: NodePublicIpEvent[];
}

export interface MachineEvent {
  id: number;
  node_id: string;
  node_name: string;
  event_kind: 'node_online' | 'node_offline' | 'public_ip_changed' | 'cpu_steal_started' | 'cpu_steal_recovered';
  family: 4 | 6 | null;
  previous_value: string | null;
  current_value: string | null;
  last_contact_at: string | null;
  incident_started_at?: string | null;
  metric_value?: number | null;
  metric_peak_value?: number | null;
  metric_threshold?: number | null;
  occurred_at: string;
}

export interface ActiveMachineIncident {
  event_id: number;
  node_id: string;
  node_name: string;
  incident_kind: 'control_plane_offline' | 'cpu_steal';
  started_at: string;
  detected_at: string;
  last_observed_at: string | null;
  current_value: number | null;
  peak_value: number | null;
}

export interface MachineEventList {
  retention_days: number;
  latest_event_id: number;
  last_seen_event_id: number;
  /** Effective personal/global incident cursor; public-IP changes remain visible until retention expiry. */
  cleared_through_event_id: number;
  /** Unread incident transitions; IP history and initial online observations do not highlight the bell. */
  unread_count: number;
  active: ActiveMachineIncident[];
  events: MachineEvent[];
}

export interface NodeLifecycleTransitionResult {
  revision_id: number;
  node_id: string;
  lifecycle: {
    node_id: string;
    lifecycle_epoch: number;
    phase: 'active' | 'retiring' | 'retired' | 'abandoned';
    intent_revision: number | null;
    deployment_id: number | null;
    requested_at: string | null;
    completed_at: string | null;
    last_error: string | null;
  };
  deployment_id: number | null;
  canceled_deployment_ids: number[];
}

// 退役与恢复是操作流程，不进入浏览器草稿。服务端在一个事务中提交模型意图、使旧发布
// 失效，并创建替代配置单。
export const setNodeStatus = (id: string, status: 'active' | 'retired') =>
  api<NodeLifecycleTransitionResult>(`/nodes/${encodeURIComponent(id)}/status`, '', {
    method: 'PUT',
    body: JSON.stringify({ status }),
  });

export interface RemoveRetiredNodesResult {
  revision_id: number;
  removed_nodes: string[];
  removed_chains: string[];
}

/** Permanently remove terminally retired machines and every chain containing one of them. */
export const removeRetiredNodes = (nodeIds: string[]) =>
  api<RemoveRetiredNodesResult>('/nodes', '', {
    method: 'DELETE',
    body: JSON.stringify({ node_ids: nodeIds }),
  });

export const abandonNode = (id: string, unregisterWarp = true) =>
  post<NodeLifecycleTransitionResult>(`/nodes/${encodeURIComponent(id)}/lifecycle/abandon`, {
    unregister_warp: unregisterWarp,
  });

/** Retire the machine if it is still active, and have the Console remove it once retirement completes. */
export const scheduleNodeRemoval = (id: string) =>
  post<NodeLifecycleTransitionResult>(`/nodes/${encodeURIComponent(id)}/lifecycle/removal`, {});

export const fetchNodes = (token = '') => api<{ nodes: NodeAgentStateItem[] }>('/nodes/agent-state', token);

export interface NodeRegionOverride {
  node_id: string;
  country_code: string | null;
}

/** Presentation metadata only: changing it does not create a model revision or deployment. */
export const saveNodeRegion = (nodeId: string, countryCode: string | null) =>
  api<NodeRegionOverride>(`/nodes/${encodeURIComponent(nodeId)}/region`, '', {
    method: 'PUT',
    body: JSON.stringify({ country_code: countryCode }),
  });

export const saveNodeNotifications = (nodeId: string, publicIpChanges: boolean) =>
  api<{ node_id: string; public_ip_changes: boolean }>(`/nodes/${encodeURIComponent(nodeId)}/notifications`, '', {
    method: 'PUT',
    body: JSON.stringify({ public_ip_changes: publicIpChanges }),
  });

export const fetchNodePublicIpHistory = (nodeId: string, days = 14) =>
  api<NodePublicIpHistory>(
    `/nodes/${encodeURIComponent(nodeId)}/public-ip-history?days=${encodeURIComponent(String(days))}`,
  );

export const fetchMachineEvents = (limit = 50, signal?: AbortSignal) =>
  api<MachineEventList>(`/notifications?limit=${encodeURIComponent(String(limit))}`, '', { signal });

export const markMachineEventsRead = (throughEventId: number) =>
  post<{ last_seen_event_id: number }>('/notifications/read', { through_event_id: throughEventId });

export const clearMachineEvents = (throughEventId: number) =>
  post<{ cleared_through_event_id: number }>('/notifications/clear', { through_event_id: throughEventId });

/* Dns 是带标签的枚举：{"t":"system"} 或 {"t":"servers","v":["1.1.1.1"]} */
export type Dns = { t: 'system' } | { t: 'servers'; v: string[] };

/* 该机器出网时的域名解析方式。取值即产物中的原值，只是拼写遵循模型的约定
   （xray 的 UseIPv4v6 在此为 use_ipv4v6，大小写由 artifacts/xray.rs 还原）。 */
export type DomainStrategy = 'use_ip' | 'use_ipv4' | 'use_ipv6' | 'use_ipv4v6' | 'use_ipv6v4' | 'as_is';

export interface ProvisionNodeRequest {
  id: string;
  tenant_id: string;
  name: string;
  public_ipv4?: string | null;
  public_ipv6?: string | null;
  public_ipv4_nat?: boolean;
  public_ipv6_nat?: boolean;
  wg_listen_port: number;
  api_port?: number | null;
  overlay: boolean;
  egress_allowed: boolean;
  dns: Dns;
  domain_strategy: DomainStrategy;
  note?: string | null;
  /** 这台机器从哪个证书组取 TLS / Hysteria 2 证书。不填即不属于任何组，那样它没有本机 TLS 证书，
      其上的 TLS 与 Hysteria 2 接入面会在编译时被拒绝——REALITY 指向外部站点的不受影响。
      组决定这台机器的 SNI，建完再改会让已发出去的订阅失效，所以在这里选。 */
  cert_label_id?: string | null;
}

export interface ProvisionNodeResult {
  revision_id: number;
  node: {
    id: string;
    tenant_id: string;
    name: string;
    public_ipv4: string | null;
    public_ipv6: string | null;
    public_ipv4_nat: boolean;
    public_ipv6_nat: boolean;
    overlay_addr: string;
    wg_public_key: string;
    wg_listen_port: number;
    api_port: number | null;
    overlay: boolean;
    egress_allowed: boolean;
    dns: Dns;
    domain_strategy: DomainStrategy;
  };
  enrollment: {
    token: string;
    token_prefix: string;
    /* null 表示不过期 */
    expires_at: string | null;
    script_url: string;
    script_sha256: string;
    install_command: string;
  };
}

export const provisionNode = (body: ProvisionNodeRequest, token = '') =>
  post<ProvisionNodeResult>('/nodes/provision', body, token);

export interface TenantListItem {
  id: string;
  name: string;
  node_count: number;
  user_count: number;
  operator_count: number;
}

export const fetchTenants = (token = '') => api<{ tenants: TenantListItem[] }>('/tenants', token);

/* ── 发布 ── */

/* 服务端使用 PlannedAction 的 kebab-case 形式：ApplyWireGuard → apply-wire-guard（WireGuard 被拆为两段） */
export type PlannedAction =
  | 'sync-cvm'
  | 'apply-phantun'
  | 'apply-hy2-port-hop'
  | 'apply-wire-guard'
  | 'apply-xray'
  | 'sync-grants'
  | 'disable-phantun'
  | 'disable-hy2-port-hop'
  | 'disable-wire-guard'
  | 'disable-xray';

export interface PlanSummary {
  total_targets: number;
  changed_targets: number;
  skipped_targets: number;
  deferred_targets: number;
  disruptive_targets: number;
  max_wave: number;
}
export interface PlannedTarget {
  node_id: string;
  status: 'pending' | 'deferred' | 'skipped';
  wave: number;
  disruptive: boolean;
  /** Machines whose listener-reference transition must converge before this change. */
  prerequisites?: string[];
  actions: PlannedAction[];
}
export interface DeploymentPlan {
  revision: number;
  targets: PlannedTarget[];
  summary: PlanSummary;
  warnings: { code: string; location: string; message: string }[];
  // 预览页「变更内容」的基线：同类上一次成功推送的 revision，与创建工单时确定的取值
  // 语义相同。null 表示该类尚未成功发布过，无可比较的基线。
  base_revision_id: number | null;
}

export interface DeploymentListItem {
  id: number;
  revision_id: number;
  status: string;
  activation_status: 'waiting' | 'activated' | 'rejected';
  settlement_status: 'converged' | 'debt' | 'uncertain';
  activated_at: string | null;
  active: boolean | null;
  actor: string | null;
  // 配置单需要写盘并重启；权限单只在运行中的 xray 内增删名单，不断开连接。
  // 两者代价相差一个数量级，界面上分别称为「变更单」和「自动化授权单」。
  kind: 'config' | 'grants';
  note: string | null;
  // 变更的起始版本：同类上一次成功推送的 revision，在创建时确定。
  // null 表示该类尚未成功发布过。
  base_revision_id: number | null;
  rollback_of_deployment_id: number | null;
  sync_of_deployment_id: number | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  total_targets: number;
  changed_targets: number;
  skipped_targets: number;
  failed_targets: number;
  debt_targets: number;
  disruptive_targets: number;
  max_wave: number;
  // 处于等待人工确认状态而非等待机器上报。含破坏性动作的波需要人工确认后才继续下发——
  // 两种等待在列表上显示相同（均为「推送中」），但一个等待机器回报、一个等待人工操作。
  awaiting_confirmation: boolean;
}

export interface DeploymentTargetDetail {
  node_id: string;
  status: string;
  error: string | null;
  wave: number;
  disruptive: boolean;
  desired_structure: unknown;
  observed_before: unknown;
  observed_after: unknown;
  verdict: unknown;
  dispatched_at: string | null;
}

export interface DeploymentDetail {
  id: number;
  revision_id: number;
  status: string;
  activation_status: 'waiting' | 'activated' | 'rejected';
  settlement_status: 'converged' | 'debt' | 'uncertain';
  activated_at: string | null;
  debt_targets: number;
  active: boolean | null;
  actor: string | null;
  note: string | null;
  base_revision_id: number | null;
  warnings: unknown;
  created_at: string;
  started_at: string | null;
  halted_at: string | null;
  finished_at: string | null;
  rollback_of_deployment_id: number | null;
  sync_of_deployment_id: number | null;
  divergence_cleared_at: string | null;
  wave_progress: DeploymentWaveProgress[];
  targets: DeploymentTargetDetail[];
}

export interface DeploymentWaveProgress {
  wave: number;
  entered_at: string;
}

export interface DeploymentCommandResult {
  deployment_id: number;
  status: string;
  active: boolean | null;
  sync_deployment_id: number | null;
  rollback_deployment_id: number | null;
}

export const planDeployment = (revision_id: number, token = '') =>
  deploymentRead<DeploymentPlan>('/deployments/plan', { revision_id }, token);

/** Actual acknowledged artifacts → planned bytes; historical revisions are not recompiled as the baseline. */
export const fetchPlanArtifacts = (revision_id: number, includeContent = false, token = '') =>
  deploymentRead<{ revision: number; targets: DeploymentTargetDetail[] }>(
    `/deployments/plan/artifacts${includeContent ? '?include=content' : ''}`,
    { revision_id },
    token,
  );

// 不传 kind 表示两类都返回。筛选在服务端执行：在前端筛选时 limit 会先被高频的权限单
// （人工权限操作和配额执行都会产生）占满，导致配置单无法返回。
export const fetchDeployments = (kind?: 'config' | 'grants', token = '') =>
  api<{ deployments: DeploymentListItem[] }>(`/deployments?limit=50${kind ? `&kind=${kind}` : ''}`, token);

/** The application shell needs only the single-flight rows that can affect its global badge. */
export const fetchActiveDeployments = (token = '') =>
  api<{ deployments: DeploymentListItem[] }>('/deployments?limit=4&active_only=true', token);

export const fetchDeployment = (id: number, token = '', includeContent = false) =>
  api<DeploymentDetail>(`/deployments/${id}${includeContent ? '?include=content' : ''}`, token);

export interface ConfigXrayForceRetirementResult {
  deployment_id: number;
  node_id: string;
  claim_generation: number;
  active_connections: number;
  reused: boolean;
}

export const forceConfigXrayRetirement = (deploymentId: number, nodeId: string) =>
  post<ConfigXrayForceRetirementResult>(
    `/deployments/${deploymentId}/targets/${encodeURIComponent(nodeId)}/xray-handoff/force`,
    {},
  );

export interface NodeIsolationCommandResult {
  node_id: string;
  isolated: boolean;
  affected_deployments: number[];
  debt_count: number;
  serving_generation: number | null;
}

export const isolateDeploymentTarget = (
  deploymentId: number,
  nodeId: string,
  request: { expected_target_status: string; acknowledge_uncertain?: boolean },
) =>
  post<NodeIsolationCommandResult>(
    `/deployments/${deploymentId}/targets/${encodeURIComponent(nodeId)}/isolate`,
    request,
  );

export const isolateNode = (nodeId: string, acknowledgeUncertain = false) =>
  post<NodeIsolationCommandResult>(`/nodes/${encodeURIComponent(nodeId)}/isolate`, {
    acknowledge_uncertain: acknowledgeUncertain,
  });

export const restoreNodeService = (nodeId: string) =>
  post<NodeIsolationCommandResult>(`/nodes/${encodeURIComponent(nodeId)}/restore-service`, {});

/**
 * 权限变更先进入 durable outbox，之后才会生成自动化授权单。如果规划阶段持续失败，
 * deployments 列表里没有任何记录，因此必须单独读取这层状态。
 */
export interface GrantAutomationStatus {
  pending_jobs: number;
  retrying_jobs: number;
  failed_jobs: number;
  max_attempts: number;
  latest_revision_id: number | null;
  oldest_pending_at: string | null;
  last_attempt_at: string | null;
  last_error: string | null;
}

export const fetchGrantAutomationStatus = (token = '') => api<GrantAutomationStatus>('/grants/automation', token);

export const createDeployment = (
  body: { revision_id: number; idempotency_key: string; note?: string | null },
  token = '',
) =>
  post<{ deployment_id: number; status: string; reused: boolean; plan: DeploymentPlan }>('/deployments', body, token);

export const createRollback = (
  body: { target_deployment_id: number; idempotency_key: string; note?: string | null },
  token = '',
) => post<{ deployment_id: number; status: string; reused: boolean; plan: DeploymentPlan }>('/rollback', body, token);

export const confirmWave = (id: number, wave: number, token = '') =>
  post<unknown>(`/deployments/${id}/waves/${wave}/confirm`, { actor: null }, token);

export const haltDeployment = (id: number, token = '') =>
  post<DeploymentCommandResult>(`/deployments/${id}/halt`, undefined, token);

// 丢弃已提交但从未下发的改动：模型回退到最近一次成功发布的版本，不需要操作任何机器。
//
// 回退到已发布的版本而非回退一个版本：计划预览显示的 diff 是「已发布 → 当前」的全部差异，
// 只回退一个版本时中间同样未下发的版本仍然存在，回退后 diff 仍然很大。
//
// 与回滚分开是因为两者代价相差一整轮收敛——改动从未离开控制面，机器上运行的仍是已发布
// 版本的产物，模型回退后下一次 verify 即为「已收敛」，不产生任何 deployment。
// 路径中携带客户端认为的当前修订，服务端会校验：期间有其他人提交时该操作失败，
// 不会连同他人刚写入的内容一并丢弃。
export interface DiscardPendingResult {
  /** 被作废的修订号，按从旧到新排列。它们在历史中标记为 aborted。 */
  discarded_revisions: number[];
  /** 丢弃后的当前修订：内容与基准版本相同的新修订号。修订号单调递增，不回退。 */
  current_revision: number;
  restored_from_revision: number;
}
export const discardPendingChanges = (id: number, token = '') =>
  post<DiscardPendingResult>(`/revisions/${id}/discard-pending`, undefined, token);

export const cancelDeployment = (id: number, token = '') =>
  post<DeploymentCommandResult>(`/deployments/${id}/cancel`, undefined, token);

export const cancelRollbackDeployment = (id: number, token = '') =>
  post<DeploymentCommandResult>(`/deployments/${id}/cancel-rollback`, undefined, token);

export const retryTarget = (id: number, nodeId: string, token = '') =>
  post<unknown>(`/deployments/${id}/targets/${nodeId}/retry`, undefined, token);

/* ── 用户与授权 ── */

export interface UserListItem {
  /** Only returned within connector read permissions; no backend address or credentials. */
  substore?: { configured: boolean; auto: boolean } | null;
  tenant_id: string;
  id: string;
  // Readonly responses remove usable credentials at the server boundary.
  uuid?: string;
  status: string;
  account_type?: 'formal' | 'test';
  /** Missing only while a newer UI is rolling over an older local Console. */
  traffic_accounting_mode?: UserTrafficAccountingMode;
  traffic_reset_day?: number;
  service_starts_at?: string | null;
  service_expires_at?: string | null;
  service_state?: UserServiceState;
  login_enabled?: boolean;
  direct_login_enabled?: boolean;
  created_at: string;
  created_revision: number | null;
}

export type UserServiceState = 'active' | 'pending' | 'expired';
export interface UserServicePolicyWrite {
  traffic_reset_day: number;
  service_starts_at: string | null;
  service_expires_at: string | null;
}
export interface UserCyclePeriod {
  tenant_id: string;
  user_id: string;
  starts_at: string;
  ends_at: string;
  reset_id?: number | null;
  reset_at?: string | null;
}

export interface UserCycleResetRequest {
  request_id: string;
  expected_reset_id: number | null;
  expected_period_start: string;
  expected_period_end: string;
}
export const resetUserCycleUsage = (tenant: string, user: string, body: UserCycleResetRequest) =>
  post<{ reset_id: number; reset_at: string; duplicate: boolean }>(
    `/users/${encodeURIComponent(tenant)}/${encodeURIComponent(user)}/cycle-usage/reset`,
    body,
  );
export interface UserCycleUsage {
  traffic_policies?: {
    tenant_id: string;
    user_id: string;
    kind: UserTrafficKind;
    app_id: string | null;
    quota_bytes: string | null;
    used_bytes: string;
    exhausted: boolean;
    suspended: boolean;
    rate_bps: number | null;
  }[];
  periods: UserCyclePeriod[];
  views: UsageMonthlyViewRow[];
  forwarding: UsageForwardingMonthlyRow[];
}
export interface UserServicePolicyPreview {
  starts_at: string;
  ends_at: string;
  access_used_bytes: number;
  forwarding_used_bytes: number;
  service_state: UserServiceState;
}
export const fetchUserCycleUsage = () => api<UserCycleUsage>('/usage/user-cycles');
const userServicePolicyPath = (tenant: string, user: string) =>
  `/users/${encodeURIComponent(tenant)}/${encodeURIComponent(user)}/service-policy`;
export const previewUserServicePolicy = (tenant: string, user: string, body: UserServicePolicyWrite) =>
  post<UserServicePolicyPreview>(`${userServicePolicyPath(tenant, user)}/preview`, body);
export const updateUserServicePolicy = (tenant: string, user: string, body: UserServicePolicyWrite) =>
  api<UserListItem>(userServicePolicyPath(tenant, user), '', { method: 'PUT', body: JSON.stringify(body) });

export type UserTrafficAccountingMode = 'single' | 'double';

export const fetchUsers = (includeDisabled = true) =>
  api<{ users: UserListItem[] }>(`/users?include_disabled=${includeDisabled}`);

export type OnlineSourceProtocol = 'vless' | 'anytls' | 'hysteria2' | 'mtproto' | 'unknown';

export interface UserOnlineSourceAccess {
  node_id: string;
  ingress_id: string;
  protocols: OnlineSourceProtocol[] | null;
  /** Agent report acceptance time for this exact ingress association. */
  last_observed_at?: string;
  /** Most recent connection creation time observed by Xray. */
  xray_last_seen_at?: string;
  /** Absent when the reporting Agent/Xray predates source-session accounting. */
  online_since_at?: string | null;
  session_uplink_bytes?: number | null;
  session_downlink_bytes?: number | null;
}

export interface UserOnlineSource {
  ip: string;
  /** Present for each completed ingress/IP epoch; reconnects have distinct identities. */
  session_id?: string;
  /** Console confirmation time, not an exact TCP disconnect timestamp. */
  offline_at?: string;
  first_observed_at: string;
  last_observed_at: string;
  xray_last_seen_at: string;
  online_since_at?: string | null;
  session_uplink_bytes?: number | null;
  session_downlink_bytes?: number | null;
  node_ids: string[];
  ingress_ids: string[];
  /** Absent on older Consoles; never infer protocols from configured listeners. */
  accesses?: UserOnlineSourceAccess[];
}

export interface UserPresence {
  tenant_id: string;
  user_id: string;
  state: 'complete' | 'partial' | 'unavailable';
  expected_nodes: number;
  reporting_nodes: number;
  /** Missing or expired source snapshots, scoped to this user's ingress nodes. Older Consoles omit it. */
  missing_nodes?: { node_id: string; last_reported_at: string | null }[];
  sources: UserOnlineSource[];
}

export interface SourceCountry {
  ip: string;
  country: string;
}

export type NetworkOperator = 'chinanet' | 'cmcc' | 'unicom' | 'cernet' | 'cstnet';

export interface SourceOperator {
  ip: string;
  operator: NetworkOperator;
}

export interface UserPresenceList {
  freshness_secs: number;
  users: UserPresence[];
  /** Local GeoIP country/region codes. Older consoles omit this field. */
  source_countries?: SourceCountry[];
  /** Local BGP-derived network attribution, omitted for unknown or ambiguous matches. */
  source_operators?: SourceOperator[];
}

export interface UserOnlineSourceHistory {
  tenant_id: string;
  user_id: string;
  retention_days: number;
  truncated: boolean;
  /** Continue reading earlier sessions. Older Consoles may omit pagination. */
  next_cursor?: string | null;
  sources: UserOnlineSource[];
  source_countries?: SourceCountry[];
  source_operators?: SourceOperator[];
}

export const fetchUserPresence = () => api<UserPresenceList>('/users/presence');
export const fetchUserOnlineSourceHistory = (tenantId: string, userId: string, before?: string) =>
  api<UserOnlineSourceHistory>(
    `/users/${encodeURIComponent(tenantId)}/${encodeURIComponent(userId)}/presence-history${before == null ? '' : `?before=${encodeURIComponent(before)}`}`,
  );

export const createUser = (body: { tenant_id: string; id: string }) =>
  immediateModelWrite(() => post<{ revision_id: number; user: UserListItem }>('/users', body));

// Permission changes bypass the browser draft.  The server commits a revision and a durable
// automatic-grants job together; the worker creates the non-disruptive grants deployment.
export const setUserStatus = (tenant: string, user: string, status: 'active' | 'disabled') =>
  api<{ revision_id: number; user: UserListItem }>(`/users/${tenant}/${user}/status`, '', {
    method: 'PUT',
    body: JSON.stringify({ status }),
  });

export const rotateUserUuid = (tenant: string, user: string) =>
  post<{ revision_id: number }>(`/users/${tenant}/${user}/rotate-uuid`, undefined);

export const fetchMyUser = () => api<UserListItem>('/me/user');

export type ForwardingProtocol = 'tcp' | 'udp' | 'tcp_udp';

/** Readonly and public responses replace dialable ports with this mask on the server. */
export type ForwardingPort = number | '***';

export interface ForwardingEntitlement {
  node_id: string;
  node_name: string;
  public_ipv4: string | null;
  public_ipv6: string | null;
  enabled: boolean;
  tcp_allowed: boolean;
  udp_allowed: boolean;
  listen_port_start: ForwardingPort;
  listen_port_end: ForwardingPort;
  max_rules: number;
  allow_private_targets: boolean;
  rule_count: number;
  desired_generation: number;
  applied_generation: number | null;
  reconcile_status: 'pending' | 'converged' | 'error';
  last_error: string | null;
  reported_at?: string | null;
  cycle_limit_bytes?: number | null;
  cycle_used_bytes?: number;
  quota_suspended?: boolean;
  quota_job_id?: number | null;
  quota_job_status?: 'queued' | 'running' | 'succeeded' | 'failed' | 'canceled' | null;
  quota_job_error?: string | null;
}

export interface ForwardingQuotaJob {
  id: number;
  node_id: string;
  suspended: boolean;
  generation: number;
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'canceled';
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

export interface ForwardingQuotaJobPage {
  jobs: ForwardingQuotaJob[];
  next_before_id: number | null;
}

const forwardingQuotaPath = (tenant: string, user: string, node: string) =>
  `/users/${encodeURIComponent(tenant)}/${encodeURIComponent(user)}/forwarding-nodes/${encodeURIComponent(node)}/quota`;
export const setForwardingQuota = (tenant: string, user: string, node: string, limit: number | null) =>
  api<ForwardingOverview>(forwardingQuotaPath(tenant, user, node), '', {
    method: 'PUT',
    body: JSON.stringify({ limit_bytes: limit }),
  });
export const fetchForwardingQuotaJobs = (tenant: string, user: string, node: string, before?: number) =>
  api<ForwardingQuotaJobPage>(
    `${forwardingQuotaPath(tenant, user, node)}/jobs${before === undefined ? '' : `?before_id=${before}`}`,
  );

export interface ForwardingRule {
  id: number;
  tenant_id: string;
  user_id: string;
  node_id: string;
  name: string;
  protocol: ForwardingProtocol;
  listen_port: ForwardingPort;
  target_host: string;
  target_port: ForwardingPort;
  enabled: boolean;
  runtime_status:
    'active' | 'pending' | 'error' | 'disabled' | 'quota-paused' | 'service-paused' | 'xray-paused' | 'unknown';
  runtime_error?: string | null;
  uplink_bytes: number;
  downlink_bytes: number;
  created_at: string;
  updated_at: string;
}

export interface ForwardingOverview {
  tenant_id: string;
  user_id: string;
  entitlements: ForwardingEntitlement[];
  rules: ForwardingRule[];
}

export interface ForwardingTcpPingResult {
  status: 'reachable' | 'failed' | 'not_run';
  code:
    | 'connected'
    | 'invalid-target'
    | 'dns-failed'
    | 'dns-busy'
    | 'dns-empty'
    | 'address-blocked'
    | 'connect-failed'
    | 'timeout'
    | 'agent-upgrade-required';
  dns_ms: number | null;
  connect_ms: number | null;
  resolved_ip: string | null;
}
export interface ForwardingProbe {
  id: string;
  rule_id: number;
  rule_updated_at: string;
  generation: number;
  state: 'queued' | 'running' | 'complete' | 'obsolete' | 'expired';
  created_at: number;
  result: ForwardingTcpPingResult | null;
}

export const fetchForwardingProbes = (tenant: string, user: string) =>
  api<ForwardingProbe[]>(`${forwardingPath(tenant, user)}/tcp-pings`);
export const startForwardingProbe = (tenant: string, user: string, ruleId: number) =>
  post<ForwardingProbe>(`${forwardingPath(tenant, user)}/${ruleId}/tcp-ping`, {});

export interface ForwardingEntitlementWrite {
  enabled: boolean;
  tcp_allowed: boolean;
  udp_allowed: boolean;
  listen_port_start: number;
  listen_port_end: number;
  max_rules: number;
  allow_private_targets: boolean;
}

export interface ForwardingRuleWrite {
  node_id: string;
  name: string;
  protocol: ForwardingProtocol;
  listen_port: number;
  target_host: string;
  target_port: number;
  enabled: boolean;
}

const forwardingPath = (tenant: string, user: string) =>
  `/users/${encodeURIComponent(tenant)}/${encodeURIComponent(user)}/forwarding`;

export const fetchForwardingOverview = (tenant: string, user: string) =>
  api<ForwardingOverview>(forwardingPath(tenant, user));

export const setForwardingEntitlement = (
  tenant: string,
  user: string,
  node: string,
  body: ForwardingEntitlementWrite,
) =>
  api<ForwardingOverview>(
    `/users/${encodeURIComponent(tenant)}/${encodeURIComponent(user)}/forwarding-nodes/${encodeURIComponent(node)}`,
    '',
    { method: 'PUT', body: JSON.stringify(body) },
  );

export const deleteForwardingEntitlement = (tenant: string, user: string, node: string) =>
  api<ForwardingOverview>(
    `/users/${encodeURIComponent(tenant)}/${encodeURIComponent(user)}/forwarding-nodes/${encodeURIComponent(node)}`,
    '',
    { method: 'DELETE' },
  );

export const createForwardingRule = (tenant: string, user: string, body: ForwardingRuleWrite) =>
  post<ForwardingOverview>(forwardingPath(tenant, user), body);

export const updateForwardingRule = (tenant: string, user: string, ruleId: number, body: ForwardingRuleWrite) =>
  api<ForwardingOverview>(`${forwardingPath(tenant, user)}/${ruleId}`, '', {
    method: 'PUT',
    body: JSON.stringify(body),
  });

export const deleteForwardingRule = (tenant: string, user: string, ruleId: number) =>
  api<ForwardingOverview>(`${forwardingPath(tenant, user)}/${ruleId}`, '', { method: 'DELETE' });

export const updateUserProfile = (
  tenant: string,
  user: string,
  body: { account_type: 'formal' | 'test'; traffic_accounting_mode?: UserTrafficAccountingMode },
) =>
  api<UserListItem>(`/users/${tenant}/${user}/profile`, '', {
    method: 'PUT',
    body: JSON.stringify(body),
  });

export interface IssuedUserLogin {
  operator_id: string;
  password: string;
  sessions_revoked: number;
}

export const issueUserLogin = (tenant: string, user: string) => post<IssuedUserLogin>(`/users/${tenant}/${user}/login`);

export interface IssuedUserDirectLogin {
  operator_id: string;
  uuid: string;
  token: string;
  sessions_revoked: number;
}

export const issueUserDirectLogin = (tenant: string, user: string) =>
  post<IssuedUserDirectLogin>(`/users/${tenant}/${user}/direct-login`);

export const revokeUserDirectLogin = (tenant: string, user: string) =>
  api<{ tenant_id: string; user_id: string; revoked: boolean }>(`/users/${tenant}/${user}/direct-login`, '', {
    method: 'DELETE',
  });

export const setUserPassword = (tenant: string, user: string, newPassword: string) =>
  api<{ operator_id: string; sessions_revoked: number }>(`/users/${tenant}/${user}/login`, '', {
    method: 'PUT',
    body: JSON.stringify({ new_password: newPassword }),
  });

export const rotateMyUuid = () => post<{ revision_id: number }>('/me/rotate-uuid');

export interface GrantProbeCapability {
  available: boolean;
  version: string | null;
  reason: string | null;
  concurrency: number;
}

export interface GrantProbePlanItem {
  id: string;
  name: string;
  app_id: string;
  app_name: string;
  chain_id: string;
  ingress_id: string;
  family: 'ipv4' | 'ipv6' | 'unknown';
  protocol: 'vless' | 'vless-encryption' | 'anytls' | 'hysteria2';
}

export interface GrantProbePlan {
  serving_revision: number;
  serving_generation: number;
  items: GrantProbePlanItem[];
}

export type GrantProbeItemStatus = 'waiting' | 'running' | 'passed' | 'failed' | 'canceled';
export interface GrantProbeJobItem extends GrantProbePlanItem {
  member_id?: string;
  member_name?: string;
  member_family?: GrantProbePlanItem['family'];
  member_protocol?: GrantProbePlanItem['protocol'];
  status: GrantProbeItemStatus;
  ttfb_ms: number | null;
  detail: string | null;
}

export type GrantProbeJobStatus = 'running' | 'completed' | 'canceled' | 'superseded';
export interface GrantProbeJob {
  id: string;
  kind?: 'grant' | 'front-combination';
  tenant_id: string;
  user_id: string;
  serving_revision: number;
  serving_generation: number;
  client_snapshot_id?: number | null;
  timeout_secs?: number;
  status: GrantProbeJobStatus;
  message: string | null;
  created_at_unix_secs: number;
  finished_at_unix_secs: number | null;
  items: GrantProbeJobItem[];
}

export const fetchGrantProbeCapability = () => api<GrantProbeCapability>('/grant-probes/capability');
export const fetchUserGrantProbePlan = (tenant: string, user: string) =>
  api<GrantProbePlan>(`/users/${tenant}/${user}/grant-probes`);
export const startUserGrantProbe = (tenant: string, user: string, itemIds: string[] = []) =>
  post<{ job: GrantProbeJob; reused: boolean }>(`/users/${tenant}/${user}/grant-probes`, {
    item_ids: itemIds,
  });
export const startFrontCombinationProbe = (
  tenant: string,
  user: string,
  body: {
    app_id: string;
    front_id: string;
    member_id: string;
    target_id: string;
    expected_serving_generation: number;
    expected_client_snapshot_id: number;
  },
) => post<{ job: GrantProbeJob; reused: boolean }>(`/users/${tenant}/${user}/front-probes`, body);
export const fetchGrantProbeJob = (id: string) => api<GrantProbeJob>(`/grant-probes/${id}`);
export const cancelGrantProbe = (id: string) => api<GrantProbeJob>(`/grant-probes/${id}`, '', { method: 'DELETE' });
export const grantProbeEventsUrl = (id: string) => `/grant-probes/${encodeURIComponent(id)}/events`;

export type TunnelProbeHealth = 'healthy' | 'degraded' | 'down' | 'paused' | 'unknown';
export type TunnelProbeJobStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'canceled' | 'unsupported';
export type TunnelProbePhase = 'queued' | 'preparing' | 'starting-xray' | 'requesting' | 'finished';
export type TunnelProbeSource = 'serving' | 'draft';
export type TunnelProbeResultStatus =
  'ok' | 'timeout' | 'connect-failed' | 'target-failed' | 'unsupported' | 'canceled' | 'interrupted';

export interface TunnelProbePolicy {
  enabled: boolean;
  interval_secs: number;
  timeout_secs: number;
  next_run_at_unix_secs: number | null;
  updated_at_unix_secs: number;
}

export interface TunnelProbeRun {
  id: number;
  tenant_id: string;
  outbound_id: string;
  outbound_name: string;
  protocol: string;
  trigger: 'manual' | 'scheduled';
  source: TunnelProbeSource;
  topology_revision: number;
  serving_generation: number | null;
  draft_sha256: string | null;
  settings_revision: number;
  timeout_secs: number;
  status: TunnelProbeJobStatus;
  phase: TunnelProbePhase;
  result: TunnelProbeResultStatus | null;
  ttfb_ms: number | null;
  http_status: number | null;
  exit_ip: string | null;
  exit_loc: string | null;
  attempt_count: number;
  error_code: string | null;
  error_detail: string | null;
  queued_at_unix_secs: number;
  started_at_unix_secs: number | null;
  finished_at_unix_secs: number | null;
  cancel_requested: boolean;
}

/** The branch of the Console's health rule that decided `health`, with the values it compared.
 * The rule and its threshold live only in the Console; clients word these values. */
export type TunnelProbeHealthReason =
  | { kind: 'not-scheduled' }
  | { kind: 'no-samples' }
  | { kind: 'stale'; latest_finished_at_unix_secs: number | null }
  | { kind: 'consecutive-failures'; count: number; latest: TunnelProbeResultStatus | null }
  | { kind: 'latest-failed'; result: TunnelProbeResultStatus | null }
  | { kind: 'low-success-rate'; succeeded: number; samples: number }
  | { kind: 'slow'; max_ttfb_ms: number; threshold_ms: number; samples: number }
  | { kind: 'healthy'; max_ttfb_ms: number | null; samples: number };

export interface TunnelProbeListItem {
  tenant_id: string;
  outbound_id: string;
  name: string;
  protocol: string;
  supported: boolean;
  unsupported_reason: string | null;
  health: TunnelProbeHealth;
  /** Absent when the Console cannot probe the tunnel; `unsupported_reason` says why. */
  health_reason: TunnelProbeHealthReason | null;
  policy: TunnelProbePolicy | null;
  latest_run: TunnelProbeRun | null;
}

export interface TunnelProbeList {
  origin: 'console';
  endpoint_url: string;
  retention_days: number;
  items: TunnelProbeListItem[];
}

export interface TunnelProbeSummary {
  window_secs: number;
  total: number;
  succeeded: number;
  success_rate: number | null;
  p50_ms: number | null;
  p95_ms: number | null;
  failures: number;
  /** `failures` split by result; the three add up to it. */
  timeouts: number;
  connect_failures: number;
  target_failures: number;
  /** Distinct exit addresses reported by successful runs in the window. */
  exit_ips: number;
}

export interface TunnelProbeView {
  item: TunnelProbeListItem;
  retention_days: number;
  /** First-byte threshold of the Console's health rule. */
  slow_ttfb_ms: number;
  summary: TunnelProbeSummary;
  /** Width of the time buckets `points` was sampled from; each point is one bucket's run. */
  bucket_secs: number;
  points: {
    run_id: number;
    finished_at_unix_secs: number;
    result: TunnelProbeResultStatus;
    ttfb_ms: number | null;
  }[];
  recent_runs: TunnelProbeRun[];
}

const tunnelProbeBase = (tenant: string, outbound: string) =>
  `/tenants/${encodeURIComponent(tenant)}/tunnels/${encodeURIComponent(outbound)}`;

export const fetchTunnelProbeCapability = () => api<GrantProbeCapability>('/tunnel-probes/capability');
export const fetchTunnelProbes = () => api<TunnelProbeList>('/tunnel-probes');
export const fetchTunnelProbe = (tenant: string, outbound: string, windowSecs = 86_400) =>
  api<TunnelProbeView>(`${tunnelProbeBase(tenant, outbound)}/probe?window_secs=${windowSecs}`);
export const startTunnelProbe = (tenant: string, outbound: string, source: TunnelProbeSource = 'serving') =>
  post<{ run: TunnelProbeRun; reused: boolean }>(`${tunnelProbeBase(tenant, outbound)}/probe-runs`, {
    source,
    ops: source === 'draft' ? draft.ops() : [],
  });
export const updateTunnelProbePolicy = (
  tenant: string,
  outbound: string,
  policy: Pick<TunnelProbePolicy, 'enabled' | 'interval_secs' | 'timeout_secs'>,
) =>
  api<TunnelProbePolicy>(`${tunnelProbeBase(tenant, outbound)}/probe-policy`, '', {
    method: 'PUT',
    body: JSON.stringify(policy),
  });
export const fetchTunnelProbeRun = (id: number) => api<TunnelProbeRun>(`/tunnel-probe-runs/${id}`);
export const cancelTunnelProbe = (id: number) =>
  api<TunnelProbeRun>(`/tunnel-probe-runs/${id}`, '', { method: 'DELETE' });

export interface ClashSubscriptionInfo {
  url: string;
  urls: {
    both: string;
    v4: string;
    v6: string;
  };
  template: string;
  haitun: ClashHaitunSubscriptionInfo | null;
  remaining_bytes: number | null;
  reset_at: string;
  expires_at: string | null;
  usage_has_gap: boolean;
}

export interface ClashHaitunSubscriptionInfo {
  template: string;
  status: 'not-created' | 'active' | 'revoked';
  urls: ClashSubscriptionInfo['urls'] | null;
  created_at: string | null;
  revoked_at: string | null;
}

// The URL is a bearer credential: it is fetched only by the subscription card on the user's
// access tab, never with the ordinary user-list response. The QR is visible by default;
// the text address keeps its token masked until the operator reveals it.
export const fetchClashSubscription = (tenant: string, user: string, signal?: AbortSignal) =>
  api<ClashSubscriptionInfo>(`/users/${tenant}/${user}/clash-subscription`, '', { signal });

export const fetchMyClashSubscription = (signal?: AbortSignal) =>
  api<ClashSubscriptionInfo>('/me/clash-subscription', '', { signal });

export const issueClashHaitunSubscription = (tenant: string, user: string) =>
  api<ClashHaitunSubscriptionInfo>(`/users/${tenant}/${user}/clash-subscription/haitun`, '', {
    method: 'POST',
  });

export const revokeClashHaitunSubscription = (tenant: string, user: string) =>
  api<ClashHaitunSubscriptionInfo>(`/users/${tenant}/${user}/clash-subscription/haitun`, '', {
    method: 'DELETE',
  });

// ── 流量额度（用户 × 项目）──
// 额度不修改任何产物——xray.json 中不写入用户——因此它是直接写入的运营参数；
// 实际超限时由配额执行器修改 grant，并走同类的自动化授权单（论证见 migrations/0001_init.sql）。
export interface UserAppQuota {
  tenant_id: string;
  user_id: string;
  app_id: string;
  limit_bytes: number;
  updated_at: string;
  // 该项目下被配额执行器撤销的接入面。必须与从未授权区分——撤销后 grants 中不再有这些记录，
  // 不说明原因时行内会显示「未授权」，与实际情况不符。
  suspended_ingresses: string[];
}

export const fetchQuotas = () => api<{ quotas: UserAppQuota[] }>('/quotas');

// limit_bytes 传 null 表示取消该额度。服务端拒绝 0——限制为 0 字节和不限量必须是
// 两个不同的取值，用同一个 0 表示会无法区分。
export const setQuota = (body: { tenant_id: string; user_id: string; app_id: string; limit_bytes: number | null }) =>
  api<{ quota: UserAppQuota | null }>('/quotas', '', {
    method: 'PUT',
    body: JSON.stringify(body),
  });

// ── 应用层：项目 / 链 / 接入面 ──
// 机器 Xray 开关属于模型配置，经草稿提交和配置发布生效。
// 请求体只声明当前支持的字段；服务端忽略新增字段以兼容滚动升级。
export interface ModelWriteResult {
  revision_id: number;
}

// 新建项目/链仍需和向导中的接入面、规则一起原子提交；既有对象的名称等客户端元数据则
// 立即落库。若对象本身尚在当前草稿中创建，后续编辑必须继续合并进那条 create 操作。
export const upsertApp = async (body: { id: string; label: string; note?: string }) => {
  const key = `app:${body.id}`;
  if (draft.snapshot().find(entry => entry.key === key)?.op.op === 'create_app') {
    draft.push({ op: 'upsert_app', app: { id: body.id, label: body.label } });
    return { revision_id: 0 } as ModelWriteResult;
  }
  return immediateModelWrite(() => post<ModelWriteResult>('/apps', body));
};

export const createApp = async (body: { id: string; label: string }) => {
  draft.push({ op: 'create_app', app: body });
  return { revision_id: 0 } as ModelWriteResult;
};

/** Persist the complete final line order produced by a drag gesture. */
export const reorderApps = async (ids: string[]) => {
  if (draft.snapshot().some(entry => entry.op.op === 'create_app')) {
    draft.push({ op: 'reorder_apps', ids });
    return { revision_id: 0 } as ModelWriteResult;
  }
  return enqueueImmediateOrder('apps', () =>
    immediateModelWrite(() =>
      api<ModelWriteResult>('/apps/order', '', { method: 'PUT', body: JSON.stringify({ ids }) }),
    ),
  );
};

/** Persist one line's complete final chain order without changing any stable chain ID. */
export const reorderChains = async (appId: string, ids: string[]) => {
  const hasPendingMembershipChange = draft
    .snapshot()
    .some(
      entry =>
        (entry.op.op === 'create_app' && entry.op.app.id === appId) ||
        (entry.op.op === 'move_chain' && (entry.op.app_id === appId || entry.op.target_app_id === appId)) ||
        ((entry.op.op === 'create_chain' || entry.op.op === 'delete_chain') && entry.op.app_id === appId),
    );
  if (hasPendingMembershipChange) {
    draft.push({ op: 'reorder_chains', app_id: appId, ids });
    return { revision_id: 0 } as ModelWriteResult;
  }
  return enqueueImmediateOrder(`chains:${appId}`, () =>
    immediateModelWrite(() =>
      api<ModelWriteResult>(`/apps/${encodeURIComponent(appId)}/chains/order`, '', {
        method: 'PUT',
        body: JSON.stringify({ ids }),
      }),
    ),
  );
};

export const upsertChain = async (
  appId: string,
  body: { id: string; tenant_id: string; name: string; subscription_country: string | null; note?: string },
) => {
  const key = `chain:${appId}/${body.id}`;
  const chain = {
    id: body.id,
    tenant_id: body.tenant_id,
    name: body.name,
    subscription_country: body.subscription_country ?? null,
  };
  if (
    draft.snapshot().find(entry => entry.key === key)?.op.op === 'create_chain' ||
    draft.ops().some(op => op.op === 'move_chain' && op.chain_id === body.id)
  ) {
    draft.push({ op: 'upsert_chain', app_id: appId, chain });
    return { revision_id: 0 } as ModelWriteResult;
  }
  return immediateModelWrite(() =>
    post<ModelWriteResult>(`/apps/${encodeURIComponent(appId)}/chains`, { ...chain, note: body.note }),
  );
};

/** Changing a billing group requires an atomic model revision and configuration publication. */
export const moveChain = async (appId: string, chainId: string, targetAppId: string) => {
  if (appId === targetAppId) return { revision_id: 0 } as ModelWriteResult;
  const last = draft.ops().at(-1);
  // A slow/failed preview can leave the source card visible. Retrying that same transition must
  // not replay it twice; later transitions (including returning to the source) stay ordered.
  if (
    last?.op === 'move_chain' &&
    last.app_id === appId &&
    last.chain_id === chainId &&
    last.target_app_id === targetAppId
  )
    return { revision_id: 0 } as ModelWriteResult;
  draft.push({ op: 'move_chain', app_id: appId, chain_id: chainId, target_app_id: targetAppId });
  return { revision_id: 0 } as ModelWriteResult;
};

export const createChain = async (
  appId: string,
  body: { id: string; tenant_id: string; name: string; subscription_country?: string | null },
) => {
  draft.push({ op: 'create_chain', app_id: appId, chain: body });
  return { revision_id: 0 } as ModelWriteResult;
};

// 全部留空时使用全局设置中的 REALITY 站点（settings.reality_site），
// 填写后作为该接入面的覆盖值。密钥对由 store 生成，不经过浏览器。
export interface CreateRealityIngress {
  fallback_mode: RealityFallbackMode;
  fallback_limits: RealityFallbackLimits;
  fallback_guard: boolean;
  dest?: string;
  server_names?: string[];
  fingerprint?: string;
  flow?: string;
}

export type RealityFallbackMode = 'global-site' | 'node-certificate' | 'custom-site';

export interface RealityFallbackRateLimit {
  after_bytes: number;
  bytes_per_sec: number;
  burst_bytes_per_sec: number;
}

export type RealityFallbackLimits =
  | { mode: 'off' }
  | { mode: 'balanced' }
  | { mode: 'strict' }
  | { mode: 'custom'; upload: RealityFallbackRateLimit; download: RealityFallbackRateLimit };

/* 上行模式。四个取值 xray 均支持，拼写错误时它在启动阶段即拒绝。
 *
 * 该字段在客户端表示发送方式，在服务端表示接受哪一种——同一字段两侧含义不同。
 * 实测十六种服务端/客户端组合（26.4.25）：服务端不设置时接受全部；设置后只接受该一种。
 *
 * 服务端设置后只接受该一种；而客户端未设置（auto）时发送哪一种取决于其下的安全层——
 * 实测 REALITY 下发送 stream-one，TLS 下发送 packet-up。因此设置后旧订阅是否仍可用
 * 无法仅由该值判断。
 *
 * 'auto' 只是界面上的一个档位，产物两侧都不写入该值——两端各自解析到相同结果，
 * 写入会将一个默认值变为一项限制条件。 */
export type XhttpMode = 'auto' | 'packet-up' | 'stream-up' | 'stream-one';

export interface XhttpXmuxRange {
  from: number;
  to: number;
}

export interface XhttpXmux {
  max_concurrency?: number | null;
  max_connections?: number | null;
  h_max_request_times: XhttpXmuxRange;
  h_max_reusable_secs: XhttpXmuxRange;
  h_keep_alive_period_secs?: number | null;
}

export const DEFAULT_XHTTP_XMUX: XhttpXmux = {
  max_concurrency: 1,
  max_connections: null,
  h_max_request_times: { from: 600, to: 900 },
  h_max_reusable_secs: { from: 1800, to: 3000 },
  h_keep_alive_period_secs: null,
};

export interface XhttpTuning {
  x_padding_bytes?: XhttpXmuxRange | null;
}

export const DEFAULT_XHTTP_TUNING = {
  x_padding_bytes: { from: 100, to: 1000 },
} as const;

export interface Xhttp {
  path: string;
  host?: string | null;
  xmux?: XhttpXmux | null;
  tuning?: XhttpTuning | null;
  mode?: XhttpMode;
  download?: XhttpDownload | null;
}

export interface XhttpDownload {
  v4?: ProjectionDownloadEndpoint | null;
  v6?: ProjectionDownloadEndpoint | null;
}

/* 接入面的完整链路配置：协议、安全层、传输层作为一个**经过验证的组合**统一命名，
 * 而不是三个独立的维度。
 *
 * 不拆分为正交字段的原因：这几个维度并不独立。Vision 流控 + XHTTP 可以编译通过、
 * `xray -test` 也通过，但运行后所有连接都被拒绝。字段正交意味着该组合可以被表达出来，
 * 只能依靠校验器事后拦截。
 *
 * `vless-reality` 是默认值，也是该字段引入之前所有接入面的配置。
 * `vless-reality-xhttp` 将多条流复用到一条 HTTP/2 连接上，握手次数因此减少——而在 REALITY 下，
 * 每次握手都需要服务端建立到借用站点的连接以获取证书，因此减少的不只是握手，还有相应流量。
 * 代价是队头阻塞：多路复用共用一条 TCP，丢包会阻塞该连接上的所有流。链路质量越差，
 * 并发数应设置得越小。 */
export type TransportKind = 'vless-reality' | 'vless-reality-xhttp' | 'vless-tls' | 'vless-tls-xhttp';

export type HysteriaCongestion = 'brutal' | 'bbr' | 'reno' | 'force-brutal';

/* BBR 策略。只在该连接实际使用 BBR 时读取：选择 bbr，或 brutal 因本端发送带宽 / 对端接收带宽回退。 */
export type HysteriaBbrProfile = 'standard' | 'conservative' | 'aggressive';

/* finalmask.quicParams 中除拥塞控制和带宽之外的调优项。
 *
 * 每一项均可缺省，缺省表示不写入该键，由 xray 使用其自身版本的默认值。写入我们认为的默认值
 * 会把当前上游的默认值固化进产物，使产物不再随部署的版本变化。
 *
 * 取值范围取自 xray 的构建期校验，超出范围会导致启动失败：窗口 ≥ 16384 字节，
 * 空闲超时 4–120 秒，保活 2–60 秒，并发流 ≥ 8。 */
export interface HysteriaQuic {
  init_stream_receive_window?: number | null;
  max_stream_receive_window?: number | null;
  init_connection_receive_window?: number | null;
  max_connection_receive_window?: number | null;
  max_idle_timeout_secs?: number | null;
  keep_alive_period_secs?: number | null;
  max_incoming_streams?: number | null;
  disable_path_mtu_discovery?: boolean;
}

export const HY2_QUIC_LIMITS = {
  window: { min: 16384 },
  idle: { min: 4, max: 120 },
  keepalive: { min: 2, max: 60 },
  streams: { min: 8 },
} as const;

export interface Hysteria2Settings {
  /* 该线路自身的 UDP 监听端口，不是接入面的端口。两条线此前共用 ingress.port，
   * 引入端口跳跃后不再可行：跳转是对一段端口的重定向规则，遗漏 `-p udp` 会同时影响
   * 同号的 TCP 一侧。 */
  port: number;
  /* 客户端轮换使用的 UDP 端口区间，闭区间；null 表示只连接 port。
   * 该区间必须包含 port——服务端只监听该端口，其余端口通过机器上的 DNAT 转发到它。 */
  hop?: { start: number; end: number } | null;
  bandwidth: { up?: string | null; down?: string | null };
  congestion: HysteriaCongestion;
  bbr_profile?: HysteriaBbrProfile;
  quic?: HysteriaQuic;
  obfs?: { kind: 'salamander'; password: string } | null;
  masquerade: { kind: 'not-found' } | { kind: 'proxy'; url: string };
}

export type AnyTlsMasquerade =
  | { kind: 'not-found'; headers?: Record<string, string> }
  | { kind: 'string'; content: string; headers?: Record<string, string>; status_code?: number };

export interface AnyTlsSettings {
  /** AnyTLS owns its own TCP listener and does not reuse `Ingress.port`. */
  port: number;
  /** Outer stream security. */
  security: 'tls' | 'reality';
  /** AnyTLS's own effective REALITY target; it is independent from VLESS on the same ingress. */
  reality?: {
    dest: string;
    server_names: string[];
    fingerprint: string;
    flow?: string | null;
    fallback_mode?: RealityFallbackMode;
    fallback_limits?: RealityFallbackLimits;
    fallback_guard?: boolean;
  } | null;
  /** One padding grammar line per array item. Empty means Xray's built-in scheme. */
  padding_scheme?: string[];
  /** Client session pool check interval in seconds. Empty means Xray's default of 30s. */
  idle_session_check_interval_secs?: number | null;
  /** Client idle session lifetime in seconds. Empty means the client's default of 30s. */
  idle_session_timeout_secs?: number | null;
  /** Minimum number of idle client sessions to retain. Empty means Xray's default of 0. */
  min_idle_session?: number | null;
  /** Default is the explicit 404 masquerade. */
  masquerade: AnyTlsMasquerade;
}

export type Transport =
  | { kind: 'vless-reality' }
  | { kind: 'vless-reality-xhttp'; xhttp: Xhttp }
  | { kind: 'vless-tls' }
  | { kind: 'vless-tls-xhttp'; xhttp: Xhttp };

/* 一个接入面启用哪几条线。两条不是二选一：TCP 和 UDP 各建立一个 inbound，共用同一份凭据和
 * 同一条授权，客户端可使用其中任意一条。至少需要启用一条——服务端的类型定义和库中的
 * CHECK 约束都有此要求，前端通过 `wiresAreValid` 在保存前拦截。 */
export interface VlessEncryptionOptions {
  appearance: 'native' | 'xorpub' | 'random';
  ticket_lifetime: string;
  client_mode: '0rtt' | '1rtt';
  server_padding: string;
  client_padding: string;
}
export interface VlessEncryptionSettings {
  port: number;
  options?: VlessEncryptionOptions;
}

export interface MtProtoSettings {
  port: number;
}

export interface Wires {
  vless_encryption?: VlessEncryptionSettings | null;
  vless?: Transport | null;
  anytls?: AnyTlsSettings | null;
  hysteria2?: Hysteria2Settings | null;
  mtproto?: MtProtoSettings | null;
}

export const wiresAreValid = (wires: Wires) =>
  !!wires.vless || !!wires.anytls || !!wires.hysteria2 || !!wires.vless_encryption || !!wires.mtproto;

/* 该档位是否需要机器自有证书。REALITY 借用其他站点，机器上没有证书；TLS 使用自有证书，
 * 未签发时该接入面不可用（编译器会拦截，`ingress.tls-no-certificate`）。 */
export const transportNeedsCertificate = (kind: TransportKind) => kind === 'vless-tls' || kind === 'vless-tls-xhttp';

/* 只要有一条线使用自有证书就需要证书。hy2 必然使用，TLS 两档同样使用。 */
export const wiresNeedCertificate = (wires: Wires) =>
  (!!wires.anytls && wires.anytls.security === 'tls') ||
  !!wires.hysteria2 ||
  (!!wires.vless && transportNeedsCertificate(wires.vless.kind));

export const transportIsXhttp = (kind: TransportKind) => kind === 'vless-reality-xhttp' || kind === 'vless-tls-xhttp';

export interface UpsertIngressBody {
  id: string;
  chain_id: string;
  node_id: string;
  bind: string;
  port: number;
  reality: CreateRealityIngress;
  wires: Wires;
  projection: IngressProjection;
  /** 该入口拒绝承载的流量类型。 */
  guard: IngressGuard;
  note?: string;
}

/** 入口级的限制。每一项编译为一条 block 规则，排在该链自身规则之前。 */
export interface IngressGuard {
  /** 机房内网和机队自身的覆盖网段。用于补足隔离，不属于滥用防护。 */
  no_private: boolean;
  /** BT，按协议识别而非端口。要求该入口启用嗅探。 */
  no_bittorrent: boolean;
  /** 25 / 465 / 587。发送垃圾邮件是机器 IP 被列入黑名单的主要原因。 */
  no_mail: boolean;
  /** 反射放大攻击常用的几个 UDP 端口。 */
  no_udp_amplification: boolean;
  /** 除 443 外的全部 UDP。限制范围最大的一档，会影响游戏和语音，默认关闭。 */
  tcp_and_quic_only: boolean;
  /** 是否阻断 CN GeoIP 来源，以及覆盖的地址族。 */
  cn_source_block: CnSourceBlock;
}

export type CnSourceBlock = 'off' | 'ipv4' | 'ipv4-and-ipv6';

// 对外投影：订阅中写入的地址。两个地址族相互独立，某一族缺省（或为 null）表示该族不投影。
//
// 「不投影」不能用空 host 表示——空串表示已启用但未填写，服务端通过
// `ingress.projection-blank` 拒绝。该类型中不存在 `host: ''` 这一合法状态：
// 关闭时不传该族即可。
export interface ProtocolProjection {
  v4?: ProjectionEndpoint | null;
  v6?: ProjectionEndpoint | null;
}

/** VLESS keeps the historical root pair for wire compatibility. The optional protocol pairs
 * distinguish a legacy shared mapping (missing) from an explicit direct mapping (`{}`). */
export interface IngressProjection extends ProtocolProjection {
  vless_encryption?: ProtocolProjection | null;
  anytls?: ProtocolProjection | null;
  hysteria2?: ProtocolProjection | null;
  mtproto?: ProtocolProjection | null;
}

export type ProjectionProtocol = 'vless' | 'vless_encryption' | 'anytls' | 'hysteria2' | 'mtproto';

export interface ProjectionEndpoint {
  host: string;
  port: number;
}

export interface ProjectionDownloadEndpoint {
  host: string;
  port: number;
  /** REALITY 分离下载在节点上实际监听的 TLS 端口；TLS + XHTTP 不需要该字段。 */
  origin_port?: number | null;
  http_host?: string | null;
  mux?: number | null;
}

export const upsertIngress = async (appId: string, body: UpsertIngressBody, base?: UpsertIngressBody) => {
  const { note: _note, ...ingress } = body;
  if (base) {
    const { note: _baseNote, ...baseIngress } = base;
    draft.pushIngress(appId, baseIngress, ingress);
  } else {
    draft.push({ op: 'upsert_ingress', app_id: appId, ingress });
  }
  return { revision_id: 0 } as ModelWriteResult;
};

export const createIngress = async (appId: string, body: UpsertIngressBody) => {
  const { note: _note, ...ingress } = body;
  draft.push({ op: 'create_ingress', app_id: appId, ingress });
  return { revision_id: 0 } as ModelWriteResult;
};

export type GrantWrite = {
  app_id: string;
  tenant_id: string;
  user_id: string;
  ingress_id: string;
  enabled: boolean;
};

export const upsertGrant = async (grant: GrantWrite) => {
  if (
    draft.ops().some(op => op.op === 'move_chain' && (op.app_id === grant.app_id || op.target_app_id === grant.app_id))
  ) {
    draft.push({ op: 'upsert_grant', grant });
    return { revision_id: 0 };
  }
  return immediateModelWrite(() => post<{ revision_id: number }>('/grants', grant));
};

// A new chain's ingress does not exist until its structural draft commits, so the wizard stages
// its initial grants in that same transaction.  Normal permission edits use `upsertGrant` above.
export const stageGrant = (grant: GrantWrite) => {
  draft.push({ op: 'upsert_grant', grant });
};

// ── 规则表 ──
// 与 brocade-core::model 逐字段对应。两个枚举的 tag 风格不同，注意区分：
// DestMatch 使用邻接标签（内容在 v 中），Action 使用内部标签（字段平铺）。
//   {"m":{"t":"geosite","v":["cn"]},"a":{"t":"forward","to":"sg-01"}}
// Rule 的键是 m 和 a（服务端通过 #[serde(rename)] 指定）。
export type DestMatch =
  | { t: 'any' }
  | { t: 'sniffing_failed' }
  | { t: 'domain_suffix'; v: string[] }
  | { t: 'domain_keyword'; v: string[] }
  | { t: 'domain_regex'; v: string }
  | { t: 'geosite'; v: string[] }
  | { t: 'ip_cidr'; v: string[] }
  | { t: 'geoip'; v: string[] }
  | { t: 'port'; v: string[] }
  | { t: 'network'; v: 'tcp' | 'udp' }
  | { t: 'all'; v: DestMatch[] };

// 该跳连接对端时使用的地址。不填写表示使用 overlay。
//
// 地址配置在链上，不从节点推导。一台机器可能有多个可达地址（公网、机房内网），
// 使用哪一个由该链决定：同一台中继，机房内的邻居应走内网，外部应走公网。
// 编译器无法判断哪两台之间内网可直达，判断错误的表现是该跳走了另一条路径且无提示。
//
// overlay 档使用符号引用而非固定地址：overlay 地址由系统分配，手动填写容易出错，
// 且修改网段时会导致整条链失效。
export type HopDial =
  | { t: 'overlay' }
  | { t: 'addr'; v: string }
  // 反向接入：不主动连接对端，由对端连接本机。与 overlay 一样使用符号引用——地址是本机的，
  // 由编译器从节点属性推导，端口取本机在该链上的中转端口。
  // 地址族需要显式指定：两个族的可达性相互独立，不做自动选择。
  | { t: 'reverse'; v: 'v4' | 'v6' };

// 引用监听只描述如何到达拥有者机器；端口始终取被引用 Step 的 hop_in.port。
// 公网档保存地址族而非当前 IP，因此节点换地址后不会把旧 IP 悄悄变成自定义地址。
// 自定义档也只保存主机，不允许携带端口；反向接入无法进入目标监听，类型上不提供。
export type ListenerDial = { t: 'overlay' } | { t: 'public'; v: 'v4' | 'v6' } | { t: 'addr'; v: string };

// 该跳发起的连接的使用方式。
//
// 只对本机发起的跳有效。reverse 是对端连接本机，本机没有可复用的出站连接——该档位
// 在界面上不显示（reverseTargets 使用另一个面板），编译器也会拒绝。
export type HopPool =
  | { t: 'none' }
  /* 省略或置空 v 表示跟随 settings.relay_mux；v 存在时必须是整组覆盖。 */
  | { t: 'mux'; v?: HopMux | null };

export interface HopMux {
  concurrency: number;
  /** 复用阈值内尽力维持的空闲预热目标。 */
  prewarm_workers: number;
  /** 总 Worker 复用阈值，允许业务突发超过。 */
  reuse_threshold: number;
  max_probing_workers: number;
  probe_interval_ms: number;
  probe_timeout_ms: number;
  idle_ttl_ms: number;
  max_requests_per_worker: number;
}

export const DEFAULT_HOP_MUX: HopMux = {
  concurrency: 1,
  prewarm_workers: 0,
  reuse_threshold: 2,
  max_probing_workers: 1,
  probe_interval_ms: 5000,
  probe_timeout_ms: 2000,
  idle_ttl_ms: 24000,
  max_requests_per_worker: 128,
};

export function hopMuxError(value: HopMux): string | null {
  if (!Number.isInteger(value.concurrency) || value.concurrency < 1 || value.concurrency > 128)
    return '复用流数量必须在 1–128 之间';
  if (!Number.isInteger(value.prewarm_workers) || value.prewarm_workers < 0) return '预热目标必须为非负整数';
  if (!Number.isInteger(value.reuse_threshold) || value.reuse_threshold < 1) return '复用阈值必须为正整数';
  // Xray's worker counts are uint32. This is the wire/config representation
  // boundary, not an application-level pool-size policy.
  if (value.prewarm_workers > 0xffffffff || value.reuse_threshold > 0xffffffff)
    return '连接池数量超出 uint32 字段可表示范围（4294967295）';
  if (value.prewarm_workers > value.reuse_threshold) return '预热目标不能大于复用阈值';
  if (
    !Number.isInteger(value.max_probing_workers) ||
    value.max_probing_workers < 1 ||
    value.max_probing_workers > value.reuse_threshold
  )
    return '探活并发必须在 1 与复用阈值之间';
  if (!Number.isInteger(value.probe_interval_ms) || value.probe_interval_ms < 2000 || value.probe_interval_ms > 60000)
    return '探活周期必须在 2000–60000 ms 之间';
  if (
    !Number.isInteger(value.probe_timeout_ms) ||
    value.probe_timeout_ms < 200 ||
    value.probe_timeout_ms > 10000 ||
    value.probe_timeout_ms >= value.probe_interval_ms
  )
    return '探活超时必须在 200–10000 ms 之间，且小于探活周期';
  if (!Number.isInteger(value.idle_ttl_ms) || value.idle_ttl_ms < 1000) return '超额空闲寿命必须不小于 1000 ms';
  if (value.idle_ttl_ms > 0xffffffff) return '超额空闲寿命超出可表示范围（4294967295 ms）';
  if (value.idle_ttl_ms < value.probe_interval_ms + value.probe_timeout_ms)
    return '超额空闲寿命必须覆盖一个探活周期和探活超时';
  if (
    !Number.isInteger(value.max_requests_per_worker) ||
    value.max_requests_per_worker < 1 ||
    value.max_requests_per_worker > 65535
  )
    return '累计子连接上限必须在 1–65535 之间';
  return null;
}

export type RuleAction =
  | { t: 'forward'; to: string; dial: HopDial; pool: HopPool }
  | {
      t: 'reuse_listener';
      listener: ListenerRef;
      dial: ListenerDial;
      pool: HopPool;
    }
  | { t: 'egress'; send_through?: string | null }
  | { t: 'proxy'; outbound: string }
  | { t: 'block' };

/** A relay listener's durable owner key. Port and wire stay on the referenced SnapshotStep. */
export interface ListenerRef {
  chain: string;
  node: string;
}

export interface EgressDnsResolution {
  /** Historical single-address strings and structured groups share one field. */
  address: string | string[];
  port: number;
  transport: 'udp' | 'tcp';
  address_strategy: 'use_ip' | 'use_ipv4v6' | 'use_ipv6v4' | 'use_ipv4' | 'use_ipv6';
  fallback: 'stop' | 'machine';
}

export const EGRESS_DNS_EDITOR_MAX_MEMBERS = 3;
export const egressDnsMembers = (address: EgressDnsResolution['address']): string[] =>
  (Array.isArray(address) ? address : address.split(/[,，]/)).map(value => value.trim());
export const egressDnsAddressText = (address: EgressDnsResolution['address']): string =>
  Array.isArray(address) ? address.join(', ') : address;
export const egressDnsEndpointText = (resolution: EgressDnsResolution): string =>
  egressDnsMembers(resolution.address)
    .map(address => `${address.includes(':') ? `[${address}]` : address}:${resolution.port}`)
    .join(', ');

function canonicalDnsIp(address: string): string | null {
  if (address.includes(':')) {
    try {
      return new URL(`http://[${address}]/`).hostname.slice(1, -1);
    } catch {
      return null;
    }
  }
  const parts = address.split('.');
  return parts.length === 4 && parts.every(part => /^(0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255)
    ? parts.join('.')
    : null;
}

export function egressDnsIssue(resolution: EgressDnsResolution): string | null {
  const members = egressDnsMembers(resolution.address);
  if (members.length > EGRESS_DNS_EDITOR_MAX_MEMBERS) return '每组最多 3 个 DNS 地址';
  if (members.some(address => !address)) return '请填写完整的 DNS 地址，用逗号分隔';
  if (members.some(address => canonicalDnsIp(address) === null)) return 'DNS 地址须为 IPv4 或 IPv6，端口在右侧填写';
  if (!Number.isInteger(resolution.port) || resolution.port < 1 || resolution.port > 65535)
    return 'DNS 端口须为 1–65535';
  return null;
}

export function normalizedEgressDns(resolution: EgressDnsResolution): EgressDnsResolution {
  const issue = egressDnsIssue(resolution);
  if (issue) throw new Error(issue);
  const members = [...new Set(egressDnsMembers(resolution.address).map(address => canonicalDnsIp(address)!))];
  return { ...resolution, address: members.length === 1 ? members[0] : members };
}

export type ExternalOutboundProtocol =
  | { t: 'anytls'; v: { credential: string } }
  | {
      t: 'vless';
      v: {
        credential: string;
        encryption: string;
        flow?: string | null;
        transport: ExternalVlessTransport;
        final_mask?: Record<string, unknown> | null;
      };
    }
  /** The legacy discriminator also carries supported classic Shadowsocks methods. */
  | { t: 'shadowsocks2022'; v: { credential: string; method: string } }
  | { t: 'socks5'; v: { username?: string | null; credential: string } }
  | { t: 'http_connect'; v: { username?: string | null; credential: string } }
  | {
      t: 'wireguard';
      v: {
        credential: string;
        peer_public_key: string;
        local_addresses: string[];
        mtu: number;
        reserved: number[];
        keep_alive: number;
        allowed_ips: string[];
        no_kernel_tun: boolean;
        domain_strategy: 'ForceIP' | 'ForceIPv4' | 'ForceIPv6' | 'ForceIPv4v6' | 'ForceIPv6v4';
      };
    }
  | {
      t: 'warp';
      v: { http_version: 'h3' | 'h2'; remote_dns: string[] };
    }
  | {
      /** A node-managed country pool. Provider profiles never cross the client boundary. */
      t: 'vpngate';
      v: {
        country_code: string;
        /** Missing means a measured country pool; present pins the outbound to one relay. */
        server_id?: string | null;
        /** Nonempty restricts failover to this manual pool; empty uses the automatic country pool. */
        server_ids?: string[];
        max_connect_ms: number;
        min_download_bps: number;
        max_candidates: number;
      };
    };

export interface ExternalWarpBinding {
  node: string;
  device_id: string;
  account_id: string;
  registered_at: string;
  /** null 表示跟随逻辑隧道默认值。 */
  endpoint_address?: string | null;
  endpoint_port?: number | null;
  /* 服务端会完全移除私钥；仅历史/未打码数据形状允许它存在。 */
  private_key?: string;
  peer_public_key: string;
  local_addresses: string[];
}

export type ExternalVlessTransport =
  | { t: 'raw' }
  | { t: 'kcp'; v: { mtu?: number | null; tti?: number | null } }
  | { t: 'websocket'; v: { path: string; host?: string | null } }
  | { t: 'http'; v: { path: string; host?: string | null } }
  | {
      t: 'grpc';
      v: { service_name: string; mode?: 'gun' | 'multi' | 'guna'; authority?: string | null };
    }
  | { t: 'http_upgrade'; v: { path: string; host?: string | null } }
  | {
      t: 'xhttp';
      v: {
        path: string;
        host?: string | null;
        mux?: number | null;
        mode?: XhttpMode;
        download?: {
          address: string;
          port: number;
          security: ExternalOutboundSecurity;
          path: string;
          host?: string | null;
          mux?: number | null;
          mode?: XhttpMode;
        } | null;
        extra?: Record<string, unknown> | null;
      };
    };

export type ExternalOutboundSecurity =
  | { t: 'none' }
  | {
      t: 'tls';
      v: {
        server_name: string;
        fingerprint: string;
        allow_insecure?: boolean;
        alpn?: string[];
        ech_config_list?: string | null;
        pinned_peer_cert_sha256?: string | null;
        verify_peer_cert_by_name?: string | null;
      };
    }
  | {
      t: 'reality';
      v: {
        server_name: string;
        public_key: string;
        short_id: string;
        fingerprint: string;
        mldsa65_verify?: string | null;
        spider_x?: string | null;
      };
    };

/** A reusable proxy managed outside the Brocade fleet. Credentials arrive redacted. */
export interface ExternalOutbound {
  id: string;
  tenant: string;
  name: string;
  address: string;
  port: number;
  protocol: ExternalOutboundProtocol;
  security: ExternalOutboundSecurity;
  /** Absent / AsIs preserves the target domain for remote resolution. */
  target_strategy?: DomainStrategy | null;
  bindings: ExternalWarpBinding[];
}

export type ExternalOutboundWrite = Omit<ExternalOutbound, 'tenant' | 'bindings'> & {
  tenant_id: string;
};

export const deleteExternalOutbound = async (tenantId: string, id: string) => {
  draft.push({ op: 'delete_external_outbound', tenant_id: tenantId, id });
  return { revision_id: 0 } as ModelWriteResult;
};

export const upsertExternalOutbound = async (outbound: ExternalOutboundWrite) => {
  draft.push({ op: 'upsert_external_outbound', outbound });
  return { revision_id: 0 } as ModelWriteResult;
};

export interface VpngateCatalogStatus {
  enabled: boolean;
  interval_secs: number;
  /** Absent only when a development frontend is connected to an older Console. */
  probe_success_cooldown_secs?: number;
  /** Absent only when a development frontend is connected to an older Console. */
  probe_performance_cooldown_secs?: number;
  /** Absent only when a development frontend is connected to an older Console. */
  probe_shard_rotation_secs?: number;
  source_url: string;
  next_sync_at_unix_secs: number;
  syncing: boolean;
  last_success_run_id: number | null;
  last_error_code: string | null;
  last_error_detail: string | null;
  current_servers: number;
  retained_servers: number;
  retained_observations: number;
}

export interface VpngateSyncHistoryPoint {
  finished_at_unix_secs: number;
  current_servers: number;
  /** Unique server IDs first observed in this successful sync run; absent on older Consoles. */
  first_seen_servers?: number;
  accepted_rows: number;
  rejected_rows: number;
}

export interface VpngateCountrySummary {
  country_code: string;
  country_name: string;
  /** Servers observed in the latest complete provider snapshot. */
  current_servers: number;
  /** Persistent directory count, including servers absent from the latest snapshot. */
  retained_servers?: number;
  /** Servers that currently pass every configured admission gate, capped at sixteen per region. */
  candidate_servers: number;
  measured_successful: number;
}

export interface VpngateOverview {
  /** Absent on older Consoles that ignore manual pool membership. */
  manual_pools_supported?: boolean;
  status: VpngateCatalogStatus;
  admission_policy: VpngateAdmissionPolicy;
  /** Absent on Consoles from before configurable intelligence refresh was introduced. */
  intelligence_policy?: VpngateIntelligencePolicy;
  /** Only configuration state is readable; the stored API key is never returned. */
  intelligence_credentials?: VpngateIntelligenceCredentials;
  /** Most recent successful catalogue collections, oldest first. Absent on older Consoles. */
  sync_history?: VpngateSyncHistoryPoint[];
  countries: VpngateCountrySummary[];
}

export interface VpngateServerView {
  id: string;
  hostname: string;
  ip: string;
  country_code: string;
  country_name: string;
  ping_ms: number | null;
  catalog_speed_bps: number;
  vpn_sessions: number;
  last_seen_at_unix_secs: number;
  /** False means retained from an earlier provider snapshot; it may still qualify through probes. */
  seen_in_latest_sync?: boolean;
  /** In the globally qualified candidate set; at most sixteen entries per country. */
  active: boolean;
  /** One-based backend ranking after admission; absent for nodes outside the candidate ranking. */
  candidate_rank?: number | null;
  /** Provider-local Pareto frontier used as the first candidate ordering key. */
  pareto_layer?: number | null;
  /** Fleet quality uses one latest fresh sample per probing machine, never cumulative counts. */
  global_download_bps?: number | null;
  global_connect_ms?: number | null;
  measured_nodes: number;
  successful_samples: number;
  latest_probe_status: string | null;
  /** Fleet-wide consecutive catalogue failures; one or two are under priority review, three suspend qualification. */
  consecutive_probe_failures?: number;
  /** A failed candidate's twenty-minute review window ends at this Unix timestamp. */
  probe_eligible_until_unix_secs?: number | null;
  latest_exit_ip: string | null;
  latest_exit_country_code: string | null;
  latest_connect_ms: number | null;
  latest_download_bps: number | null;
  latest_ip_scores: VpngateIpScore[];
  latest_ip_networks: VpngateIpNetwork[];
  latest_error_code: string | null;
  latest_probed_at_unix_secs: number | null;
  latest_successful_probed_at_unix_secs: number | null;
  intelligence_verified_at_unix_secs: number | null;
  intelligence_stale: boolean;
}

export type VpngateDirectoryFilter =
  'all' | 'candidate' | 'successful' | 'failed' | 'reviewing' | 'suspended' | 'pending' | 'current' | 'retained';
export type VpngateDirectorySort = 'candidate' | 'download' | 'connect' | 'catalog' | 'samples' | 'recent' | 'hostname';

export interface VpngateServerPageRequest {
  page: number;
  page_size: number;
  search: string;
  filter: VpngateDirectoryFilter;
  sort: VpngateDirectorySort;
}

export interface VpngateServerPage {
  items: VpngateServerView[];
  total: number;
  page: number;
  page_size: number;
}

const optionalNumberOrder = (left: number | null | undefined, right: number | null | undefined, descending = false) => {
  if (left == null) return right == null ? 0 : 1;
  if (right == null) return -1;
  return descending ? right - left : left - right;
};

/** Keep a new UI usable during a rolling restart in which an older Console still returns the
 * complete array. This path reproduces the server contract locally and can be removed after the
 * compatibility window; normal installations only receive VpngateServerPage. */
function legacyVpngateServerPage(items: VpngateServerView[], request: VpngateServerPageRequest): VpngateServerPage {
  const term = request.search.trim().toLowerCase();
  const nowUnixSecs = Math.floor(Date.now() / 1000);
  const filtered = items.filter(item => {
    const failures = item.consecutive_probe_failures ?? 0;
    const reviewExpired =
      failures >= 1 &&
      failures < 3 &&
      item.probe_eligible_until_unix_secs != null &&
      item.probe_eligible_until_unix_secs < nowUnixSecs;
    const matchesFilter =
      request.filter === 'all' ||
      (request.filter === 'candidate' && item.active) ||
      (request.filter === 'successful' && item.successful_samples > 0) ||
      (request.filter === 'failed' && item.latest_probe_status === 'failed') ||
      (request.filter === 'reviewing' && failures >= 1 && failures < 3 && !reviewExpired) ||
      (request.filter === 'suspended' && (failures >= 3 || reviewExpired)) ||
      (request.filter === 'pending' && item.latest_probe_status == null) ||
      (request.filter === 'current' && item.seen_in_latest_sync) ||
      (request.filter === 'retained' && !item.seen_in_latest_sync);
    if (!matchesFilter || !term) return matchesFilter;
    return [
      item.id,
      item.hostname,
      item.ip,
      item.latest_exit_ip,
      item.latest_exit_country_code,
      item.latest_error_code,
      JSON.stringify(item.latest_ip_scores),
      JSON.stringify(item.latest_ip_networks),
    ]
      .filter((value): value is string => value != null)
      .some(value => value.toLowerCase().includes(term));
  });
  filtered.sort((left, right) => {
    let requested = 0;
    if (request.sort === 'download')
      requested = optionalNumberOrder(left.global_download_bps, right.global_download_bps, true);
    else if (request.sort === 'connect')
      requested = optionalNumberOrder(left.global_connect_ms, right.global_connect_ms);
    else if (request.sort === 'catalog')
      requested =
        optionalNumberOrder(left.catalog_speed_bps, right.catalog_speed_bps, true) ||
        optionalNumberOrder(left.ping_ms, right.ping_ms);
    else if (request.sort === 'samples') requested = right.successful_samples - left.successful_samples;
    else if (request.sort === 'recent')
      requested = optionalNumberOrder(left.latest_probed_at_unix_secs, right.latest_probed_at_unix_secs, true);
    else if (request.sort === 'hostname') requested = left.hostname.localeCompare(right.hostname);
    return (
      requested || optionalNumberOrder(left.candidate_rank, right.candidate_rank) || left.id.localeCompare(right.id)
    );
  });
  const offset = (request.page - 1) * request.page_size;
  return {
    items: filtered.slice(offset, offset + request.page_size),
    total: filtered.length,
    page: request.page,
    page_size: request.page_size,
  };
}

export interface VpngateRuntimeView {
  node_id: string;
  node_name: string;
  tenant_id: string;
  outbound_id: string;
  outbound_name: string;
  country_code: string;
  automatic_pool: boolean;
  runtime_status: string;
  selected_server_id: string | null;
  selected_hostname: string | null;
  reported_at_unix_secs: number;
  latest_probe_status: string | null;
  latest_exit_ip: string | null;
  latest_exit_country_code: string | null;
  latest_connect_ms: number | null;
  latest_download_bps: number | null;
  latest_ip_scores: VpngateIpScore[];
  latest_ip_networks: VpngateIpNetwork[];
  latest_error_code: string | null;
  latest_error_detail: string | null;
  latest_probed_at_unix_secs: number | null;
  latest_successful_probed_at_unix_secs: number | null;
  intelligence_verified_at_unix_secs: number | null;
  intelligence_stale: boolean;
  switch_request_id: number | null;
  switch_status: 'pending' | 'applied' | 'failed' | null;
  switch_previous_server_id: string | null;
  switch_previous_hostname: string | null;
  switch_selected_server_id: string | null;
  switch_cooldown_until_unix_secs: number | null;
  switch_error_detail: string | null;
}

export interface VpngatePoolSwitchRequestView {
  request_id: number;
  node_id: string;
  outbound_id: string;
  previous_server_id: string;
  status: 'pending' | 'applied' | 'failed';
  selected_server_id: string | null;
  cooldown_until_unix_secs: number | null;
  error_detail: string | null;
  requested_at_unix_secs: number;
  completed_at_unix_secs: number | null;
}

export const fetchVpngateOverview = () => api<VpngateOverview>('/vpngate');

export const fetchVpngateCountryServers = (countryCode: string, request: VpngateServerPageRequest) => {
  const params = new URLSearchParams({
    page: String(request.page),
    page_size: String(request.page_size),
    search: request.search,
    filter: request.filter,
    sort: request.sort,
  });
  return api<VpngateServerPage | VpngateServerView[]>(
    `/vpngate/countries/${encodeURIComponent(countryCode)}/servers?${params.toString()}`,
  ).then(value => (Array.isArray(value) ? legacyVpngateServerPage(value, request) : value));
};

export const fetchVpngateRuntimes = () => api<VpngateRuntimeView[]>('/vpngate/runtimes');

export const requestVpngatePoolSwitch = (nodeId: string, outboundId: string, expectedServerId: string) =>
  api<VpngatePoolSwitchRequestView>(
    `/vpngate/runtimes/${encodeURIComponent(nodeId)}/${encodeURIComponent(outboundId)}/switch`,
    '',
    {
      method: 'POST',
      body: JSON.stringify({ expected_server_id: expectedServerId }),
    },
  );

export const updateVpngateCatalogSettings = (body: { enabled: boolean; interval_secs: number }) =>
  api<VpngateCatalogStatus>('/vpngate/settings', '', {
    method: 'PUT',
    body: JSON.stringify(body),
  });

export const updateVpngateProbeSettings = (body: {
  success_cooldown_secs: number;
  performance_cooldown_secs: number;
  shard_rotation_secs: number;
}) =>
  api<VpngateCatalogStatus>('/vpngate/probe-settings', '', {
    method: 'PUT',
    body: JSON.stringify(body),
  });

export const startVpngateSync = () => post<{ queued: boolean }>('/vpngate/sync');

export type VpngateIpProvider = 'proxycheck' | 'ffraud' | 'iplogs';
export type VpngateNetworkType = 'datacenter' | 'residential' | 'business' | 'mobile' | 'relay' | 'unknown';
export type VpngateCountryPolicy = 'ignore' | 'any_match' | 'all_match';
export type VpngateRiskDecisionPolicy = 'any_available_pass' | 'all_available_pass';

export interface VpngateIpScore {
  provider: VpngateIpProvider;
  score: number;
  country_code: string;
}

export interface VpngateProviderRiskRule {
  provider: VpngateIpProvider;
  maximum_score: number;
}

export interface VpngateAdmissionPolicy {
  minimum_successful_sources: number;
  country_policy: VpngateCountryPolicy;
  risk_decision_policy: VpngateRiskDecisionPolicy;
  provider_rules: VpngateProviderRiskRule[];
}

export type VpngateIntelligenceRefreshMode = 'on_change' | 'periodic';
export type VpngateStaleIntelligencePolicy = 'retain' | 'mark' | 'reject';

export interface VpngateIntelligencePolicy {
  refresh_mode: VpngateIntelligenceRefreshMode;
  refresh_interval_hours: number;
  active_window_hours: number;
  stale_policy: VpngateStaleIntelligencePolicy;
  stale_after_hours: number;
}

export interface VpngateIntelligenceCredentials {
  proxycheck_api_key_configured: boolean;
  /** 仅系统管理员可见，每条保留首尾各 6 位；旧 Console 不返回此字段。 */
  proxycheck_api_keys_masked?: string[];
}

export interface VpngateIpNetwork {
  provider: VpngateIpProvider;
  isp: string | null;
  network_type: VpngateNetworkType;
}

export interface VpngateProbeNodeSelection {
  node_id: string;
  enabled: boolean;
  workers: number | null;
  selected_at_unix_secs: number | null;
}

export const updateVpngateProbeNode = (nodeId: string, enabled: boolean, workers?: number) =>
  api<VpngateProbeNodeSelection>(`/vpngate/probe-nodes/${encodeURIComponent(nodeId)}`, '', {
    method: 'PUT',
    body: JSON.stringify({ enabled, ...(workers === undefined ? {} : { workers }) }),
  });

export interface VpngateIntelligenceNodeSelection {
  node_id: string;
  enabled: boolean;
  selected_at_unix_secs: number | null;
}

export type VpngateCatalogNodeSelection = VpngateIntelligenceNodeSelection;

export const updateVpngateCatalogNode = (nodeId: string, enabled: boolean) =>
  api<VpngateCatalogNodeSelection>(`/vpngate/catalog-nodes/${encodeURIComponent(nodeId)}`, '', {
    method: 'PUT',
    body: JSON.stringify({ enabled }),
  });

export const updateVpngateIntelligenceNode = (nodeId: string, enabled: boolean) =>
  api<VpngateIntelligenceNodeSelection>(`/vpngate/intelligence-nodes/${encodeURIComponent(nodeId)}`, '', {
    method: 'PUT',
    body: JSON.stringify({ enabled }),
  });

export const updateVpngateAdmissionPolicy = (policy: VpngateAdmissionPolicy) =>
  api<VpngateAdmissionPolicy>('/vpngate/admission-policy', '', {
    method: 'PUT',
    body: JSON.stringify(policy),
  });

export const updateVpngateIntelligencePolicy = (policy: VpngateIntelligencePolicy) =>
  api<VpngateIntelligencePolicy>('/vpngate/intelligence-policy', '', {
    method: 'PUT',
    body: JSON.stringify(policy),
  });

export const updateVpngateIntelligenceCredentials = (proxycheckApiKeys: string[]) =>
  api<VpngateIntelligenceCredentials>('/vpngate/intelligence-credentials', '', {
    method: 'PUT',
    body: JSON.stringify({ proxycheck_api_keys: proxycheckApiKeys, mode: 'append' }),
  });

export const startVpngateIntelligenceRefresh = () => post<{ queued: number }>('/vpngate/intelligence-refresh');

export interface WarpBindingResult {
  revision_id: number;
  binding: ExternalWarpBinding;
  suggested_endpoint?: string | null;
}

export interface RemoveWarpBindingResult {
  revision_id: number;
  node_id: string;
  device_id: string;
  removed: boolean;
}

export interface WarpBindingOverrides {
  endpoint_address: string | null;
  endpoint_port: number | null;
}

export const registerWarpBinding = (tenantId: string, outboundId: string, nodeId: string): Promise<WarpBindingResult> =>
  immediateModelWrite(() =>
    post<WarpBindingResult>(
      `/tenants/${encodeURIComponent(tenantId)}/tunnels/${encodeURIComponent(outboundId)}/warp-bindings`,
      { node_id: nodeId, accept_terms: true },
    ),
  );

export const updateWarpBinding = (
  tenantId: string,
  outboundId: string,
  nodeId: string,
  overrides: WarpBindingOverrides,
): Promise<WarpBindingResult> =>
  immediateModelWrite(() =>
    api<WarpBindingResult>(
      `/tenants/${encodeURIComponent(tenantId)}/tunnels/${encodeURIComponent(outboundId)}/warp-bindings/${encodeURIComponent(nodeId)}`,
      '',
      { method: 'PUT', body: JSON.stringify(overrides) },
    ),
  );

export const removeWarpBinding = (
  tenantId: string,
  outboundId: string,
  nodeId: string,
): Promise<RemoveWarpBindingResult> =>
  immediateModelWrite(() =>
    api<RemoveWarpBindingResult>(
      `/tenants/${encodeURIComponent(tenantId)}/tunnels/${encodeURIComponent(outboundId)}/warp-bindings/${encodeURIComponent(nodeId)}`,
      '',
      { method: 'DELETE' },
    ),
  );

// 该链在该机器上的中转 inbound：监听端口和传输层。
// 一条链对应一个 inbound，因此同一台中继服务两条链时使用两个端口和各自的密钥。
//
// `port: 0` 表示关闭该链在该机器上的中转端口；字段不出现表示不修改。
export interface HopInRequest {
  /* 0 表示关闭该链在该机器上的中转端口 */
  port: number;
  security?: HopWireRequest;
}

export interface Rule {
  m: DestMatch;
  a: RuleAction;
}

export interface StepAccept {
  uuid: string;
  label: string;
}

// accept 是上游连接该机器时使用的接受凭据。转发目标必须具备，否则编译报 relay.no-accept。
// 传 {} 表示沿用已有 uuid，不存在时生成；完全不传表示将其置为 NULL（会中断中继）。
// 已有的需要连同 label 一起回传：label 是统计指标的键，更换后统计曲线会中断。
export const putStep = (
  appId: string,
  chainId: string,
  nodeId: string,
  body: {
    rules: Rule[];
    accept?: { uuid?: string; label?: string };
    hop_in?: HopInRequest;
    note?: string;
  },
) => {
  const { note: _note, ...step } = body;
  draft.push({ op: 'put_step', app_id: appId, chain_id: chainId, node_id: nodeId, step });
  return Promise.resolve({ revision_id: 0 });
};

// DNS 策略是机器级配置，保存后由该机器始终下发。线路编辑器只是其中一个编辑入口；
// 独立草稿操作写入或移除 `(node, selector)`，避免保存、删除链路时取得策略所有权。
export const setNodeEgressDns = (nodeId: string, selector: DestMatch, resolution: EgressDnsResolution | null) => {
  draft.push({
    op: 'set_node_egress_dns',
    node_id: nodeId,
    selector,
    resolution: resolution && normalizedEgressDns(resolution),
  });
  return Promise.resolve({ revision_id: 0 });
};

export const reorderNodeEgressDns = (nodeId: string, selectors: DestMatch[]) => {
  draft.push({ op: 'reorder_node_egress_dns', node_id: nodeId, selectors });
  return Promise.resolve({ revision_id: 0 });
};

// 从链中移除一台机器。steps 的记录是链上成员的唯一数据来源，不删除记录时
// 该机器在编译产物中仍然存在（端口仍开启、转发仍生成），因此这是实际删除。
// 级联行为：删除中间跳会同时移除其下依赖的整棵子树；删除链头（入口机器）会使整条链
// 消失——更换入口是另一项操作（upsertIngress）。
export const deleteStep = (appId: string, chainId: string, nodeId: string) => {
  draft.push({ op: 'delete_step', app_id: appId, chain_id: chainId, node_id: nodeId });
  return Promise.resolve({ revision_id: 0 });
};

// 规范化该链的最终拓扑——移除不再被引用的 step，并清除没有实际监听关系的 hop_in。
// 保存整棵规则树时作为最后一条操作。判定在服务端执行：可达性和端口归属都需要整条链
// 的规则表，而浏览器中一次只有一张表是最新草稿，其余表仍是库中的旧状态；按该不完整的图执行时，
// 刚在另一张表中连接的机器会被判定为不再被引用并删除，表现为提交后编译报 relay.no-accept
// （规则指向它，但其 step 已被删除）。因此在逐张 putStep 完成后追加该操作，由服务端按完整数据计算。
// 界面上计算的结果（orphansAfter）只用于提示，不触发删除。
export const pruneChain = (appId: string, chainId: string) => {
  draft.push({ op: 'prune_chain', app_id: appId, chain_id: chainId });
  return Promise.resolve({ revision_id: 0 });
};

// 删除整条链：链声明、接入面、授权关系一并清除（在删除草稿提交时由服务端级联执行）。
// 列表页的删除按钮使用该接口——比对链头调用 deleteStep 更直接，且没有接入面的链同样可删除。
export const deleteChain = (appId: string, chainId: string) => {
  draft.push({ op: 'delete_chain', app_id: appId, chain_id: chainId });
  return Promise.resolve({ revision_id: 0 });
};

export type SnapshotVless = Transport & {
  /* 下列借用站点字段只在 REALITY 两档中存在。 */
  dest?: string;
  server_names?: string[];
  fingerprint?: string | null;
  flow?: string | null;
  fallback_mode?: RealityFallbackMode;
  fallback_limits?: RealityFallbackLimits;
  fallback_guard?: boolean;
};

// 模型快照：授权矩阵使用其中的 apps → ingresses / grants 作为列和当前状态
// （服务端已移除密钥并按租户过滤）；规则编辑还需要 chains（主干顺序）和 steps（现有规则）。
export interface SnapshotIngress {
  id: string;
  chain: string;
  node: string;
  bind: string;
  port: number;
  front?: string | null;
  projection: IngressProjection;
  guard: IngressGuard;
  identity: {
    /** Omitted from readonly and public visitor snapshots. */
    public_key?: string;
    short_ids?: string[];
  };
  /* 快照中的结构包含 REALITY 的生效参数，请求中的不包含（密钥由服务端生成，不接受调用方
   * 传入）。因此这两个类型结构相似但不相同。
   *
   * 两条线各占一个字段，字段存在即表示该线启用。读取前需判空：只启用 UDP 的接入面
   * 其 `vless` 为 undefined。 */
  wires: {
    vless?: SnapshotVless | null;
    vless_encryption?: (VlessEncryptionSettings & { public_key?: string }) | null;
    anytls?: AnyTlsSettings | null;
    hysteria2?: Hysteria2Settings | null;
    mtproto?: MtProtoSettings | null;
  };
}

/* 将快照中的结构原样回传。全量覆盖的请求不携带该字段即表示切换回 REALITY+TCP，
 * 一次端口修改会使所有客户端配置失效——与 projection 处属同一类问题。 */
function currentVless(ingress: SnapshotIngress): Transport | null {
  const vless = ingress.wires.vless;
  if (!vless) return null;
  switch (vless.kind) {
    case 'vless-reality':
      return { kind: 'vless-reality' };
    case 'vless-tls':
      return { kind: 'vless-tls' };
    case 'vless-reality-xhttp':
      return { kind: 'vless-reality-xhttp', xhttp: vless.xhttp };
    case 'vless-tls-xhttp':
      return { kind: 'vless-tls-xhttp', xhttp: vless.xhttp };
  }
}

export function currentWires(ingress: SnapshotIngress): Wires {
  return {
    vless: currentVless(ingress),
    ...(ingress.wires.vless_encryption
      ? {
          vless_encryption: {
            port: ingress.wires.vless_encryption.port,
            ...(ingress.wires.vless_encryption.options ? { options: ingress.wires.vless_encryption.options } : {}),
          },
        }
      : {}),
    anytls: ingress.wires.anytls ?? null,
    hysteria2: ingress.wires.hysteria2 ?? null,
    mtproto: ingress.wires.mtproto ?? null,
  };
}

function projectionForWireChange(ingress: SnapshotIngress, wires: Wires): IngressProjection {
  const previous = currentWires(ingress);
  let projection = ingress.projection;
  for (const protocol of ['vless_encryption', 'anytls', 'hysteria2', 'mtproto'] as const) {
    if (wires[protocol] && !previous[protocol] && projection[protocol] == null) {
      projection = { ...projection, [protocol]: {} };
    }
  }
  return projection;
}

export function ingressUpsertBody(
  ingress: SnapshotIngress,
  patch: Partial<Pick<UpsertIngressBody, 'node_id' | 'bind' | 'port' | 'projection' | 'wires' | 'guard'>> = {},
): UpsertIngressBody {
  // 只启用 UDP 的接入面没有 VLESS 一侧，也不包含 REALITY 的相关字段。回传空表示跟随全局，
  // 与其在库中的状态一致（这些列本身为 NULL）。
  const transport: NonNullable<SnapshotIngress['wires']['vless']> = ingress.wires.vless ?? {
    kind: 'vless-reality',
  };
  const realitySource = ingress.wires.vless?.kind.startsWith('vless-reality') ? ingress.wires.vless : undefined;
  const wires = patch.wires ?? currentWires(ingress);
  return {
    id: ingress.id,
    chain_id: ingress.chain,
    node_id: patch.node_id ?? ingress.node,
    bind: patch.bind ?? ingress.bind,
    port: patch.port ?? ingress.port,
    reality: {
      // TLS 档没有借用站点，这两个字段为 undefined。回传空表示跟随全局，与其在库中的
      // 状态一致（这两列本身为 NULL）。
      dest: realitySource?.dest ?? '',
      server_names: [...(realitySource?.server_names ?? [])],
      fingerprint: realitySource?.fingerprint ?? undefined,
      fallback_mode: realitySource?.fallback_mode ?? 'global-site',
      // Missing policy on a legacy REALITY snapshot means off; a newly enabled REALITY wire
      // gets the creation default without changing any explicitly saved policy.
      fallback_limits: realitySource ? (realitySource.fallback_limits ?? { mode: 'off' }) : newRealityFallbackLimits(),
      // 需要显式回写，不能依赖「不携带即默认启用」：否则任何一次修改端口或迁移机器，
      // 都会将已关闭回落防护的接入面重新启用，且界面上没有任何提示。
      fallback_guard: realitySource?.fallback_guard ?? true,
      // 快照中的 flow 是**生效值**，无法区分是该接入面自行设置还是跟随全局。因此此处
      // 一律按生效值显式回写：写 '' 而非 undefined，因为 undefined 表示跟随全局，
      // 而全局默认启用 Vision——这会导致一次端口修改就将已关闭流控的接入面重新启用，
      // 若该接入面同时启用了 XHTTP，运行时会拒绝所有连接。
      flow: transport.flow ?? '',
    },
    // 该请求是全量覆盖而非 PATCH：不携带 projection 即表示所有协议、两个地址族都不投影。
    // 因此未修改投影的调用方（修改端口、迁移机器）也必须将现有值原样带上。
    projection: patch.projection ?? (patch.wires ? projectionForWireChange(ingress, wires) : ingress.projection),
    // 同样属于全量覆盖的问题：不携带 wires 即表示回到只有 VLESS+REALITY 一条线，
    // 因此一次端口修改会改变 XHTTP 或整条 QUIC 线路，且已下发的客户端配置全部失效——
    // 与上面 projection 处属同一类问题。
    wires,
    // 与 projection、wires 属同一类问题，且后果更不易察觉：不携带 guard 即表示四项默认启用，
    // 因此已关闭某条限制的入口，会在其他人修改一次端口后重新启用——界面上没有任何提示，
    // 而该限制可能正是该入口的配置目的。
    guard: patch.guard ?? ingress.guard,
  };
}
export interface SnapshotChain {
  id: string;
  tenant: string;
  name: string;
  subscription_country?: string | null;
}

// 主干是派生概念：链头是接入面所在的机器（`ingress.node`），主干是从链头沿
// `any → Forward` 规则得出的路径。每台机器的规则表中「任意」兜底只会命中一条，
// 因此路径唯一；模型中不存储主干。
export function chainHead(app: SnapshotApp, chainId: string): string | null {
  // 一条链可以有多个入口（HY2 一个、VLESS 一个），但它们必须位于同一台机器上——编译器
  // 通过 `chain.multi-ingress` 拒绝分布在两台机器上的配置。在该配置尚未修正而界面仍需渲染时，
  // 取 id 最小的一个，与编译器的判定一致；取数组第一个会使该页面随接口返回顺序变化，
  // 而编译器的结果是稳定的。
  const head = app.ingresses
    .filter(i => i.chain === chainId)
    .reduce<SnapshotIngress | null>((min, i) => (!min || i.id < min.id ? i : min), null);
  return head?.node ?? null;
}

export function chainSpine(app: SnapshotApp, chainId: string): string[] {
  const head = chainHead(app, chainId);
  if (!head) return [];
  const byNode = new Map(app.steps.filter(s => s.chain === chainId).map(s => [s.node, s]));
  const path = [head];
  const seen = new Set([head]);
  let cur = head;
  while (true) {
    /* 规则表有序，第一条匹配的「任意 → 转发」即为兜底规则 */
    const anyForward = byNode.get(cur)?.rules.find((r): boolean => r.m.t === 'any' && r.a.t === 'forward');
    const next = anyForward?.a.t === 'forward' ? anyForward.a.to : undefined;
    if (!next || seen.has(next)) break;
    path.push(next);
    seen.add(next);
    cur = next;
  }
  return path;
}

// 该链包含的机器——从链头沿 Forward 可达的全部机器，不限于主干路径。
// 与编译器的 `chain_members` 判定一致（ir/routing.rs）：链的成员没有独立声明，
// 规则 Forward 指向的机器即为成员，分叉的机器同样计入。
//
// `chainSpine` 是其中的一条子路径，只表示主干包含哪些机器及其顺序。将 spine 作为
// 成员集合会遗漏所有分叉——表现为分叉上有机器退役时界面显示该链正常，而编译器
// 已将整条链判定为停用（`disabled_chains` 使用成员而非主干）。
export function chainMembers(app: SnapshotApp, chainId: string): string[] {
  const head = chainHead(app, chainId);
  if (!head) return [];
  const byNode = new Map(app.steps.filter(s => s.chain === chainId).map(s => [s.node, s]));
  const seen = new Set([head]);
  const queue = [head];
  while (queue.length > 0) {
    const at = queue.shift()!;
    for (const rule of byNode.get(at)?.rules ?? []) {
      if (rule.a.t !== 'forward' || seen.has(rule.a.to)) continue;
      seen.add(rule.a.to);
      queue.push(rule.a.to);
    }
  }
  return [...seen];
}

export interface SnapshotStep {
  chain: string;
  node: string;
  accept: StepAccept | null;
  // 该链在该机器上的中转端口。密钥已在服务端脱敏（`redacted_value`），
  // 因此 security 中 REALITY 的 private_key 为 `<redacted>`。
  hop_in: { port: number; security: HopWireSnapshot } | null;
  rules: Rule[];
}

// 快照中的传输层配置。与 `HopWireRequest` 不同：请求只指定使用哪一种，
// 该类型是存储后的实际配置（密钥已脱敏）。
export type HopWireSnapshot =
  | { t: 'none' }
  | { t: 'encryption'; v: { public_key: string; private_key?: string } }
  | {
      t: 'reality';
      v: { dest: string; server_names: string[]; fingerprint?: string; public_key: string };
    }
  /* psk 对只读操作员完全移除：对称密钥没有公钥部分，可见即等同于可用 */
  | { t: 'shadowsocks2022'; v: { psk?: string } };
// 控制台中称其为项目。
// `app` 这一字段名是准确的——它与 Project 属同一类概念：一个有名称、有边界、有归属的
// 对象，链和接入面因归属于它而被归为一组。中文界面使用「项目」，两者指同一对象。
//
// 注意：不要与 `AppIr` 中的 App 混淆：后者指应用层（与系统层相对的分层，见 ir.md 开篇），
// 同一个词在本代码库中指代两种不同的概念。
export interface SnapshotApp {
  id: string;
  label: string;
  chains: SnapshotChain[];
  steps: SnapshotStep[];
  ingresses: SnapshotIngress[];
  fronts: SnapshotFront[];
  grants: { tenant: string; user: string; ingress: string }[];
}

export interface SnapshotFront {
  id: string;
  tenant: string;
  name: string;
  strategy: 'url-test' | 'select' | 'fallback';
  via: string[];
  external_via: string[];
}

export interface FrontWriteBody {
  expected_revision: number;
  id: string;
  tenant_id: string;
  name: string;
  strategy: SnapshotFront['strategy'];
  via: string[];
  external_via: string[];
  targets: string[];
}

export const upsertFront = async (appId: string, front: FrontWriteBody) =>
  immediateModelWrite(() =>
    post<{
      revision_id: number;
      front: SnapshotFront;
      targets: string[];
      client_config: ClientConfigCommitResult;
    }>(`/apps/${encodeURIComponent(appId)}/fronts`, front),
  );

export const analyzeFrontRoutes = (appId: string, front: FrontWriteBody) =>
  post<FrontRouteAnalysisView>(`/apps/${encodeURIComponent(appId)}/front-analysis`, front);

export const fetchFrontClientConfigState = (appId: string, frontId: string) =>
  api<FrontClientConfigState>(`/apps/${encodeURIComponent(appId)}/fronts/${encodeURIComponent(frontId)}`);

export const deleteFront = (appId: string, frontId: string, expectedRevision: number) =>
  immediateModelWrite(() =>
    api<{
      revision_id: number;
      removed: boolean;
      client_config: ClientConfigCommitResult;
    }>(`/apps/${encodeURIComponent(appId)}/fronts/${encodeURIComponent(frontId)}`, '', {
      method: 'DELETE',
      body: JSON.stringify({ expected_revision: expectedRevision }),
    }),
  );
export interface ConsoleSnapshot {
  xray_disabled_chains?: string[];
  /* 服务端返回完整的 ModelSnapshot，此处只声明需要使用的部分——完整声明相当于在浏览器中
     维护第二份模型定义，最终会与 model.rs 产生差异。 */
  snapshot: {
    revision: number;
    apps: SnapshotApp[];
    external_outbounds?: ExternalOutbound[];
    /* 机器的模型字段。服务端返回的是完整的 `model.rs` 中的 `Node`，此处按需声明。
       凡是有界面可以修改、且修改写入草稿的字段都必须列在这里：写草稿的控件必须从这份
       快照读回当前值。`/nodes/agent-state`（`['nodes']`）是直连接口，不经过草稿预览，
       以它为基准的控件在保存后会回落到已提交值——界面表现为改动没有发生。 */
    nodes?: {
      id: string;
      tenant?: string;
      name?: string;
      public_ipv4?: string | null;
      public_ipv6?: string | null;
      api_port?: number | null;
      public_ipv4_nat?: boolean;
      public_ipv6_nat?: boolean;
      overlay?: boolean;
      egress_allowed?: boolean;
      xray_enabled?: boolean;
      certificate_group_id?: string | null;
      certificate_name?: string | null;
      /** 当前服务证书实际使用的签发轨道。它与 certificate_name 同源，不能根据域名或 issuer 猜测。 */
      certificate_track?: CertificateTrack | null;
      dns?: Dns;
      domain_strategy?: DomainStrategy;
      /* 留空表示使用 `settings.overlay.mtu` */
      mtu?: number | null;
      connection?: NodeConnection;
      wireguard?: {
        listen_port: number;
        /* 当前节点声明的入站方式。它不能从编译后的 phantun 服务部署位置反推：
           NAT 节点会借用对端部署服务端，两者在这种情况下不是同一台机器。 */
        transport: { t: 'udp' } | { t: 'fake_tcp'; v: { port: number } };
      };
    }[];
    users?: { tenant: string }[];
    settings?: ModelSettings;
  };
  /* DNS 策略由机器持有，存在即下发，不由链路 Egress 规则启用。 */
  node_egress_dns: { node: string; position: number; selector: DestMatch; resolution: EgressDnsResolution }[];
  redacted: boolean;
}

// 存在草稿时读取的是草稿全部生效后的结果。所有面板统一使用该函数，不需自行判断是否
// 存在草稿——修改后界面未更新是草稿机制下最常见的问题。
export const fetchSnapshot = (): Promise<ConsoleSnapshot> =>
  currentDraftRead(() =>
    draft.isEmpty() ? api<ConsoleSnapshot>('/model/snapshot') : draftPreview().then(p => p.snapshot),
  );

// Immediate control-plane writes must not resolve references against browser-only draft objects.
// WARP registration needs this because of its irreversible provider-side effect; Front uses it
// because its complete client configuration commits immediately while machine edits stay draft.
export const fetchCommittedSnapshot = (): Promise<ConsoleSnapshot> => api<ConsoleSnapshot>('/model/snapshot');

/* ── 操作者 ── */

export interface AdminOperator {
  id: string;
  display_name: string;
  role: AdminRole;
  tenant_scope: string | null;
  /* 只有固定的 public readonly 账号允许免密。 */
  passwordless: boolean;
  token_prefix: string | null;
  token_created_at: string | null;
  token_last_used_at: string | null;
  token_revoked_at: string | null;
}

export const fetchOperators = () => api<{ operators: AdminOperator[] }>('/admin/operators');

export const createOperator = (body: {
  id: string;
  display_name: string;
  role: AdminRole;
  tenant_scope: string | null;
  /* 只有 id=public 且 role=readonly 时可留空；其他账号必须设置密码。 */
  password?: string;
}) => post<AdminOperator>('/admin/operators', body);

export interface ResetPasswordResult {
  operator_id: string;
  password: string;
  sessions_revoked: number;
}

export const resetOperatorPassword = (id: string) =>
  post<ResetPasswordResult>(`/admin/operators/${encodeURIComponent(id)}/password`);

export const changeMyPassword = (body: { current_password: string; new_password: string }) =>
  post<{ operator_id: string; sessions_revoked: number }>('/admin/password', body);

export const issueOperatorToken = (id: string) =>
  post<IssuedAdminToken>(`/admin/operators/${encodeURIComponent(id)}/token`);

export const revokeOperatorToken = (id: string) =>
  req<{ operator_id: string; revoked: boolean }>(`/admin/operators/${encodeURIComponent(id)}/token`, {
    method: 'DELETE',
  });

/* ── 用量 ── */
// 用户明细仅包含非零流量或缺口事件，不是完整采样时间线；机器曲线使用 node-series 投影。

export interface UsageSample {
  id: number;
  sampled_at: string;
  window_start: string;
  window_end: string;
  node_id: string;
  tenant_id: string;
  user_id: string;
  ingress_id: string;
  grant_label: string;
  uplink_bytes: number;
  downlink_bytes: number;
  has_gap: boolean;
  revision_id: number | null;
  deployment_id: number | null;
}

// 中继链上某一跳的用量。它没有 user 维度——该跳的凭据是 `{chain}@{node}`，
// 不区分用户。它表示运营者的带宽成本而非用户账单，
// 因此使用独立的类型和列表，不计入用户用量。
export interface UsageChainSample {
  id: number;
  sampled_at: string;
  window_start: string;
  window_end: string;
  node_id: string;
  tenant_id: string;
  app_id: string;
  chain_id: string;
  hop_label: string;
  uplink_bytes: number;
  downlink_bytes: number;
  has_gap: boolean;
  revision_id: number | null;
  deployment_id: number | null;
}

export const fetchUsage = (filter: {
  tenant_id?: string;
  user_id?: string;
  node_id?: string;
  // 拓扑需要按「链 × 接收方」聚合，100 行只能覆盖几分钟。该接口仍是明细接口、
  // 仍有服务端上限，因此返回的始终是最近一段时间而非整月数据。
  limit?: string;
}) => {
  const q = new URLSearchParams({ limit: '100' });
  for (const [k, v] of Object.entries(filter)) if (v) q.set(k, v);
  return api<{ samples: UsageSample[]; chain_samples?: UsageChainSample[] }>(`/usage/samples?${q}`);
};

// 自然月汇总：一行对应一个（用户 × 项目）组合，days 是同一批样本的每日上下行组成。
// 项目带有 label（如「日本 rfc 入口」），一行即该项目下所有接入点对该用户当月的合计。
// 月份字符串使用 +08 本地时间（如「2026-08-01 00:00:00」），不随数据库会话时区变化。
export interface UsageMonthlyViewRow {
  tenant_id: string;
  user_id: string;
  app_id: string;
  uplink_bytes: number;
  downlink_bytes: number;
  has_gap: boolean;
}

export interface UsageDailyRow {
  day: string;
  uplink_bytes: number;
  downlink_bytes: number;
  has_gap: boolean;
}

export interface UsageMonthlySummary {
  month_start: string;
  month_end: string;
  views: UsageMonthlyViewRow[];
  forwarding?: UsageForwardingMonthlyRow[];
  /** Newer control planes always return this field. It remains optional so a newer Console UI
   * can stay usable while an older local process is still running during a rolling restart. */
  days?: UsageDailyRow[];
}

export interface UsageForwardingMonthlyRow {
  tenant_id: string;
  user_id: string;
  node_id: string;
  rule_id: number;
  rule_name: string;
  removed?: boolean;
  uplink_bytes: number;
  downlink_bytes: number;
  has_gap: boolean;
}

export const fetchUsageMonthly = (monthOffset: 0 | -1 = 0) =>
  api<UsageMonthlySummary>(
    monthOffset === 0 ? '/usage/monthly-summary' : `/usage/monthly-summary?month_offset=${monthOffset}`,
  );

// 机器列表右端的柱状图：一格对应一个 USAGE 上报窗口（30s），服务端已按机器聚合。
// 不要改回使用 /usage/samples 自行汇总——那是明细行，一台机器有数十个用户即会超出其 500 行上限。
// 用户流量和中继流量分为两组：入口机器的字节归属于具体用户，中转机器的字节归属于
// 链路跳、不区分用户。计算该机器的总承载量需要将两组相加——入口和中转只是
// 同一台机器在不同链上的角色（每一跳恰好计一次）。
export interface UsageNodeBucket {
  window_end: string;
  user_uplink_bytes: number;
  user_downlink_bytes: number;
  relay_uplink_bytes: number;
  relay_downlink_bytes: number;
}

export interface UsageNodeSeries {
  node_id: string;
  buckets: UsageNodeBucket[];
  forwarding?: {
    window_start: string;
    window_end: string;
    uplink_bytes: number;
    downlink_bytes: number;
    has_gap: boolean;
  }[];
  month_forwarding_uplink_bytes?: number;
  month_forwarding_downlink_bytes?: number;
  month_user_uplink_bytes: number;
  month_user_downlink_bytes: number;
  month_relay_uplink_bytes: number;
  month_relay_downlink_bytes: number;
  month_has_gap: boolean;
}

/** 一个窗口内该机器转发的全部字节：用户流量加中继流量 */
export const bucketBytes = (b: UsageNodeBucket) =>
  b.user_uplink_bytes + b.user_downlink_bytes + b.relay_uplink_bytes + b.relay_downlink_bytes;

/** 该机器本月转发的全部字节 */
export const monthBytes = (s: UsageNodeSeries) =>
  s.month_user_uplink_bytes +
  s.month_user_downlink_bytes +
  s.month_relay_uplink_bytes +
  s.month_relay_downlink_bytes +
  (s.month_forwarding_uplink_bytes ?? 0) +
  (s.month_forwarding_downlink_bytes ?? 0);

export interface UsageNodeSeriesList {
  since: string;
  month_start: string;
  nodes: UsageNodeSeries[];
}

export const fetchUsageNodeSeries = (windowSecs = 1800, nodeId?: string) => {
  const node = nodeId ? `&node_id=${encodeURIComponent(nodeId)}` : '';
  return api<UsageNodeSeriesList>(`/usage/node-series?window_secs=${windowSecs}${node}`);
};

/** 固定历史区间。机器详情的日期选择必须把同一组边界交给负载、流量和 PING，不能把
 * 区间长度重新解释成“从现在往前”，否则查看昨天时只有负载图是昨天的数据。 */
export const fetchUsageNodeSeriesRange = (startUnixSecs: number, endUnixSecs: number, nodeId?: string) => {
  const node = nodeId ? `&node_id=${encodeURIComponent(nodeId)}` : '';
  return api<UsageNodeSeriesList>(
    `/usage/node-series?start_unix_secs=${startUnixSecs}&end_unix_secs=${endUnixSecs}${node}`,
  );
};

/** 实时用户流量卡打开时读取的近 1 小时计费窗口（30 秒）。nodes 列出每台机器实际上报的窗口，
 * 含零流量窗口——列在这里却没有对应点的窗口是空闲，不在这里的是未采集，两者不能都画成 0。
 * series 只含有流量的窗口，points 为 [窗口结束秒, 上行字节, 下行字节]。 */
export interface UserTrafficHistory {
  range_start_unix_secs: number;
  range_end_unix_secs: number;
  nodes: {
    node_id: string;
    window_ends_unix_secs: number[];
    windows?: [number, number][];
    zero_windows?: [number, number][];
    forwarding_windows?: [number, number][];
  }[];
  series: {
    node_id: string;
    tenant_id: string;
    user_id: string;
    points: [number, number, number][];
    windows?: [number, number, number, number][];
    forwarding?: boolean;
    unplaced_uplink_bytes?: number;
    unplaced_downlink_bytes?: number;
  }[];
}

export const fetchUserTrafficHistory = (tenantId: string, userId: string) =>
  api<UserTrafficHistory>(`/users/${encodeURIComponent(tenantId)}/${encodeURIComponent(userId)}/realtime/history`);

/** 站点流量的统计范围：UTC+8 自然日、周一起的自然周、自然月（与额度的自然月相同）。 */
export type SiteUsagePeriod = 'day' | 'week' | 'month';

/** 代理入口的站点分类及独立 forwarding 类型；转发总量来自账本，小时图仅含保留的窗口明细。
 * 采集开关、覆盖与观测起点只描述代理入口，不限制转发账本。 */
export interface UserSiteUsage {
  collection_enabled: boolean;
  catalog_version: number;
  period: SiteUsagePeriod;
  /** 周期起点；合计与时间分布覆盖 [range_start, range_end]。 */
  range_start_unix_secs: number;
  /** 查询时刻。 */
  range_end_unix_secs: number;
  /** 周期终点，图表据此排出尚未到的小时或日子。 */
  period_end_unix_secs: number;
  /** 时间分布每格的宽度：当天、当周 3600，当月 86400（UTC+8 自然日）。 */
  bucket_secs: number;
  reporting_nodes: number;
  expected_nodes: number;
  limited: boolean;
  latest_report_unix_secs: number | null;
  /** 相关入口最近连续采集基线的最大值；不是最早历史记录，也不能定位精确缺口。 */
  observed_since_unix_secs: number | null;
  rows: { site_id: string; name: string; uplink_bytes: number; downlink_bytes: number }[];
  /** 各类别的时间分布，points 为 [格起点, 上行, 下行]；没有流量的格不列出。 */
  series: { site_id: string; points: [number, number, number][] }[];
}

const userPath = (tenantId: string, userId: string) =>
  `/users/${encodeURIComponent(tenantId)}/${encodeURIComponent(userId)}`;

export interface UserMachineUsageRow {
  node_id: string | null;
  removed?: boolean;
  uplink_bytes: number;
  downlink_bytes: number;
  forwarding_bytes: number;
  has_gap: boolean;
  expected: boolean;
  latest_report_unix_secs: number | null;
  /** Bucket, up, down, forwarding, explicit gap, observation evidence. */
  points: [number, number, number, number, boolean, boolean][];
}
export interface UserMachineUsage {
  period: SiteUsagePeriod;
  range_start_unix_secs: number;
  range_end_unix_secs: number;
  period_end_unix_secs: number;
  bucket_secs: number;
  reporting_nodes: number;
  expected_nodes: number;
  rows: UserMachineUsageRow[];
}
export const fetchUserMachineUsage = (tenantId: string, userId: string, period: SiteUsagePeriod) =>
  api<UserMachineUsage>(`${userPath(tenantId, userId)}/machine-usage?period=${period}`);

export const fetchUserSiteUsage = (tenantId: string, userId: string, period: SiteUsagePeriod) =>
  api<UserSiteUsage>(`${userPath(tenantId, userId)}/site-usage?period=${period}`);

export interface NodeInflowRow {
  tenant_id: string;
  user_id: string;
  source: 'chain' | 'forwarding' | 'unattributed';
  app_id: string | null;
  chain_id: string | null;
  ingress_id: string | null;
  uplink_bytes: number;
  downlink_bytes: number;
  has_gap: boolean;
}
export interface NodeInflowUsage {
  period: SiteUsagePeriod;
  range_start_unix_secs: number;
  range_end_unix_secs: number;
  period_end_unix_secs: number;
  latest_report_unix_secs: number | null;
  rows: NodeInflowRow[];
  idle_users: { tenant_id: string; user_id: string }[];
  range_limited?: boolean;
}
export interface TrafficTimeRange {
  start_unix_secs: number;
  end_unix_secs: number;
}
export interface NodeInflowDetailRow extends NodeInflowRow {
  source_ip: string | null;
}
export interface NodeInflowDetails {
  range_start_unix_secs: number;
  range_end_unix_secs: number;
  observed_since_unix_secs: number | null;
  latest_report_unix_secs: number | null;
  limited: boolean;
  accounting_mismatch: boolean;
  accounting_uplink_bytes: number;
  accounting_downlink_bytes: number;
  rows: NodeInflowDetailRow[];
  /** Local GeoIP for the source addresses, as on presence. Older Consoles omit both. */
  source_countries?: SourceCountry[];
  source_operators?: SourceOperator[];
}
/** 机器流出：站点分类及独立 forwarding 类型。转发总量来自日账本，小时图仅含保留的窗口明细；
 * 站点采集开关、覆盖与观测起点只描述认证代理入口，不限制转发账本。 */
export interface NodeSiteUsage extends UserSiteUsage {
  top_users: {
    site_id: string;
    users: { tenant_id: string; user_id: string; uplink_bytes: number; downlink_bytes: number }[];
    other_users: number;
    other_uplink_bytes: number;
    other_downlink_bytes: number;
  }[];
}
const nodeUsagePath = (nodeId: string, kind: string, period: SiteUsagePeriod, range?: TrafficTimeRange) =>
  `/nodes/${encodeURIComponent(nodeId)}/${kind}?period=${period}${range ? `&start_unix_secs=${range.start_unix_secs}&end_unix_secs=${range.end_unix_secs}` : ''}`;
export interface NodeTrafficHistory {
  range_start_unix_secs: number;
  range_end_unix_secs: number;
  bucket_secs: number;
  /** 窗口结束时间、上行 B/s、下行 B/s；null 表示没有完整的来源观测。 */
  points: [number, number | null, number | null][];
  recorded_bytes: number;
  has_gap: boolean;
  has_unplaced: boolean;
}
export const fetchNodeTrafficHistory = (nodeId: string, period: SiteUsagePeriod, range?: TrafficTimeRange) =>
  api<NodeTrafficHistory>(nodeUsagePath(nodeId, 'traffic-history', period, range));
export const fetchNodeInflowUsage = (nodeId: string, period: SiteUsagePeriod, range?: TrafficTimeRange) =>
  api<NodeInflowUsage>(nodeUsagePath(nodeId, 'inflow-usage', period, range)).then(data => {
    if (
      range &&
      (data.range_start_unix_secs !== range.start_unix_secs || data.range_end_unix_secs !== range.end_unix_secs)
    ) {
      throw new Error('当前 Console 未应用自选时间段，请更新 Console 后重试。');
    }
    return data;
  });
export const fetchNodeSiteUsage = (nodeId: string, period: SiteUsagePeriod, range?: TrafficTimeRange) =>
  api<NodeSiteUsage>(nodeUsagePath(nodeId, 'site-usage', period, range));
export const fetchNodeOtherDomains = (nodeId: string, period: SiteUsagePeriod, range?: TrafficTimeRange) =>
  api<UserOtherDomains>(nodeUsagePath(nodeId, 'other-domains', period, range));
export const fetchNodeSniffingFailedTargets = (nodeId: string, period: SiteUsagePeriod, range?: TrafficTimeRange) =>
  api<UserSniffingFailedTargets>(nodeUsagePath(nodeId, 'sniffing-failed-targets', period, range));
export const fetchNodeInflowDetails = (
  nodeId: string,
  tenant: string,
  user: string,
  period: SiteUsagePeriod,
  range?: TrafficTimeRange,
) =>
  api<NodeInflowDetails>(
    `${nodeUsagePath(nodeId, 'inflow-details', period, range)}&tenant_id=${encodeURIComponent(tenant)}&user_id=${encodeURIComponent(user)}`,
  );

export const fetchSiteUsagePolicy = () => api<{ enabled: boolean }>('/site-usage/settings');
export const saveSiteUsagePolicy = (enabled: boolean) =>
  api<{ enabled: boolean }>('/site-usage/settings', '', { method: 'PUT', body: JSON.stringify({ enabled }) });

export interface OtherDomainPolicy {
  enabled: boolean;
  top_n: number;
  max_domains_per_user: number;
  node_capacity: number;
  report_interval_secs: number;
}
export interface UserOtherDomains {
  collection_enabled: boolean;
  top_n: number;
  range_start_unix_secs: number;
  range_end_unix_secs: number;
  reporting_nodes: number;
  expected_nodes: number;
  limited: boolean;
  observed_since_unix_secs: number | null;
  /** 当前范围内真实明细的最早小时桶，计算不受 Top N 截断影响。旧 Console 可能缺省。 */
  first_record_unix_secs?: number | null;
  latest_report_unix_secs: number | null;
  rows: { domain: string; uplink_bytes: number; downlink_bytes: number }[];
}
export const fetchOtherDomainPolicy = () => api<OtherDomainPolicy>('/other-domain/settings');
export const saveOtherDomainPolicy = (policy: OtherDomainPolicy) =>
  api<OtherDomainPolicy>('/other-domain/settings', '', { method: 'PUT', body: JSON.stringify(policy) });
/** 明细遵循数据保留设置：range_start 取自然周期与保留窗口起点的较晚者。 */
export const fetchUserOtherDomains = (tenant: string, user: string, period: SiteUsagePeriod) =>
  api<UserOtherDomains>(`${userPath(tenant, user)}/other-domains?period=${period}`);

export interface SniffingFailedPolicy extends Omit<OtherDomainPolicy, 'max_domains_per_user'> {
  max_targets_per_user: number;
}
export interface UserSniffingFailedTargets extends Omit<UserOtherDomains, 'rows'> {
  rows: { target: string; uplink_bytes: number; downlink_bytes: number }[];
}
export const fetchSniffingFailedPolicy = () => api<SniffingFailedPolicy>('/sniffing-failed/settings');
export const saveSniffingFailedPolicy = (policy: SniffingFailedPolicy) =>
  api<SniffingFailedPolicy>('/sniffing-failed/settings', '', { method: 'PUT', body: JSON.stringify(policy) });
export const fetchUserSniffingFailedTargets = (tenant: string, user: string, period: SiteUsagePeriod) =>
  api<UserSniffingFailedTargets>(`${userPath(tenant, user)}/sniffing-failed-targets?period=${period}`);

/* ── 设置 ── */

export interface BrandingSettings {
  site_name: string;
  /** PNG、JPEG 或 WebP 的 data URL；null 使用内置织格图标。 */
  icon_data_url: string | null;
}

export const DEFAULT_BRANDING: BrandingSettings = { site_name: 'Brocade', icon_data_url: null };
export function initialBranding(): BrandingSettings | undefined {
  const raw = document.getElementById('brocade-branding')?.textContent;
  if (!raw) return undefined;
  try {
    const value = JSON.parse(raw) as Partial<BrandingSettings>;
    if (typeof value.site_name !== 'string' || !value.site_name.trim()) return undefined;
    if (value.icon_data_url !== null && typeof value.icon_data_url !== 'string') return undefined;
    return value as BrandingSettings;
  } catch {
    return undefined;
  }
}
export const fetchBranding = () => api<BrandingSettings>('/branding');
export const saveBranding = (body: BrandingSettings) =>
  api<BrandingSettings>('/branding', '', { method: 'PUT', body: JSON.stringify(body) });

export type PingProbeKind = 'tcp' | 'icmp';
export type PingProbeFamily = 'ipv4' | 'ipv6';
export const PING_PROBE_FAMILIES: readonly PingProbeFamily[] = ['ipv4', 'ipv6'];

export interface PingProbeTarget {
  name: string;
  /** TCP Connect 或 ICMP Echo，两个地址族共用。 */
  kind: PingProbeKind;
  /** 本地址族的 IP 或域名（域名只取该族记录）；TCP 写 主机:端口。null 表示该地址族不探测，两族至少填一个。 */
  ipv4: string | null;
  ipv6: string | null;
}

export interface PingProbeSettings {
  targets: PingProbeTarget[];
  interval_secs: number;
  timeout_ms: number;
}

export const fetchPingProbeSettings = () => api<PingProbeSettings>('/ping-probe/settings');
export const savePingProbeSettings = (body: PingProbeSettings) =>
  api<PingProbeSettings>('/ping-probe/settings', '', { method: 'PUT', body: JSON.stringify(body) });

export interface ModelSettings {
  reality_client: {
    min_client_ver: string | null;
    max_client_ver: string | null;
    max_time_diff_ms: number | null;
  };
  /* REALITY 借用的站点：全局设置一次，接入面未填写时使用该值 */
  reality_site: {
    dest: string | null;
    server_names: string[];
    fingerprint: string | null;
    /* XTLS 流控。新建库的默认值为 'xtls-rprx-vision'；null 表示运营者已显式关闭 */
    flow: string | null;
  };
  /* 未在单条 AnyTLS 入口覆盖时使用的一组全局 Padding。只有当前值，不保留版本。 */
  /* readonly 响应会移除这项：它是 AnyTLS 的流量特征配置，不属于游客审阅内容。 */
  anytls_padding_scheme?: string[];
  /* overlay 链路参数。设为全局配置是因为链路由全互联规则计算得出，不逐条配置 */
  overlay: {
    /* 只在单向连接（一端不可被直接连接）时写入 wg 配置 */
    keepalive_secs: number;
    mtu: number;
    /* 从全互联中明确排除的无方向节点对；发布后双方都不生成对应 peer。 */
    disabled_links: { a: string; b: string }[];
  };
  probe: {
    // 端到端探测的目标地址。要求返回纯文本且包含 `ip=` 一行——出口核对依据该行。
    // 使用明文 HTTP 是有意的：测量对象是链路本身，不应包含目标站点的 TLS 握手时间。
    endpoint_url: string;
    timeout_secs: number;
    interval_secs: number;
  };
  // 自动分配端口的起始值。只影响新建时的默认值——已写入模型的端口不受影响，
  // 修改已有端口会导致 xray 配置变更、进程重启、该机器上所有连接中断。
  ports: {
    ingress_base: number;
    anytls_base: number;
    vless_encryption_base?: number;
    hop_base: number;
    hy2_base: number;
    mtproto_base: number;
  };
  // geoip.dat / geosite.dat 的自动更新。不提供开关——规则表中的 `geosite:` /
  // `geoip:` 匹配依赖这两个文件，文件过期不会报错，而是导致规则匹配失败且无提示。
  // 只提供 cron 和两个 URL：落地文件名固定（`geosite:` 在 xray 中被改写为
  // `ext:geosite.dat:`），而 URL 必须可配置——xray 下载 .dat 时既不验签也不校验哈希，
  // 完全信任配置的地址，因此需要支持指向自建镜像。
  geodata: {
    cron: string;
    geoip_url: string;
    geosite_url: string;
  };
  /* 连接的存活时长和内存占用。此处是默认值，机器可逐字段覆盖（Node.connection），
     机制与 overlay.mtu / Node.mtu 相同。 */
  connection: ConnectionSettings;
  /* 节点间 Mux 的全局完整默认值；规则只会整组跟随或整组覆盖。 */
  relay_mux: HopMux;
  reverse_health?: ReverseHealthPolicy;
  reverse_health_overrides?: ReverseHealthOverride[];
  /* 使 xray 统计每个账号当前有多少个不同的来源地址在使用。
     设为全局而非逐机器配置：是否统计共享账号是机队级的决定，而上面一组是各机器
     各自的容量参数。它只做统计，xray 不会因统计值高而拒绝连接。 */
  stats_user_online: boolean;
}

export interface ConnectionSettings {
  /* 无数据多久后回收。中转的内存主要消耗在此：空闲连接累积，每条占用一个缓冲区 */
  conn_idle_secs: number;
  /* 半关闭后的等待时长。0 是有效取值，表示对端关闭后立即关闭 */
  uplink_only_secs: number;
  downlink_only_secs: number;
  /* 每条连接的缓冲区大小。null 表示产物中不写入该键，由 xray 按 CPU 架构决定
     （x86_64 为 512 KiB、arm64 为 4 KiB、arm/mips 为 0）。填写具体数值会使不同架构使用同一取值。 */
  buffer_size_kb: number | null;
  /* 握手超时。全机队使用同一取值，不支持逐机器覆盖：xray 取 60 是为对齐 nginx 的
     client_header_timeout，使该值不暴露后端服务类型；各机器分别设置会使机器之间
     可通过该值区分。 */
  handshake_secs: number;
}

/* 单台机器覆盖的配置项。null 表示使用全局默认值。
   不含 handshake_secs，原因见上。 */
export interface NodeConnection {
  conn_idle_secs: number | null;
  uplink_only_secs: number | null;
  downlink_only_secs: number | null;
  buffer_size_kb: number | null;
}

export const fetchSettings = () => currentDraftRead(() => api<ModelSettings>('/settings'));

export interface DeploymentSettings {
  unattended: boolean;
  xray_handoff_beta: boolean;
  unlock_detection_mode: 'manual' | 'scheduled';
  unlock_detection_interval_hours: number;
}
export const fetchDeploymentSettings = () => api<DeploymentSettings>('/deployment-settings');
export const saveDeploymentSettings = (body: Partial<DeploymentSettings>) =>
  api<DeploymentSettings>('/deployment-settings', '', { method: 'PUT', body: JSON.stringify(body) });
export interface UnlockDetectionPolicy {
  mode: 'manual' | 'scheduled';
  interval_hours: number;
  requested_at: number;
  next_run_at: number | null;
}
export const refreshAllUnlockProbes = () => post<UnlockDetectionPolicy>('/unlock-probes/refresh', {});
export const saveSettings = async (body: ModelSettings) => {
  draft.push({ op: 'update_settings', settings: body });
  return { revision_id: 0 };
};

export interface UpdateSettingsResult {
  revision_id: number;
  settings: ModelSettings;
}

export const savePortSettings = (ports: ModelSettings['ports']) =>
  immediateModelWrite(() =>
    api<UpdateSettingsResult>('/settings/ports', '', { method: 'PUT', body: JSON.stringify(ports) }),
  );

export const saveProbeSettings = (probe: ModelSettings['probe']) =>
  immediateModelWrite(() =>
    api<UpdateSettingsResult>('/settings/probe', '', { method: 'PUT', body: JSON.stringify(probe) }),
  );

/* ── 分发设置：节点访问控制面的地址，以及当前内置的 xray 版本 ──
 *
 * 与上面一组分开，因为两者性质不同：模型设置进入修订，只有实际改变机器产物时才需要发布；
 * 地址不进入模型或任何产物，只决定安装命令中的地址和 /enroll/dist 清单，在安装时被读取，因此
 * 不进入草稿而是直接 PUT。xray_version 保留安装兼容版本，界面显示独立的源码提交
 * xray_source_revision；存储值不会覆盖随构建提供的二进制。
 *
 * `stored` 是在此处填写的值，`effective` 是实际生效的值（已填写时即为该值，未填写时
 * 回退到进程启动时的环境变量，再回退到内置默认值）。两者都需要：仍使用环境变量的部署中
 * stored 为空，只显示 stored 会呈现为两个空输入框，而实际配置正在生效。 */
export interface DistributionSettings {
  agent_public_url: string | null;
  xray_version: string | null;
}

export interface DistributionView {
  stored: DistributionSettings;
  effective: DistributionSettings;
  /** 缺失表示旧 Console 没有提供源码提交，不能从兼容版本推断。 */
  xray_source_revision?: string | null;
}

export const fetchDistribution = () => api<DistributionView>('/distribution');
export const saveDistribution = (body: DistributionSettings) =>
  api<DistributionView>('/distribution', '', { method: 'PUT', body: JSON.stringify(body) });

/* ── Agent 日志上限：运行时策略，不进入修订，也不需要发布 ── */
export interface AgentLogLimits {
  agent_journal_mib: number;
  xray_mib: number;
  phantun_mib: number;
}

export interface AgentLogLimitOverrides {
  /* null 持续继承对应的全局值；不是把当时的全局数字复制到机器上。 */
  agent_journal_mib: number | null;
  xray_mib: number | null;
  phantun_mib: number | null;
}

export interface AgentLogPolicyNode {
  node_id: string;
  tenant_id: string;
  name: string;
  overrides: AgentLogLimitOverrides;
  effective: AgentLogLimits;
}

export interface AgentLogPolicyView {
  global: AgentLogLimits;
  nodes: AgentLogPolicyNode[];
}

export const fetchAgentLogPolicy = () => api<AgentLogPolicyView>('/agent-log-policy');
export const saveAgentLogDefault = (limits: AgentLogLimits) =>
  api<AgentLogPolicyView>('/agent-log-policy', '', {
    method: 'PUT',
    body: JSON.stringify(limits),
  });
export const saveNodeLogPolicy = (nodeId: string, overrides: AgentLogLimitOverrides) =>
  api<AgentLogPolicyView>(`/agent-log-policy/nodes/${encodeURIComponent(nodeId)}`, '', {
    method: 'PUT',
    body: JSON.stringify(overrides),
  });

/* ── PostgreSQL 历史/临时数据保留：即时运行策略，不进入模型修订 ── */
export type DataRetentionCategory = 'history' | 'temporary';

export interface RetentionCleanup {
  ttl_hours: number;
  finished_at_unix_secs: number;
  last_success_unix_secs: number | null;
  /** 上次成功清理的行数；后续失败不会覆盖。 */
  deleted_rows: number;
  error_code: string | null;
  /** 有界检查超时或本轮失败时为 null，不能当作没有积压。 */
  has_backlog: boolean | null;
  next_run_unix_secs: number;
}

export interface DataRetentionPolicy {
  table_name: string;
  title: string;
  description: string;
  category: DataRetentionCategory;
  ttl_hours: number;
  default_ttl_hours: number;
  min_ttl_hours: number;
  max_ttl_hours: number;
  customized: boolean;
  /** PostgreSQL 统计估值，不是会锁表的精确 COUNT。 */
  estimated_rows: number;
  total_bytes: number;
  estimated_dead_rows: number;
  last_vacuum_unix_secs: number | null;
  cleanup: RetentionCleanup | null;
}

export interface DataRetentionView {
  policies: DataRetentionPolicy[];
}

export const fetchDataRetention = () => api<DataRetentionView>('/data-retention', '', { cache: 'no-store' });
export const saveDataRetention = (tableName: string, ttlHours: number) =>
  api<DataRetentionView>(`/data-retention/${encodeURIComponent(tableName)}`, '', {
    method: 'PUT',
    body: JSON.stringify({ ttl_hours: ttlHours }),
  });

/* ── 主网卡 NAPI/GRO：即时运行态配置，不进入模型修订，也不重启 XRAY ── */
export interface HostNetworkTuning {
  gro_flush_timeout_ns: number;
  napi_defer_hard_irqs: number;
}

export const fetchHostNetworkTuning = () => api<HostNetworkTuning>('/host-network-tuning');
export const saveHostNetworkTuning = (body: HostNetworkTuning) =>
  api<HostNetworkTuning>('/host-network-tuning', '', {
    method: 'PUT',
    body: JSON.stringify(body),
  });

/* ── 机器物理网卡累计：UTC 重置周期与总量校准，均为即时运行态配置 ── */
export type NodeTrafficCycleKind = 'monthly' | 'yearly';
export type NodeTrafficAccountingMode = 'bidirectional_sum' | 'bidirectional_max' | 'outbound_only' | 'inbound_only';

export type TrafficLimitLayer = 'system' | 'application' | 'both';
export type TrafficLimitThreshold =
  { kind: 'quota_percent'; basis_points: number } | { kind: 'absolute'; bytes: string };
export interface TrafficLimitRule {
  threshold: TrafficLimitThreshold;
  rate_bps: number;
}
export interface TrafficLimitPolicy {
  enabled: boolean;
  layer: TrafficLimitLayer;
  rules: TrafficLimitRule[];
}
export type TrafficLimitPhase = 'disabled' | 'waiting' | 'ready' | 'limited' | 'error';
export interface TrafficLayerObservation {
  phase: TrafficLimitPhase;
  rate_bps: number | null;
  error: string | null;
}
export interface TrafficLimitObservation {
  revision: number;
  phase: TrafficLimitPhase;
  interface: string | null;
  rate_bps: number | null;
  used_bytes: string | null;
  period_start_unix_secs: number | null;
  error: string | null;
  system: TrafficLayerObservation | null;
  application: TrafficLayerObservation | null;
}
export interface NodeTrafficLimitView {
  revision: number;
  policy: TrafficLimitPolicy;
  supported: boolean;
  observation: TrafficLimitObservation | null;
  reported_at_unix_secs: number | null;
}

export interface NodeTrafficItem {
  node_id: string;
  tenant_id: string;
  name: string;
  cycle_kind: NodeTrafficCycleKind;
  accounting_mode: NodeTrafficAccountingMode;
  reset_month: number | null;
  reset_day: number;
  quota_bytes: string | null;
  period_start_unix_secs: number;
  period_end_unix_secs: number;
  /* 十进制字符串避免累计值超过 JavaScript 的安全整数后丢字节。 */
  rx_bytes: string;
  tx_bytes: string;
  total_bytes: string;
  interface: string | null;
  tracking_started_at_unix_secs: number | null;
  last_reported_at_unix_secs: number | null;
  calibrated_at_unix_secs: number | null;
  last_gap_at_unix_secs: number | null;
  last_gap_reason: string | null;
  has_gap: boolean;
  limit?: NodeTrafficLimitView;
}

export interface NodeTrafficView {
  nodes: NodeTrafficItem[];
}

export interface UpdateNodeTrafficRequest {
  cycle_kind: NodeTrafficCycleKind;
  accounting_mode: NodeTrafficAccountingMode;
  reset_month: number | null;
  reset_day: number;
  quota_bytes: string | null;
  calibrated_total_bytes: string | null;
}

export const fetchNodeTraffic = () => api<NodeTrafficView>('/node-traffic');
export const saveNodeTraffic = (nodeId: string, body: UpdateNodeTrafficRequest) =>
  api<NodeTrafficView>(`/node-traffic/nodes/${encodeURIComponent(nodeId)}`, '', {
    method: 'PUT',
    body: JSON.stringify(body),
  });

export const saveNodeTrafficLimit = (nodeId: string, policy: TrafficLimitPolicy) =>
  api<NodeTrafficView>(`/node-traffic/nodes/${encodeURIComponent(nodeId)}/limit`, '', {
    method: 'PUT',
    body: JSON.stringify(policy),
  });

export type MachineTrafficConfidence = 'low' | 'medium' | 'high';
/* P90 误差分位的来源：本机回测、全部机器回测，或历史不足时的默认值。 */
export type MachineTrafficBandBasis = 'node' | 'fleet' | 'default';

export interface MachineTrafficBand {
  basis: MachineTrafficBandBasis;
  /* 回测预测的天数；全部机器的历史不够长时可短于剩余天数，但不少于一半。 */
  horizon_days: number;
  samples: number;
  /* 剩余部分「实际 ÷ 预测 − 1」的 90% 分位，不小于 0。 */
  upper_error_basis_points: number;
}

/* 最近一个已结束周期里每天记录的预测，与该周期最终总量对比。 */
export interface MachineTrafficAccuracy {
  period_start_unix_secs: number;
  period_end_unix_secs: number;
  actual_bytes: string;
  forecasts: number;
  /* |P50 − 实际| ÷ 实际 的平均值。 */
  p50_error_basis_points: number;
  /* 实际总量没有超过 P90 的次数。 */
  p90_covered: number;
}

export interface MachineTrafficUser {
  tenant_id: string;
  user_id: string;
  attributed_bytes: string;
  projected_bytes: string;
  share_basis_points: number;
  apps: string[];
}

/* 物理网卡账本记到某个 UTC 日的字节数。 */
export interface MachineTrafficDay {
  day_start_unix_secs: number;
  bytes: string;
}

export interface MachineTrafficModelNode {
  node_id: string;
  tenant_id: string;
  name: string;
  cycle_kind: NodeTrafficCycleKind;
  accounting_mode: NodeTrafficAccountingMode;
  reset_month: number | null;
  reset_day: number;
  period_start_unix_secs: number;
  period_end_unix_secs: number;
  /* 截止于本期起点、与本期等长的上一窗口起点；previous_* 字段都按这个窗口统计。 */
  previous_period_start_unix_secs: number;
  quota_bytes: string | null;
  used_bytes: string;
  previous_period_bytes: string;
  /* 剩余天数按这个日均预计：最近 28 天中记录完整的日子加权平均，每早 4 天权重减半；还没有完整的一天时为开始记账以来的平均。 */
  daily_rate_bytes: string;
  /* 参与日均的完整天数；0 表示按开始记账以来的平均。 */
  rate_days: number;
  /* 已用 + 日均 × 剩余天数。 */
  projected_p50_bytes: string;
  /* P50 的剩余部分按 band 的误差分位放大。 */
  projected_p90_bytes: string;
  band: MachineTrafficBand;
  confidence: MachineTrafficConfidence;
  /* 本期总量缺了只有校准才能补上的部分：记账晚于期初与校准两者较晚者，或下面的缺口可能丢了字节、把上期流量算进本期。 */
  needs_calibration: boolean;
  /* 本期账本中有字节的 UTC 日，按时间升序；没有字节的日子不出现。
     无校准时合计等于 used_bytes；本期校准后总量从 calibrated_at 起以校准值为准，仍以 used_bytes 为权威。 */
  days: MachineTrafficDay[];
  previous_days: MachineTrafficDay[];
  tracking_started_at_unix_secs: number | null;
  /* 本期内最近一次校准。 */
  calibrated_at_unix_secs: number | null;
  /* 期初与该次校准两者较晚者之后、可能改变本期总量的最近一次缺口。前一个 UTC 日仍有上报的缺口最多丢最后几个采样，不在此列。 */
  gap_at_unix_secs: number | null;
  gap_reason: string | null;
  /* 有记录预测的周期结束之前为空。 */
  last_period_accuracy: MachineTrafficAccuracy | null;
  users: MachineTrafficUser[];
  unattributed_bytes: string;
  projected_unattributed_bytes: string;
}

export interface MachineTrafficModelView {
  generated_at_unix_secs: number;
  attribution: 'current_topology_proportional';
  nodes: MachineTrafficModelNode[];
}

export const fetchMachineTrafficModel = () => api<MachineTrafficModelView>('/usage/machine-model');

/* Binary release orders retain audit metadata, never historical executable bytes. */
export type BinaryComponent = 'agent' | 'xray';
export type XrayReleaseStrategy = 'restart' | 'handoff' | 'handoff-force';
export type XrayUpgradePhase =
  'preparing' | 'candidate-ready' | 'switching' | 'draining' | 'blocked' | 'forcing' | 'rolling-back';
export interface XrayUpgradeProcess {
  pid: number;
  pid_start_ticks: number;
  boot_id: string;
  sha256: string;
  alive: boolean;
  accepting?: boolean | null;
  active_connections?: number | null;
}
export interface XrayUpgradeRuntime {
  source?: { kind: 'binary-release' } | { kind: 'config-deployment'; deployment_id: number; claim_generation: number };
  release_id: number;
  attempt: number;
  strategy: XrayReleaseStrategy;
  phase: XrayUpgradePhase;
  old: XrayUpgradeProcess;
  candidate?: XrayUpgradeProcess | null;
  drain_deadline_unix_secs?: number | null;
  blocked_reason?: string | null;
}
export type BinaryReleaseStatus = 'running' | 'halted' | 'succeeded' | 'canceled';
export type BinaryReleaseTargetStatus =
  | 'pending'
  | 'dispatched'
  | 'succeeded'
  | 'unverified'
  | 'failed-recovered'
  | 'failed-dirty'
  | 'unsupported'
  | 'canceled';
export type BinaryVerification = 'receipt' | 'observed' | 'legacy';

export interface BinaryReleaseArtifact {
  arch: string;
  sha256: string;
}
export interface BinaryReleaseTarget {
  node_id: string;
  status: BinaryReleaseTargetStatus;
  attempt: number;
  before_sha256: string;
  desired_sha256: string | null;
  arch: string | null;
  error: string | null;
  reported_performed_update: boolean | null;
  reported_service_enabled: boolean | null;
  reported_installed_sha256: string | null;
  reported_running_sha256: string | null;
  reported_forced_retirement?: boolean | null;
  recovered_after_dirty?: boolean;
  verification: BinaryVerification | null;
  retryable: boolean;
  dispatched_at: string | null;
  execution_deadline_at?: string | null;
  execution_timed_out?: boolean;
  finished_at: string | null;
}
export interface BinaryReleaseEvent {
  id: number;
  kind: string;
  node_id: string | null;
  actor: string | null;
  detail: unknown;
  created_at: string;
}
export interface BinaryReleaseAttempt {
  node_id: string;
  attempt: number;
  status: BinaryReleaseTargetStatus;
  verification: BinaryVerification | null;
  error: string | null;
  evidence: unknown;
  started_at: string | null;
  finished_at: string | null;
}
export interface BinaryRelease {
  agent_flavor: 'base' | 'cvm' | null;
  allow_flavor_change: boolean;
  id: number;
  component: BinaryComponent;
  build_id: string;
  version: string;
  artifacts: BinaryReleaseArtifact[];
  status: BinaryReleaseStatus;
  active: boolean;
  note: string | null;
  xray_strategy?: XrayReleaseStrategy | null;
  xray_drain_timeout_secs?: number | null;
  created_at: string;
  created_by: string;
  halted_at: string | null;
  finished_at: string | null;
  targets: BinaryReleaseTarget[];
  events: BinaryReleaseEvent[];
  next_event_before_id: number | null;
}
export interface BinaryReleaseSummary {
  id: number;
  component: BinaryComponent;
  build_id: string;
  version: string;
  status: BinaryReleaseStatus;
  active: boolean;
  note: string | null;
  xray_strategy?: XrayReleaseStrategy | null;
  xray_drain_timeout_secs?: number | null;
  created_at: string;
  created_by: string;
  halted_at: string | null;
  finished_at: string | null;
  target_count: number;
  succeeded_count: number;
  problem_count: number;
}
export interface BinaryCatalog {
  agent_flavor: 'base' | 'cvm' | null;
  component: BinaryComponent;
  build_id: string;
  version: string;
  artifacts: BinaryReleaseArtifact[];
  source: 'embedded';
}
export interface BinaryReleaseView {
  available_variants?: BinaryCatalog[];
  available: {
    component: BinaryComponent;
    build_id: string;
    version: string;
    artifacts: BinaryReleaseArtifact[];
    source: 'embedded';
  };
  current: BinaryRelease | null;
  legacy_approval: {
    release_id: string | null;
    scope: 'off' | 'nodes' | 'all';
    nodes: string[];
    note: string | null;
    version: string | null;
    commit: string | null;
    released_at: string | null;
    released_by: string | null;
  } | null;
}
export interface BinaryReleaseHistoryPage {
  items: BinaryReleaseSummary[];
  next_before_id: number | null;
}
export interface CreateBinaryRelease {
  agent_flavor?: 'base' | 'cvm';
  allow_flavor_change?: boolean;
  idempotency_key: string;
  build_id: string;
  nodes: string[];
  note: string | null;
  xray_strategy?: XrayReleaseStrategy;
  xray_drain_timeout_secs?: number;
}
const binaryReleasePath = (component: BinaryComponent) => `/binary-releases/${component}`;
export const fetchBinaryReleases = (component: BinaryComponent) => api<BinaryReleaseView>(binaryReleasePath(component));
export const fetchBinaryReleaseHistory = (component: BinaryComponent, beforeId?: number) =>
  api<BinaryReleaseHistoryPage>(
    `${binaryReleasePath(component)}/history${beforeId == null ? '' : `?before_id=${beforeId}`}`,
  );
export const fetchBinaryRelease = (component: BinaryComponent, id: number) =>
  api<BinaryRelease>(`${binaryReleasePath(component)}/${id}`);
export const fetchBinaryReleaseAttempts = (component: BinaryComponent, id: number, node: string) =>
  api<BinaryReleaseAttempt[]>(`${binaryReleasePath(component)}/${id}/targets/${encodeURIComponent(node)}/attempts`);
export const fetchBinaryReleaseEvents = (component: BinaryComponent, id: number, beforeId: number) =>
  api<{ items: BinaryReleaseEvent[]; next_before_id: number | null }>(
    `${binaryReleasePath(component)}/${id}/events?before_id=${beforeId}`,
  );
export const createBinaryRelease = (component: BinaryComponent, body: CreateBinaryRelease) =>
  api<BinaryReleaseView>(binaryReleasePath(component), '', { method: 'POST', body: JSON.stringify(body) });
export const cancelBinaryRelease = (component: BinaryComponent, id: number) =>
  api<BinaryReleaseView>(`${binaryReleasePath(component)}/${id}/cancel`, '', { method: 'POST' });
export const retryBinaryReleaseTarget = (component: BinaryComponent, id: number, nodeId: string) =>
  api<BinaryReleaseView>(`${binaryReleasePath(component)}/${id}/targets/${encodeURIComponent(nodeId)}/retry`, '', {
    method: 'POST',
  });

/* ── 证书 ──
 *
 * 与分发、agent 发布同类：不产生修订、不需要发布。但它多一项机制——后台有签发 worker，
 * 因此除读写外还有第三个操作 `scanCerts`，表示立即执行一轮，而不是在请求中完成签发。
 *
 * 证书由**控制面**签发、入库，并随下发包送达节点。曾考虑由节点自行签发、私钥不离开机器，
 * 评估后未采用：控制面已持有 DNS 凭据，控制面被攻破时攻击者本就可以为任意名称另行签发证书、
 * 冒充任何节点；节点自签只能防御「库被单独窃取而凭据未被窃取」这一种情形，
 * 却需要在 agent 中实现一套 ACME、每台一个账号，还需开放节点请求控制面写 DNS 的接口。
 *
 * 每台机器一张独立的通配证书，名称为 `*.<随机标签>.<域名>` 加上裸名两个——通配符只覆盖一层
 * 且不覆盖自身，因此两个都需要。标签使用随机值不是因为它是机密（每张公共信任证书都会进入
 * Certificate Transparency 公开日志，名称本身是公开的），而是为了避免该名称**描述**
 * 该机器的用途。 */
export interface CertDomain {
  id: string;
  domain: string;
  dns_provider: string;
  acme_directory: string;
  signing_method: CertificateTrack;
  acme_contact: string | null;
  /** 提前多少天续期；Let's Encrypt 证书通常为 90 天，自签叶证书按本地策略生成。 */
  renew_before_days: number;
  /** 是否已存储 DNS 凭据——**不包含凭据本身**。页面需要能显示「已配置」但无法读取其内容。 */
  has_credential: boolean;
  /** 是否已在该 ACME 目录下注册账号。首次签发之前为否属于正常状态。 */
  has_account: boolean;
}

/** 可写入的部分。凭据是只写的：不填写表示保持原值，使表单可以在无法读取机密的情况下保存。 */
export interface CertDomainInput {
  domain: string;
  signing_method: CertificateTrack;
  dns_credential?: string | null;
  acme_directory?: string | null;
  acme_contact?: string | null;
  renew_before_days?: number | null;
}

/** 一张证书在组内的位置。`superseded` 只表示节点已换下；只要记录仍保留，Xray 的多 pin
    信任集合仍会接受它，管理员需要显式删除才会撤销这份信任。
    `pending` 尚未签发；`ready` 已签好、待命；`serving` 该组机器当前出示的这张；
    `superseded` 曾经出示、已被换下；`failed` 签发失败，该行留着记录原因。 */
export type CertStatus = 'pending' | 'ready' | 'serving' | 'compatible' | 'superseded' | 'failed';

/** 这张证书为什么存在，决定它签好之后是否立即接管。
    `renewal`：扫描发现当前这张快到期而自动排的，签好即接管——留着等人点，就是证书过期而替代品
    躺在库里的那条路径。`spare`：手动加签的备用，停在 `ready` 等人选时机，这正是提前要一张的意义。 */
export type CertOrigin = 'renewal' | 'spare' | 'bootstrap';

export type CertificateTrack = 'public-ca' | 'self-signed';

export interface GroupCertificate {
  id: string;
  status: CertStatus;
  origin: CertOrigin;
  signing_method: CertificateTrack;
  certificate_name: string | null;
  /** 仅本机自签证书使用；本机 CA 证书始终为 null。 */
  runtime_slot: 'a' | 'b' | null;
  /** 签发者的 CN，从证书**字节中**解析得出，不是根据设置推导。两者可能不一致，而只有前者
      反映实际情况——若机队几个月前设为 staging 且未改回，每张都显示已签发但没有任何客户端
      信任它，该字段是唯一能反映该问题的位置。Let's Encrypt 的 staging 名称刻意使用明显的
      标识（根证书为 `(STAGING) Pretend Pear X1`），正是用于此场景。 */
  issuer: string | null;
  issued_at: string | null;
  expires_at: string | null;
  /** 证书字节的 sha256，与机器上报的值比对后得出该机器持有的是不是这一张。 */
  sha256: string | null;
  attempts: number;
  last_error: string | null;
  last_attempt_at: string | null;
}

/** 一个证书组：一个共享的 SNI 身份。
    机器加入组，证书在组内滚动，组的 `label` 就是这些机器出示的 SNI。组内换证书不改 SNI，
    已发出去的订阅继续可用；换组才会改 SNI。 */
export interface CertGroup {
  id: string;
  domain: string;
  /** 该组配置的信任轨；公有 CA 使用单一当前文件，自签证书使用 A/B。 */
  signing_method: CertificateTrack;
  /** 随机十六进制，进证书名，给 TLS 看。 */
  label: string;
  /** operator 起的名字，给人看，域内唯一。 */
  name: string;
  /** Fresh-install pool. Its name is fixed and it cannot be deleted. */
  is_default?: boolean;
  note: string | null;
  status: 'active' | 'draining' | 'retired';
  /** 证书中的两个名称：通配名和裸名。 */
  names: string[];
  /** 从这个组取证书的机器。 */
  nodes: string[];
  /** 组内全部证书，serving 在前。 */
  certificates: GroupCertificate[];
}

/** 一台机器实际持有的证书状态。
    按机器而非按证书，因为同组十台机器共用一张证书却有十个独立的答案——轮换过程中这个分歧
    正是要看的东西。 */
export interface NodeCertificateState {
  node_id: string;
  label_id: string;
  group_name: string;
  /** 裸名，也就是这台机器的订阅里写的 sni。 */
  certificate_name: string;
  /** `unknown` 从未上报、`absent` 已检查且不存在、
      `current` 与该组正在出示的一致、`stale` 有证书但不是这一张（轮换后一小时内属正常，
      xray 按自己的周期热重载）。
      没有它时页面显示的是控制面**已签发的内容**，而不是机器上**实际存在的内容**——
      写盘失败或文件被覆盖时，显示会与正常状态相同。 */
  on_disk: 'unknown' | 'absent' | 'current' | 'stale';
  observed_at: string | null;
}

export type CertificateScanTrigger = 'startup' | 'scheduled' | 'settings' | 'manual';
export type CertificateScanStatus = 'queued' | 'running' | 'succeeded' | 'failed';
export type CertificateScanPhase =
  'queued' | 'preparing' | 'dns' | 'validating' | 'finalizing' | 'storing' | 'finished';

/** One durable fleet-wide certificate pass. Certificate rows carry individual failures; this row
    carries scheduling, ownership recovery and cross-tab progress. */
export interface CertificateScanRun {
  id: number;
  trigger: CertificateScanTrigger;
  status: CertificateScanStatus;
  phase: CertificateScanPhase;
  total_items: number;
  processed_items: number;
  issued_items: number;
  failed_items: number;
  current_certificate_id: string | null;
  current_subject: string | null;
  error_detail: string | null;
  queued_at_unix_secs: number;
  started_at_unix_secs: number | null;
  heartbeat_at_unix_secs: number | null;
  finished_at_unix_secs: number | null;
}

export interface CertsView {
  /** 该控制面是否具备加密存储能力（是否配置了 `BROCADE_SECRET_KEY`）。页面需要在**输入之前**
      即提示该控制面无法存储凭据，而不是在保存失败后提示。它是进程配置而非数据，没有其他接口
      可以查询。 */
  sealing_available: boolean;
  domain: CertDomain | null;
  groups: CertGroup[];
  nodes: NodeCertificateState[];
  scan: CertificateScanRun | null;
  letsencrypt: string;
  letsencrypt_staging: string;
}

export const fetchCerts = () => api<CertsView>('/certs');
export const saveCertDomain = (body: CertDomainInput) =>
  api<CertsView>('/certs/domain', '', { method: 'PUT', body: JSON.stringify(body) });
/** Queue a durable scan. Closing the request does not cancel issuance. */
export const scanCerts = () => api<CertificateScanRun>('/certs/scan', '', { method: 'POST' });

export const createCertGroup = (body: {
  name: string;
  signing_method: CertificateTrack;
  note?: string | null;
  certificate_name?: string | null;
}) =>
  api<{ id: string; scan: CertificateScanRun }>('/certs/groups', '', {
    method: 'POST',
    body: JSON.stringify(body),
  });
export const updateCertGroup = (id: string, body: { name?: string; note?: string | null }) =>
  api<void>(`/certs/groups/${encodeURIComponent(id)}`, '', {
    method: 'PUT',
    body: JSON.stringify(body),
  });
export const deleteCertGroup = (id: string) =>
  api<void>(`/certs/groups/${encodeURIComponent(id)}`, '', { method: 'DELETE' });
/** 给这个组多签一张备用。它停在 `ready`，由人决定何时启用——自动续期那张不经过这里。 */
export const requestSpareCertificate = (id: string) =>
  api<{ id: string; scan: CertificateScanRun }>(`/certs/groups/${encodeURIComponent(id)}/spare`, '', {
    method: 'POST',
  });
/** 把一张待命的证书变成该组机器出示的那张。SNI 不变，只换字节，因此不需要发布。 */
export const serveCertificate = (certId: string) =>
  api<void>(`/certs/certificates/${encodeURIComponent(certId)}/serve`, '', { method: 'POST' });
/** 删除一张非 serving 证书，同时从该组下发给 Xray 的多 pin 信任集合中移除它。 */
export const deleteCertificate = (certId: string) =>
  api<void>(`/certs/certificates/${encodeURIComponent(certId)}`, '', { method: 'DELETE' });
/** 改一台机器所属的证书组，`null` 表示不属于任何组。
    先保存草稿，提交并发布后切换 SNI、重启 Xray；用户需重新拉取订阅。 */
export const setNodeCertGroup = (nodeId: string, labelId: string | null) => {
  draft.push({ op: 'set_node_cert_group', node_id: nodeId, label_id: labelId });
  return Promise.resolve();
};

/* ── 链路探测：wg MTU ── */

export interface LinkMtuItem {
  node_id: string;
  peer_node_id: string;
  endpoint_host: string;
  status: 'ok' | 'unreachable' | 'blocked' | 'unsupported';
  path_mtu: number | null;
  suggested_wg_mtu: number | null;
  probed_at: string;
}

export interface NodeMtuItem {
  node_id: string;
  /* 生效值：单独设置时为该值，未设置时为全局默认值 */
  current_mtu: number;
  overridden: boolean;
  suggested_mtu: number | null;
  /* 决定该建议值的对端（路径 MTU 最小的一条） */
  tightest_peer: string | null;
  inconclusive: number;
}

export interface LinkMtuView {
  /* 每一对的原始探测结果：路径 MTU 是路径的属性 */
  links: LinkMtuItem[];
  /* 每台机器的当前值和建议值：该设置是节点级的，一个 wg0 对应一个 MTU */
  nodes: NodeMtuItem[];
  default_mtu: number;
}

export const fetchLinkMtu = (token = '') => api<LinkMtuView>('/links/mtu', token);

// 端到端探测：一条链的整条数据面当前是否连通。
//
// 与路径 MTU 的分工——`LinkMtuItem` 表示两台机器之间 underlay 链路的路径 MTU，本类表示
// 用户从入口接入后能否穿过整条链出网。
//
// 路径 MTU 无法覆盖 REALITY 参数配置错误、路由规则遗漏和出口被封禁等故障。
//
// `exit_verdict` 的三个档位是本类存在的主要原因。「连通但出口 IP 不符」表示流量
// 未穿过完整的链（通常从链头直接出网），而规则表合法、每跳均连通、编译无警告——
// 静态校验无法发现该情况。因此它既不属于成功也不属于失败，必须作为独立档位。
export type E2eProbeStatus = 'ok' | 'handshake-failed' | 'chain-broken' | 'timeout' | 'unsupported';
export type E2eExitVerdict = 'match' | 'mismatch' | 'unknown';

export interface E2eProbeSampleSeries {
  probed_at_unix_secs: number[];
  status: E2eProbeStatus[];
  ttfb_ms: Array<number | null>;
}

export interface E2eExitIpIntelligence {
  country_code: string | null;
  scores: VpngateIpScore[];
  networks: VpngateIpNetwork[];
  verified_at: string;
}

export interface E2eProbeItem {
  app_id: string;
  chain_id: string;
  chain_name: string;
  /* 执行探测的机器。始终是链头——入口只存在于该机器上，其他位置无法连接用户使用的端口 */
  node_id: string;
  status: E2eProbeStatus;
  /* 首字节时间。只有连通时才有取值——失败时的耗时等于超时值，与链路速度无关 */
  ttfb_ms: number | null;
  exit_ip: string | null;
  /* 探测目标返回的地区码。无法核对 IP 时，它可以表明出网地区。 */
  exit_loc: string | null;
  /* 按出口 IP 精确关联已有情报；读取链详情不会触发第三方查询。 */
  exit_intelligence?: E2eExitIpIntelligence | null;
  exit_verdict: E2eExitVerdict;
  detail: string | null;
  probed_at: string;
  /* 最近 6 小时的完整结果，三列等长且按时间正序（旧到新）排列。 */
  samples: E2eProbeSampleSeries;
}

interface LegacyE2eProbeSample {
  probed_at: string;
  status: E2eProbeStatus;
  ttfb_ms: number | null;
}

type E2eProbeWireItem = Omit<E2eProbeItem, 'samples'> & {
  samples: E2eProbeSampleSeries | LegacyE2eProbeSample[];
};

function legacyProbeTimeUnixSecs(value: string): number {
  const normalized = value
    .trim()
    .replace(' ', 'T')
    .replace(/(\.\d{3})\d+/, '$1')
    .replace(/([+-]\d{2})$/, '$1:00');
  return Math.floor(Date.parse(normalized) / 1_000);
}

function normalizeE2eProbeItem(item: E2eProbeWireItem): E2eProbeItem {
  if (Array.isArray(item.samples)) {
    const probed_at_unix_secs = item.samples.map(sample => legacyProbeTimeUnixSecs(sample.probed_at));
    if (probed_at_unix_secs.some(value => !Number.isFinite(value))) {
      throw new Error(`线路 ${item.chain_id} 的端到端样本时间无效`);
    }
    return {
      ...item,
      samples: {
        probed_at_unix_secs,
        status: item.samples.map(sample => sample.status),
        ttfb_ms: item.samples.map(sample => sample.ttfb_ms),
      },
    };
  }

  const { probed_at_unix_secs, status, ttfb_ms } = item.samples;
  if (
    !Array.isArray(probed_at_unix_secs) ||
    !Array.isArray(status) ||
    !Array.isArray(ttfb_ms) ||
    probed_at_unix_secs.length !== status.length ||
    probed_at_unix_secs.length !== ttfb_ms.length
  ) {
    throw new Error(`线路 ${item.chain_id} 的端到端样本列长度不一致`);
  }
  if (probed_at_unix_secs.some(value => !Number.isFinite(value))) {
    throw new Error(`线路 ${item.chain_id} 的端到端样本时间无效`);
  }
  return item as E2eProbeItem;
}

export const fetchE2eProbes = async (token = ''): Promise<{ chains: E2eProbeItem[] }> => {
  const view = await api<{ chains: E2eProbeWireItem[] }>('/probes/e2e?format=columnar-v1', token);
  return { chains: view.chains.map(normalizeE2eProbeItem) };
};

/* ── 节点：更新与 token ── */

// 中转端口的传输层。只指定使用哪一种，密钥由服务端生成——控制台不接触私钥。
// 类型不变时服务端保留原有密钥，因此修改 REALITY 的站点不会中断链路。
export type HopWireRequest =
  | { t: 'none' }
  | { t: 'encryption' }
  | { t: 'reality'; v: { dest: string; server_names: string[]; fingerprint?: string | null } }
  /* 密钥由服务端生成，因此请求中不含 v——与 encryption 一样只指定使用哪一种 */
  | { t: 'shadowsocks2022' };

export const updateNode = (
  id: string,
  body: {
    tenant_id?: string;
    name?: string;
    // 空串表示清空；字段不出现表示不修改。类型中不包含 null 是有意的：服务端将该字段读为
    // `Option<String>`，JSON 的 `null` 和字段缺失在服务端都是 `None`，无法区分，
    // 因此清空只能用空串表示（对应 `update_node` 中的 `public_ipv4.is_some()` 判断）。
    // 若保留 `| null`，`x || null` 可以通过类型检查但运行时不产生任何效果——
    // 保存后界面无变化且不报错。
    public_ipv4?: string;
    public_ipv6?: string;
    public_ipv4_nat?: boolean;
    public_ipv6_nat?: boolean;
    wg_listen_port?: number;
    api_port?: number | null;
    overlay?: boolean;
    egress_allowed?: boolean;
    xray_enabled?: boolean;
    dns?: Dns;
    domain_strategy?: DomainStrategy;
    /* 0 表示清空并回退到全局默认值；字段不出现表示不修改 */
    mtu?: number;
    /* 四项一并提交。字段不出现表示本次不涉及连接策略；出现时以其中的四项为准，
       其中的 null 表示该项回退到全局默认值。
       不像 mtu 那样用 0 表示清空：0 在此是合法的缓冲区大小（xray 解释为不缓冲），
       不能复用。 */
    connection?: NodeConnection;
    /* 外部连接该机器 wg 端口的方式。TCP 封装只在上游封禁入站 UDP 时使用。 */
    wg_transport?: { t: 'udp' } | { t: 'fake_tcp'; v: { port: number } };
  },
) => {
  draft.push({ op: 'update_node', node_id: id, node: body });
  return Promise.resolve({} as unknown);
};

export const setWireGuardLinkDisabled = (a: string, b: string, disabled: boolean) => {
  draft.push({ op: 'set_wireguard_link_disabled', a, b, disabled });
  return Promise.resolve({ revision_id: 0 });
};

/* 重签会立即使机器上的旧 token 失效，因此响应中包含一条可将新 token 写入机器的完整命令 */
export const issueNodeToken = (id: string) =>
  post<{ node_id: string; token: string; token_prefix: string; install_command: string }>(
    `/nodes/${encodeURIComponent(id)}/agent-token`,
  );

export const revokeNodeToken = (id: string) =>
  req<{ node_id: string; revoked: boolean }>(`/nodes/${encodeURIComponent(id)}/agent-token`, {
    method: 'DELETE',
  });

/* 验证接入：执行一次不做任何修改的空收敛，确认该机器是否已收敛到当前模型 */
export const verifyDeployment = (body: { revision_id?: number; node_id?: string }) =>
  deploymentRead<{
    revision_id: number;
    converged: boolean;
    summary: PlanSummary;
    targets: PlannedTarget[];
  }>('/deployments/verify', body);

/* ── 产物 ── */

export interface ArtifactIndexEntry {
  target_kind: string;
  target_id: string;
  artifact_kind: string;
  state: string;
  sha256: string | null;
  byte_len: number | null;
}

// 传入 revision 用于与上一版本比较：索引中包含每份产物的 sha256，
// 比较两个版本的索引即可确定哪些机器会发生变更，无需拉取内容。
export const fetchArtifactIndex = (revision?: number) =>
  api<{ revision: number; artifacts: ArtifactIndexEntry[] }>(
    revision == null ? '/artifacts/index' : `/artifacts/index?revision=${revision}`,
  );

// 当前版本的产物索引。存在草稿时返回草稿的索引——产物栏不随草稿更新时，
// 三栏中最右一栏显示的内容与实际不符：模型已修改，而它仍显示上次提交的配置。
export const fetchArtifactIndexView = (revision?: number) =>
  currentDraftRead(() => (draft.isEmpty() ? fetchArtifactIndex(revision) : draftPreview().then(p => p.artifacts)));

export interface ArtifactContent {
  revision: number;
  target_kind: string;
  target_id: string;
  artifact_kind: string;
  state: string;
  sha256: string | null;
  byte_len: number | null;
  content: string | null;
  redacted: boolean;
}

// 内容同样随草稿变化。只有当前版本使用草稿：diff 的另一侧是已提交的修订，
// 该侧必须按修订号获取，否则两侧都是草稿，比较结果始终为无差异。
export const fetchArtifactContentView = (
  targetKind: string,
  targetId: string,
  artifactKind: string,
  revision?: number,
) =>
  currentDraftRead(() =>
    draft.isEmpty()
      ? fetchArtifactContent(targetKind, targetId, artifactKind, revision)
      : previewDraftArtifact(draft.ops(), targetKind, targetId, artifactKind),
  );

// `family` 与 `protocol` 只对用户订阅（uri / clash）有效：可以按地址族、接入协议或二者
// 交集收窄。不传表示全量，与机队实际提供的内容一致。过滤在服务端执行——Clash 的
// proxy-groups 按代理名引用成员，在浏览器端按行删除会产生引用不存在代理的组，mihomo 会
// 拒绝导入。
export type ArtifactFamily = 'v4' | 'v6';
export type ArtifactProtocol = 'vless' | 'anytls' | 'hysteria2' | 'mtproto';

export const fetchArtifactContent = (
  targetKind: string,
  targetId: string,
  artifactKind: string,
  revision?: number,
  family?: ArtifactFamily,
  protocol?: ArtifactProtocol,
  serving = false,
  insecure = false,
) => {
  const query = [
    revision == null ? null : `revision=${revision}`,
    family == null ? null : `family=${family}`,
    protocol == null ? null : `protocol=${protocol}`,
    serving ? 'serving=true' : null,
    insecure ? 'insecure=true' : null,
  ].filter(Boolean);
  return api<ArtifactContent>(
    `/artifacts/content/${encodeURIComponent(targetKind)}/${encodeURIComponent(targetId)}/${encodeURIComponent(artifactKind)}` +
      (query.length === 0 ? '' : `?${query.join('&')}`),
  );
};

export const fetchMyArtifact = (family?: ArtifactFamily, protocol?: ArtifactProtocol, insecure = false) => {
  const query = [
    family == null ? null : `family=${family}`,
    protocol == null ? null : `protocol=${protocol}`,
    insecure ? 'insecure=true' : null,
  ].filter(Boolean);
  return api<ArtifactContent>(`/me/artifact${query.length === 0 ? '' : `?${query.join('&')}`}`);
};

// ── 遥测：主机负载 + 逐跳链路质量 ────────────────────────────────
//
// 与其他探测的分工：`LinkMtuItem` 表示两台机器之间链路的路径 MTU，
// `E2eProbeItem` 表示用户能否穿过完整的链——两者都是
// **主动探测**，各自发送探测包。
//
// 本类不发送任何探测包：BBR 在每条实际转发连接上、每个 RTT 都会更新其对瓶颈带宽和最小 RTT
// 的估计，agent 读取一次 netlink 即可获取。因此它可以回答主动探测无法回答的问题——链路的瓶颈
// 位于哪一跳、速度下降是本端还是线路导致、应调整哪台机器的缓冲区。
//
// 时间统一使用 unix 秒，不使用其他位置的 timestamptz 文本格式。服务端两侧共用同一组结构体
// （protocol.rs 的 LoadSample / HopLinkSample），十七个数值字段分别定义两次容易出错，
// 而浏览器侧将秒转换为 Date 只需一行代码。

/** 变化频率低的部分：不进入时序数据，只存储最新值。 */
export interface HostFacts {
  kernel: string;
  /** /proc/cpuinfo 的可读处理器型号；旧 Agent 上报为空串 */
  cpu_model?: string;
  cores: number;
  /** 虚拟机经常不暴露 cpufreq；缺失表示不支持，不是频率为零。 */
  cpu_freq_max_mhz?: number | null;
  cpu_governor?: string | null;
  /** 不应假设只有 cubic / bbr——低价 VPS 上常见通过脚本安装的定制内核，其中包含 bbrplus、bbr2 */
  cc_algo: string;
  /** 可切换的拥塞算法列表。不含 bbr 表示模块未加载，或该内核不支持 */
  available_cc: string[];
  default_qdisc: string;
  /** 网卡上实际使用的算法。与上一项不一致时，表示已修改默认值但现有网卡未切换 */
  nic_qdisc: string;
  nic: string;
  /** 默认路由物理网卡的实际 MTU；与链路探测得到的 path_mtu 不是同一个层面的值 */
  nic_mtu: number | null;
  mem_total_bytes: number;
  disk_total_bytes: number;
  disk_mount?: string | null;
  disk_filesystem?: string | null;
  disk_device?: string | null;
  disk_read_only?: boolean | null;
  /** null 表示未加载 nf_conntrack。该机器未配置 NAT，不属于故障 */
  conntrack_max: number | null;
  ephemeral_port_low?: number | null;
  ephemeral_port_high?: number | null;
  ephemeral_port_capacity?: number | null;
  /** 安装时是否写入过 /etc/sysctl.d/99-brocade.conf。用于区分原本即为 bbr 和被改回默认值 */
  sysctl_managed: boolean;
  /** x86_64 / aarch64 */
  arch: string;
  /** /etc/os-release 的 PRETTY_NAME。空串表示该文件不存在（最小化镜像） */
  os_pretty: string;
  /** 虚拟化平台短名（KVM / VMware / …）。空串表示裸金属或识别不出 */
  virt: string;
  /** net.core.rmem_max / wmem_max。安装器不管这两项，界面上降一档色阶 */
  rmem_max: number;
  wmem_max: number;
  /** net.core.somaxconn */
  somaxconn: number;
}

export interface CpuCoreSample {
  cpu: number;
  user_pct: number;
  system_pct: number;
  softirq_pct: number;
  iowait_pct: number;
  steal_pct: number;
}

export interface CpuDetailSample {
  iowait_pct: number;
  load5: number;
  load15: number;
  pressure_some_pct: number | null;
  io_pressure_some_pct: number | null;
  io_pressure_full_pct: number | null;
  procs_running: number | null;
  procs_total: number | null;
  context_switches_per_sec: number | null;
  net_rx_softirqs_per_sec: number | null;
  net_tx_softirqs_per_sec: number | null;
  throttled_usec: number | null;
  frequency_mhz: number | null;
  cores: CpuCoreSample[];
}

export interface MemoryDetailSample {
  available_min_bytes: number;
  free_bytes: number;
  anon_bytes: number;
  file_cache_bytes: number;
  shmem_bytes: number;
  kernel_other_bytes: number;
  buffers_bytes: number;
  kernel_reclaimable_bytes: number;
  slab_unreclaimable_bytes: number;
  unevictable_bytes: number;
  mlocked_bytes: number;
  dirty_bytes: number;
  writeback_bytes: number;
  swap_total_bytes: number;
  swap_cached_bytes: number;
  zswap_bytes: number | null;
  zswapped_bytes: number | null;
  gup_pinned_bytes: number | null;
  swap_in_bytes: number;
  swap_out_bytes: number;
  pressure_some_pct: number | null;
  pressure_full_pct: number | null;
  major_faults: number;
  direct_reclaim_pages: number;
}

export interface DiskDetailSample {
  total_bytes: number | null;
  inode_total: number | null;
  inode_free: number | null;
  read_bps: number | null;
  write_bps: number | null;
  read_iops: number | null;
  write_iops: number | null;
  read_await_ms: number | null;
  write_await_ms: number | null;
  busy_pct: number | null;
  queue_depth: number | null;
  in_flight: number | null;
  pressure_some_pct: number | null;
  pressure_full_pct: number | null;
}

/** 新 Agent 上报的网络深度观测。连接/内存字段是窗口末快照，其余字段是该 30 秒窗口增量。 */
export interface NetworkDetailSample {
  hy2_netns_active?: boolean | null;
  hy2_conntrack_count?: number | null;
  tcp_curr_estab: number | null;
  tcp_inuse: number | null;
  tcp_time_wait: number | null;
  tcp_orphan: number | null;
  tcp_alloc: number | null;
  tcp_mem_bytes: number | null;
  udp_inuse: number | null;
  udp_mem_bytes: number | null;
  ephemeral_port_capacity?: number | null;
  tcp_ephemeral_inuse_v4?: number | null;
  tcp_ephemeral_inuse_v6?: number | null;
  tcp_ephemeral_time_wait_v4?: number | null;
  tcp_ephemeral_time_wait_v6?: number | null;
  tcp_ephemeral_top_target_v4?: number | null;
  tcp_ephemeral_top_target_v6?: number | null;
  tcp_active_opens: number | null;
  tcp_passive_opens: number | null;
  tcp_attempt_fails: number | null;
  tcp_estab_resets: number | null;
  tcp_retrans_segs: number | null;
  tcp_syn_retrans: number | null;
  tcp_in_errors: number | null;
  tcp_out_resets: number | null;
  tcp_timeouts: number | null;
  tcp_listen_overflows: number | null;
  tcp_listen_drops: number | null;
  udp_in_errors: number | null;
  udp_no_ports: number | null;
  udp_rcvbuf_errors: number | null;
  udp_sndbuf_errors: number | null;
}

/** 一台机器一个窗口的资源读数。agent 本地计算差值后上报的速率，不是累计值。 */
export interface LoadSample {
  window_start_unix_secs: number;
  window_end_unix_secs: number;
  /** 机器已重启，或中间存在窗口缺失。该条的速率不可比较，绘图时应断开而非连接 */
  has_gap: boolean;
  /* 三段分别统计而非合并为一个百分比：转发负载体现在 softirq 上，合并后
     网卡中断饱和与 xray 加密计算的显示相同，而两者的处理方式完全不同 */
  cpu_user_pct: number;
  cpu_sys_pct: number;
  cpu_softirq_pct: number;
  /** 窗口内 10 秒子采样的峰值。均值会平滑掉尖峰，而尖峰正是转发负载的特征 */
  cpu_peak_pct: number;
  /** /proc/stat 的 steal：虚拟机想要 CPU 但宿主机分给了别的虚拟机的时长占比。
      与三段分列不同，steal 不是这台机器在做功——持续非零说明宿主机超售 */
  cpu_steal_pct: number;
  load1: number;
  /** 缺失表示该窗口来自旧 Agent。 */
  cpu_detail?: CpuDetailSample | null;
  mem_available_bytes: number;
  swap_used_bytes: number;
  memory_detail?: MemoryDetailSample | null;
  /** 该窗口内确实有进程被内核终止。是实测结果，不是推断 */
  oom_kills: number;
  disk_free_bytes: number;
  disk_inode_free_pct: number;
  disk_detail?: DiskDetailSample | null;
  nic_rx_bps: number;
  nic_tx_bps: number;
  nic_rx_drop: number;
  nic_tx_drop: number;
  nic_err: number;
  conntrack_count: number | null;
  /** 缺失表示来自旧 Agent；不能把缺失解释成全部为零。 */
  network_detail?: NetworkDetailSample | null;
  uptime_secs: number;
}

/** 机器总览卡片只需要的 NIC 窗口；深度资源明细留在机器详情接口。 */
export interface NodeNicSample {
  window_start_unix_secs: number;
  window_end_unix_secs: number;
  has_gap: boolean;
  nic_rx_bps: number;
  nic_tx_bps: number;
}

export interface NodeNicView {
  node_id: string;
  series: NodeNicSample[];
}

/** 本系统部署在该机器上的进程。用于区分是机器整体负载高还是本系统进程负载高。 */
export interface ProcessSample {
  proc: 'xray' | 'wg' | 'phantun' | 'agent';
  /** null 表示该进程不存在，或它以内核模块形式运行（wg 内建时没有进程，开销体现在 softirq 中） */
  rss_bytes: number | null;
  cpu_pct: number | null;
  started_at_unix_secs: number | null;
  fds: number | null;
  fd_limit: number | null;
}

export interface NodeLoadView {
  node_id: string;
  /** 绝对查询时是请求区间；最近窗口查询时是返回样本的实际跨度。 */
  range_start_unix_secs: number;
  range_end_unix_secs: number;
  /** null 表示该机器从未上报。与上报值为零是两种状态，界面上必须明确区分 */
  reported_at_unix_secs: number | null;
  /** 最近一次上报到达时 agent 时钟减控制面时钟（秒，带符号）。只能在接收时测量。
      超出 ±600 秒的整轮已被拒收，因此该值必在此区间内 */
  clock_skew_secs: number | null;
  host: HostFacts | null;
  /** 与查询区间独立的最后一条样本；用于展示离线机器最后已知状态。 */
  latest_sample: LoadSample | null;
  /** 按时间从旧到新排列，可直接从左向右绘制 */
  series: LoadSample[];
  processes: ProcessSample[];
}

/** 两张深度图共用一次读取：时间轴和 gap 只出现一次，各指标保持数据库中的原始点数。 */
export interface NodeLoadMetricView {
  node_id: string;
  range_start_unix_secs: number;
  range_end_unix_secs: number;
  window_end_unix_secs: number[];
  has_gap: boolean[];
  metrics: Record<string, Array<number | null>>;
}

interface NodeLoadOverviewSeries {
  window_start_unix_secs: number[];
  window_end_unix_secs: number[];
  has_gap: boolean[];
  cpu_user_pct: number[];
  cpu_sys_pct: number[];
  cpu_softirq_pct: number[];
  cpu_peak_pct: number[];
  cpu_steal_pct: number[];
  load1: number[];
  mem_available_bytes: number[];
  swap_used_bytes: number[];
  oom_kills: number[];
  disk_free_bytes: number[];
  disk_inode_free_pct: number[];
  nic_rx_bps: number[];
  nic_tx_bps: number[];
  nic_rx_drop: number[];
  nic_tx_drop: number[];
  nic_err: number[];
  conntrack_count: Array<number | null>;
  uptime_secs: number[];
}

interface NodeLoadOverviewView extends Omit<NodeLoadView, 'series'> {
  series: NodeLoadOverviewSeries;
}

function expandNodeLoadOverview(view: NodeLoadOverviewView): NodeLoadView {
  const pointCount = view.series.window_end_unix_secs.length;
  const columns = Object.entries(view.series);
  const invalidColumn = columns.find(([, values]) => values.length !== pointCount);
  if (invalidColumn) {
    throw new Error(`机器观测图表列长度不一致：${invalidColumn[0]}`);
  }

  return {
    ...view,
    series: view.series.window_end_unix_secs.map((window_end_unix_secs, index) => ({
      window_start_unix_secs: view.series.window_start_unix_secs[index],
      window_end_unix_secs,
      has_gap: view.series.has_gap[index],
      cpu_user_pct: view.series.cpu_user_pct[index],
      cpu_sys_pct: view.series.cpu_sys_pct[index],
      cpu_softirq_pct: view.series.cpu_softirq_pct[index],
      cpu_peak_pct: view.series.cpu_peak_pct[index],
      cpu_steal_pct: view.series.cpu_steal_pct[index],
      load1: view.series.load1[index],
      cpu_detail: null,
      mem_available_bytes: view.series.mem_available_bytes[index],
      swap_used_bytes: view.series.swap_used_bytes[index],
      memory_detail: null,
      oom_kills: view.series.oom_kills[index],
      disk_free_bytes: view.series.disk_free_bytes[index],
      disk_inode_free_pct: view.series.disk_inode_free_pct[index],
      disk_detail: null,
      nic_rx_bps: view.series.nic_rx_bps[index],
      nic_tx_bps: view.series.nic_tx_bps[index],
      nic_rx_drop: view.series.nic_rx_drop[index],
      nic_tx_drop: view.series.nic_tx_drop[index],
      nic_err: view.series.nic_err[index],
      conntrack_count: view.series.conntrack_count[index],
      network_detail: null,
      uptime_secs: view.series.uptime_secs[index],
    })),
  };
}

/** 一跳一个窗口的链路质量，按 (chain_id, peer_node_id) 标识物理对端。 */
export interface HopLinkSample {
  chain_id: string;
  peer_node_id: string;
  window_start_unix_secs: number;
  window_end_unix_secs: number;
  conns: number;
  /** 其中 delivery_rate 未带 app_limited 标志的样本数。只有这些样本的带宽估计有效 */
  conns_measured: number;
  /** null 表示该机器未使用 bbr，无法测量。cubic 不维护瓶颈带宽估计 */
  btlbw_p50_bps: number | null;
  btlbw_p90_bps: number | null;
  /** 所有连接中的最小值——传播时延对应最小值，取均值会将排队时延计入 */
  min_rtt_us: number;
  rtt_p50_us: number;
  rtt_p90_us: number;
  retrans_pct: number;
  /** 三个占比之和不必为 100：一条连接可能不受任何一种限制 */
  busy_pct: number;
  rwnd_limited_pct: number;
  sndbuf_limited_pct: number;
}

export interface HopLinkView {
  node_id: string;
  sample: HopLinkSample;
  /** 该机器的拥塞算法。返回该字段是为了在带宽为空的行上说明原因是使用 cubic 无法测量 */
  cc_algo: string;
}

export const fetchNodeLoadList = (startUnixSecs: number, endUnixSecs: number, token = '') =>
  api<{ nodes: NodeLoadView[] }>(`/load/nodes?start_unix_secs=${startUnixSecs}&end_unix_secs=${endUnixSecs}`, token);

export const fetchNodeLoad = (nodeId: string, startUnixSecs: number, endUnixSecs: number, token = '') =>
  api<NodeLoadView>(
    `/load/nodes/${encodeURIComponent(nodeId)}?start_unix_secs=${startUnixSecs}&end_unix_secs=${endUnixSecs}`,
    token,
  );

export const fetchNodeLoadOverview = (nodeId: string, startUnixSecs: number, endUnixSecs: number, token = '') =>
  api<NodeLoadOverviewView>(
    `/load/nodes/${encodeURIComponent(nodeId)}/overview?start_unix_secs=${startUnixSecs}&end_unix_secs=${endUnixSecs}`,
    token,
  ).then(expandNodeLoadOverview);

export const fetchNodeLoadMetrics = (
  nodeId: string,
  startUnixSecs: number,
  endUnixSecs: number,
  metrics: readonly string[],
  token = '',
) =>
  api<NodeLoadMetricView>(
    `/load/nodes/${encodeURIComponent(nodeId)}/metrics?start_unix_secs=${startUnixSecs}&end_unix_secs=${endUnixSecs}&metrics=${encodeURIComponent(metrics.join(','))}`,
    token,
  );

/** 最近 N 个已上报窗口，不受样本距当前时刻多久影响。 */
export const fetchNodeLoadListWindows = (windows = 24, token = '') =>
  api<{ nodes: NodeLoadView[] }>(`/load/nodes?windows=${windows}`, token);

export const fetchNodeNicListWindows = (windows = 24, token = '') =>
  api<{ nodes: NodeNicView[] }>(`/load/nodes/nic?windows=${windows}`, token);

export const fetchNodeLoadWindows = (nodeId: string, windows = 24, token = '') =>
  api<NodeLoadView>(`/load/nodes/${encodeURIComponent(nodeId)}?windows=${windows}`, token);

/** 未探测的原因：机器没有该地址族的路由、域名没有该族记录、解析失败、机器无法发起该探测。 */
export type PingProbeSkipReason = 'no_route' | 'no_address' | 'resolve_failed' | 'unavailable';

export interface PingProbePoint {
  probed_at_unix_secs: number;
  /** false 表示受能力或路由限制而未实际发包，不应计作丢包。 */
  attempted: boolean;
  /** 微秒；已尝试且为 null 表示在超时前没有响应。 */
  latency_us: number | null;
  /** 仅双栈 Agent 的未探测样本带有。 */
  skip_reason?: PingProbeSkipReason;
}

export interface PingProbeFamilySeries {
  /** 序列标识，如 icmp://1.1.1.1、tcp://[2001:db8::1]:443。 */
  address: string;
  samples: PingProbePoint[];
}

/** 每个已填写的地址族一条序列；null 表示该地址族没有填写，不同于填写了但尚无样本。 */
export interface PingProbeTargetSeries {
  name: string;
  kind: PingProbeKind;
  ipv4: PingProbeFamilySeries | null;
  ipv6: PingProbeFamilySeries | null;
}

export interface NodePingProbeView {
  node_id: string;
  targets: PingProbeTargetSeries[];
}

interface PingProbeFamilyColumns {
  address: string;
  probed_at_unix_secs: number[];
  attempted: boolean[];
  latency_us: Array<number | null>;
  skip_reason: Array<PingProbeSkipReason | null>;
}

interface PingProbeTargetColumnarSeries {
  name: string;
  kind: PingProbeKind;
  ipv4: PingProbeFamilyColumns | null;
  ipv6: PingProbeFamilyColumns | null;
}

interface NodePingProbeColumnarView {
  node_id: string;
  targets: PingProbeTargetColumnarSeries[];
}

function expandPingProbeFamily(columns: PingProbeFamilyColumns | null): PingProbeFamilySeries | null {
  if (!columns) return null;
  const length = columns.probed_at_unix_secs.length;
  if (
    columns.attempted.length !== length ||
    columns.latency_us.length !== length ||
    columns.skip_reason.length !== length
  ) {
    throw new Error(`PING 图表列长度不一致：${columns.address}`);
  }
  return {
    address: columns.address,
    samples: columns.probed_at_unix_secs.map((probed_at_unix_secs, index) => {
      const skipReason = columns.skip_reason[index];
      return {
        probed_at_unix_secs,
        attempted: columns.attempted[index],
        latency_us: columns.latency_us[index],
        ...(skipReason ? { skip_reason: skipReason } : {}),
      };
    }),
  };
}

function expandNodePingProbeSeries(view: NodePingProbeColumnarView): NodePingProbeView {
  return {
    node_id: view.node_id,
    targets: view.targets.map(target => ({
      name: target.name,
      kind: target.kind,
      ipv4: expandPingProbeFamily(target.ipv4),
      ipv6: expandPingProbeFamily(target.ipv6),
    })),
  };
}

export const fetchNodePingProbeList = (windowSecs = 3600, token = '') =>
  api<{ nodes: NodePingProbeView[] }>(`/ping-probe/nodes?window_secs=${windowSecs}`, token);

export interface PingProbeFamilyLatest {
  address: string;
  /** null 表示该序列在这台机器上还没有保留的样本。 */
  latest: PingProbePoint | null;
}

export interface PingProbeTargetLatest {
  name: string;
  kind: PingProbeKind;
  ipv4: PingProbeFamilyLatest | null;
  ipv6: PingProbeFamilyLatest | null;
}

export interface NodePingProbeLatestView {
  node_id: string;
  targets: PingProbeTargetLatest[];
}

export interface NodePingProbeLatestList {
  interval_secs: number;
  nodes: NodePingProbeLatestView[];
}

export const fetchLatestNodePingProbes = (token = '') =>
  api<NodePingProbeLatestList>('/ping-probe/nodes/latest', token);

export const fetchNodePingProbe = (nodeId: string, windowSecs = 86_400, token = '', signal?: AbortSignal) =>
  api<NodePingProbeColumnarView>(
    `/ping-probe/nodes/${encodeURIComponent(nodeId)}/series?window_secs=${windowSecs}`,
    token,
    { signal },
  ).then(expandNodePingProbeSeries);

export const fetchNodePingProbeRange = (
  nodeId: string,
  startUnixSecs: number,
  endUnixSecs: number,
  token = '',
  signal?: AbortSignal,
) =>
  api<NodePingProbeColumnarView>(
    `/ping-probe/nodes/${encodeURIComponent(nodeId)}/series?start_unix_secs=${startUnixSecs}&end_unix_secs=${endUnixSecs}`,
    token,
    { signal },
  ).then(expandNodePingProbeSeries);

export const fetchLinkQuality = (chainId?: string, token = '') =>
  api<{ hops: HopLinkView[] }>(`/links/quality${chainId ? `?chain_id=${encodeURIComponent(chainId)}` : ''}`, token);

export interface ReverseHealthTuning {
  probe_jitter_percent: number;
  recovery_successes: number;
  spare_workers: number;
  max_healthy_workers: number;
  max_sessions_per_worker: number;
  reconnect_backoff_base_ms: number;
  reconnect_stable_reset_ms: number;
  canary_interval_ms: number;
  canary_timeout_ms: number;
  canary_successes: number;
  canary_stable_window_ms: number;
}
export const DEFAULT_REVERSE_HEALTH_TUNING: ReverseHealthTuning = {
  probe_jitter_percent: 10,
  recovery_successes: 2,
  spare_workers: 1,
  max_healthy_workers: 32,
  max_sessions_per_worker: 16,
  reconnect_backoff_base_ms: 250,
  reconnect_stable_reset_ms: 10000,
  canary_interval_ms: 1000,
  canary_timeout_ms: 750,
  canary_successes: 20,
  canary_stable_window_ms: 10000,
};

export interface ReverseHealthPolicy {
  disconnect_on_health_failure: boolean;
  probe_interval_ms: number;
  probe_timeout_ms: number;
  confirm_timeout_ms: number;
  health_lease_ms: number;
  min_healthy_workers: number;
  max_idle_ready_workers: number;
  max_parallel_dials_per_pair: number;
  dial_ready_timeout_ms: number;
  reconnect_backoff_cap_ms: number;
  tuning: ReverseHealthTuning;
}
export interface ReverseHealthOverride {
  chain: string;
  from: string;
  to: string;
  health: ReverseHealthPolicy;
}
export const DEFAULT_REVERSE_HEALTH: ReverseHealthPolicy = {
  disconnect_on_health_failure: false,
  probe_interval_ms: 1000,
  probe_timeout_ms: 750,
  confirm_timeout_ms: 750,
  health_lease_ms: 3000,
  min_healthy_workers: 2,
  max_idle_ready_workers: 2,
  max_parallel_dials_per_pair: 2,
  dial_ready_timeout_ms: 2000,
  reconnect_backoff_cap_ms: 2000,
  tuning: DEFAULT_REVERSE_HEALTH_TUNING,
};
const U32_MAX = 4_294_967_295;
export function reverseHealthError(p: ReverseHealthPolicy): string | null {
  const t = p.tuning;
  if (typeof p.disconnect_on_health_failure !== 'boolean') return '主动断开必须选择保留或主动断开';
  if (
    Object.entries(p).some(
      ([k, v]) => k !== 'tuning' && k !== 'disconnect_on_health_failure' && !Number.isInteger(v),
    ) ||
    Object.keys(DEFAULT_REVERSE_HEALTH_TUNING).some(k => !Number.isInteger(t[k as keyof ReverseHealthTuning]))
  )
    return '所有参数必须填写整数';
  if (
    t.probe_jitter_percent < 0 ||
    t.probe_jitter_percent > 100 ||
    t.recovery_successes < 1 ||
    t.recovery_successes > U32_MAX ||
    t.spare_workers < 0 ||
    t.spare_workers > U32_MAX ||
    t.max_healthy_workers < 1 ||
    t.max_healthy_workers > U32_MAX ||
    t.max_sessions_per_worker < 0 ||
    t.max_sessions_per_worker > 65535 ||
    t.reconnect_backoff_base_ms < 1 ||
    t.reconnect_backoff_base_ms > U32_MAX ||
    t.reconnect_stable_reset_ms < 0 ||
    t.reconnect_stable_reset_ms > U32_MAX ||
    t.max_healthy_workers < p.max_idle_ready_workers ||
    t.spare_workers > p.max_idle_ready_workers ||
    t.reconnect_backoff_base_ms > p.reconnect_backoff_cap_ms
  )
    return '高级参数超出有效范围，或容量、退避关系不一致';
  if (
    p.probe_interval_ms < 1 ||
    p.probe_interval_ms > U32_MAX ||
    p.probe_timeout_ms < 1 ||
    p.probe_timeout_ms > U32_MAX ||
    p.probe_timeout_ms >= p.probe_interval_ms ||
    p.confirm_timeout_ms < 1 ||
    p.confirm_timeout_ms > U32_MAX ||
    p.health_lease_ms < Math.floor((p.probe_interval_ms * (100 + t.probe_jitter_percent)) / 100) + p.probe_timeout_ms ||
    p.health_lease_ms > U32_MAX ||
    p.min_healthy_workers < 1 ||
    p.min_healthy_workers > U32_MAX ||
    p.max_idle_ready_workers < p.min_healthy_workers ||
    p.max_idle_ready_workers > U32_MAX ||
    p.max_parallel_dials_per_pair < 1 ||
    p.max_parallel_dials_per_pair > U32_MAX ||
    p.dial_ready_timeout_ms < 1 ||
    p.dial_ready_timeout_ms > U32_MAX ||
    p.reconnect_backoff_cap_ms < 1 ||
    p.reconnect_backoff_cap_ms > U32_MAX
  )
    return '参数超出范围，或超时、健康租约、备用连接数量不一致';
  return null;
}

export type UserTrafficKind = 'access' | 'forwarding';
export interface UserTrafficPolicy {
  base_rate_bps?: number | null;
  quota_bytes: string | null;
  exhausted_action: { kind: 'suspend' } | { kind: 'throttle'; rate_bps: number };
}
export interface UserTrafficPolicyView {
  base_rate_supported?: boolean;
  effective?: { mode: 'unlimited'; managed: boolean } | { mode: 'limited'; rate_bps: number } | { mode: 'suspended' };
  kind: UserTrafficKind;
  app_id: string | null;
  policy: UserTrafficPolicy | null;
  used_bytes: string;
  exhausted: boolean;
  service_available: boolean;
  unsupported_nodes: string[];
  pending_nodes?: string[];
}
const userTrafficPolicyPath = (tenant: string, user: string) =>
  `/users/${encodeURIComponent(tenant)}/${encodeURIComponent(user)}/traffic-policy`;
export const fetchUserTrafficPolicies = async (tenant: string, user: string): Promise<UserTrafficPolicyView[]> => {
  const value = await api<unknown>(userTrafficPolicyPath(tenant, user));
  if (
    !Array.isArray(value) ||
    !value.every(
      row =>
        row &&
        ((row.kind === 'access' && typeof row.app_id === 'string' && row.app_id.length > 0) ||
          (row.kind === 'forwarding' && row.app_id === null)) &&
        Array.isArray(row.unsupported_nodes),
    )
  ) {
    throw new Error('用户额度响应无效');
  }
  // Older Consoles may still include the retired forwarding policy during a rolling upgrade.
  return value.filter(row => row.kind === 'access');
};
export const saveUserTrafficPolicy = (
  tenant: string,
  user: string,
  view: Pick<UserTrafficPolicyView, 'kind' | 'app_id' | 'base_rate_supported'>,
  policy: UserTrafficPolicy,
) => {
  if (view.kind !== 'access' || !view.app_id) throw new Error('接入额度必须指定 app');
  if (policy.base_rate_bps != null && view.base_rate_supported !== true)
    throw new Error('请先升级 Console，以支持常态限速');
  const path = `${userTrafficPolicyPath(tenant, user)}/access/${encodeURIComponent(view.app_id)}`;
  return api<UserTrafficPolicyView[]>(path, '', { method: 'PUT', body: JSON.stringify(policy) }).then(data => {
    if (policy.base_rate_bps != null) {
      const saved = data.find(row => row.kind === 'access' && row.app_id === view.app_id);
      if (saved?.base_rate_supported !== true || saved.policy?.base_rate_bps !== policy.base_rate_bps)
        throw new Error('Console 未确认常态限速，请升级后重新保存');
    }
    return data;
  });
};

export interface SourceAccessNode {
  node_id: string;
  phase: 'pending' | 'applied' | 'unsupported' | 'error';
  error?: string | null;
}
export interface SourceAccessView {
  revision: number;
  ips: string[];
  nodes: SourceAccessNode[];
  /** Read-only user denials for this node's active or quota-suspended grants. Older Consoles omit this. */
  user_bans?: { tenant_id: string; user_id: string; ips: string[] }[];
  /** Local GeoIP for the listed addresses, as on presence. Older Consoles omit both. */
  source_countries?: SourceCountry[];
  source_operators?: SourceOperator[];
}
export type SourceAccessScope = { nodeId: string } | { tenantId: string; userId: string };
export const sourceAccessPath = (scope: SourceAccessScope) =>
  'nodeId' in scope
    ? `/nodes/${encodeURIComponent(scope.nodeId)}/source-access`
    : `/users/${encodeURIComponent(scope.tenantId)}/${encodeURIComponent(scope.userId)}/source-access`;
export const fetchSourceAccess = async (scope: SourceAccessScope) => {
  const view = await api<SourceAccessView>(sourceAccessPath(scope));
  if (
    !view ||
    !Number.isSafeInteger(view.revision) ||
    !Array.isArray(view.ips) ||
    !Array.isArray(view.nodes) ||
    (view.user_bans !== undefined &&
      (!Array.isArray(view.user_bans) ||
        view.user_bans.some(
          user =>
            !user ||
            typeof user.tenant_id !== 'string' ||
            typeof user.user_id !== 'string' ||
            !Array.isArray(user.ips) ||
            user.ips.some(ip => typeof ip !== 'string'),
        )))
  ) {
    throw new Error('来源封禁响应无效，请确认 Console 已升级');
  }
  return view;
};
export const saveSourceAccess = (scope: SourceAccessScope, revision: number, ips: string[]) =>
  api<SourceAccessView>(sourceAccessPath(scope), '', { method: 'PUT', body: JSON.stringify({ revision, ips }) });

// On-demand machine egress diagnostics. Service identities follow brocade-deployment/unlock_probe.
export type UnlockIpFamily = 'v4' | 'v6';
export type UnlockProbeSelection = UnlockIpFamily | 'auto';
export const UNLOCK_AUTOMATIC_CHAIN_PROTOCOL_VERSION = 52;
export const UNLOCK_EXTENDED_SERVICES_PROTOCOL_VERSION = 53;
export const UNLOCK_REDUCED_SERVICES_PROTOCOL_VERSION = 54;
export const UNLOCK_DUAL_STACK_PROTOCOL_VERSION = 50;
export const UNLOCK_PROBE_PROTOCOL_VERSION = 46;
export const CHAIN_UNLOCK_PROBE_PROTOCOL_VERSION = 47;
export const YOUTUBE_UNLOCK_DETAILS_PROTOCOL_VERSION = 49;
export const UNLOCK_PROBE_INTERVAL_SECS = 14_400;
export type UnlockService =
  | 'chatgpt'
  | 'claude'
  | 'gemini'
  | 'netflix'
  | 'disney_plus'
  | 'youtube_premium'
  | 'tiktok'
  | 'prime_video'
  | 'reddit'
  | 'spotify'
  | 'hbo_max'
  | 'dazn'
  | 'bbc_iplayer'
  | 'crunchyroll'
  | 'paramount_plus';
export interface UnlockResult {
  service: UnlockService;
  status: 'available' | 'unsupported_region' | 'restricted' | 'partial' | 'failed' | 'skipped';
  code:
    | 'web_available'
    | 'region_unsupported'
    | 'access_denied'
    | 'originals_only'
    | 'web_only'
    | 'app_only'
    | 'timeout'
    | 'network_error'
    | 'no_ipv6_dns'
    | 'no_ipv4_dns'
    | 'no_ipv6_egress'
    | 'unrecognized_response';
  region: string | null;
  client_dns?: boolean;
  youtube?: YoutubeDiagnostics | null;
  dns_path?: UnlockDnsPath | null;
  dns_parts?: UnlockDnsPartPath[];
  connection_requests?: Partial<Record<UnlockPart, number>>;
  connection_observations?: UnlockConnectionObservation[];
}
export type UnlockPart = 'service' | 'webpage' | 'premium' | 'cdn';
export interface UnlockDnsPartPath {
  part: UnlockPart;
  kind: 'direct' | 'fallback' | 'partial' | 'unknown';
  paths: UnlockDnsPath[];
  exits: string[];
  connection_evidence?: Record<string, UnlockConnectionEvidence>;
}
export type UnlockConnectionEvidence =
  'verified' | 'dns_incomplete' | 'trace_incomplete' | 'exit_mismatch' | 'profile_mismatch';
export interface UnlockConnectionObservation {
  part: UnlockPart;
  version: number;
  id: string;
  domain: string;
  exit: string;
  outbound: string;
  profile: string;
  normal_strategy: string;
  /** Connected peer family on success; attempted destination family on failure. */
  family?: UnlockIpFamily;
  connected: boolean;
  complete: boolean;
  error?: string;
  lookups: {
    version: number;
    domain: string;
    strategy: string;
    complete: boolean;
    steps: {
      tag: string;
      scoped: boolean;
      outcome: 'answer' | 'empty' | 'error';
      other: boolean;
      winner?: number;
      members?: UnlockDnsMember[];
    }[];
  }[];
}
export interface UnlockDnsMember {
  index: number;
  outcome: 'answer' | 'empty' | 'error';
  other: boolean;
  attempts: number;
  elapsed_ms: number;
  rcode?: number;
  cache?: '' | 'hit' | 'stale' | 'miss';
}
export interface UnlockDnsRule {
  selector: DestMatch;
  resolution: EgressDnsResolution;
  selected_member?: number | null;
  members?: UnlockDnsMember[];
}
export interface UnlockDnsPath {
  exit: string;
  normal_family: UnlockIpFamily | null;
  fallback: 'stop' | 'machine';
  rules: UnlockDnsRule[];
  answer_from?: 'machine' | 'policy' | 'mixed';
  reason?: 'no_address' | 'resolver_error';
}
export interface YoutubePageResult {
  status: UnlockResult['status'];
  code: UnlockResult['code'];
  http_status: number | null;
  page_region: string | null;
  topbar_region: string | null;
  privacy_region: string | null;
}
export interface YoutubeCdnResult {
  http_status: number | null;
  node: string | null;
  airport: string | null;
  country: string | null;
  error: UnlockResult['code'] | null;
  elapsed_ms: number;
}
export interface YoutubeDiagnostics {
  webpage: YoutubePageResult;
  premium: YoutubePageResult;
  cdn: YoutubeCdnResult;
}
export interface NodeUnlockProbe {
  automatic?: boolean;
  family?: UnlockIpFamily | null;
  id: string;
  node_id: string;
  state: 'queued' | 'running' | 'complete' | 'expired' | 'obsolete';
  created_at: number;
  completed_at: number | null;
  results: UnlockResult[];
  next_run_at?: number;
  retry_at?: number | null;
  trigger?: 'manual' | 'scheduled';
  app_id?: string | null;
  chain_id?: string | null;
  protocol?: string | null;
  configuration_revision?: number | null;
  path_error?: 'client_unavailable' | 'configuration_changed' | 'family_unavailable' | null;
  previous_results?: UnlockResult[];
  previous_completed_at?: number | null;
}
const unlockFamilyQuery = (family?: UnlockIpFamily) => (family ? `?family=${family}` : '');
function validateUnlockFamily<T extends NodeUnlockProbe | null>(view: T, family?: UnlockIpFamily, strict = false): T {
  if (view && family && ((view.family != null && view.family !== family) || (strict && view.family !== family))) {
    throw new Error('解锁检测响应的地址族不一致，请重新读取或升级 Console');
  }
  return view;
}

export const fetchNodeUnlockProbe = (node: string, family?: UnlockIpFamily) =>
  api<NodeUnlockProbe | null>(`/nodes/${encodeURIComponent(node)}/unlock-probe${unlockFamilyQuery(family)}`).then(
    view => validateUnlockFamily(view, family),
  );
export const startNodeUnlockProbe = (node: string, family?: UnlockIpFamily) =>
  post<NodeUnlockProbe>(`/nodes/${encodeURIComponent(node)}/unlock-probe${unlockFamilyQuery(family)}`, {}).then(view =>
    validateUnlockFamily(view, family, true),
  );

const chainUnlockPath = (app: string, chain: string) =>
  `/apps/${encodeURIComponent(app)}/chains/${encodeURIComponent(chain)}/unlock-probe`;
function chainUnlockQuery(selection?: UnlockProbeSelection) {
  return selection === 'auto' ? '?automatic=true' : unlockFamilyQuery(selection);
}
function validateChainSelection<T extends NodeUnlockProbe | null>(
  view: T,
  selection?: UnlockProbeSelection,
  strict = false,
): T {
  if (selection === 'auto') {
    if (view && (!view.automatic || view.family != null)) throw new Error('自动检测响应的模式不一致，请重新读取');
    return view;
  }
  return validateUnlockFamily(view, selection, strict);
}
export const fetchChainUnlockProbe = (app: string, chain: string, selection?: UnlockProbeSelection) =>
  api<NodeUnlockProbe | null>(chainUnlockPath(app, chain) + chainUnlockQuery(selection)).then(view =>
    validateChainSelection(view, selection),
  );
export const startChainUnlockProbe = (app: string, chain: string, selection?: UnlockProbeSelection) =>
  post<NodeUnlockProbe>(chainUnlockPath(app, chain) + chainUnlockQuery(selection), {}).then(view =>
    validateChainSelection(view, selection, true),
  );

export interface UnlockProbeCapabilities {
  family_mode?: 'split' | 'automatic';
  automatic_ready?: boolean;
  ipv6_available: boolean | null;
  ipv6_reason: string | null;
  detection_mode?: 'manual' | 'scheduled';
  interval_hours?: number;
  next_run_at?: number | null;
}
export const fetchNodeUnlockCapabilities = (node: string) =>
  api<UnlockProbeCapabilities>(`/nodes/${encodeURIComponent(node)}/unlock-probe/capabilities`);
export const fetchChainUnlockCapabilities = (app: string, chain: string) =>
  api<UnlockProbeCapabilities>(chainUnlockPath(app, chain) + '/capabilities');

export interface ChainUnlockProbeItem {
  app_id: string;
  chain_id: string;
  capabilities: UnlockProbeCapabilities;
  probes: Record<UnlockProbeSelection, NodeUnlockProbe | null>;
}
export interface ChainUnlockProbePage {
  chains: ChainUnlockProbeItem[];
  next_cursor: string | null;
}
/** Fetch one bounded page; the list controls pagination and never issues per-chain requests. */
export async function fetchChainUnlockProbes(after?: string, signal?: AbortSignal) {
  const query = new URLSearchParams({ limit: '100' });
  if (after) query.set('after', after);
  const page = await api<ChainUnlockProbePage>(`/chains/unlock-probes?${query}`, '', { signal });
  if (page.next_cursor !== null && (page.chains.length === 0 || (after && page.next_cursor <= after))) {
    throw new Error('解锁摘要分页没有前进，请重新读取');
  }
  for (const item of page.chains) {
    for (const selection of ['v4', 'v6', 'auto'] as const) {
      const probe = item.probes[selection];
      validateChainSelection(probe, selection, true);
      if (probe && (probe.app_id !== item.app_id || probe.chain_id !== item.chain_id)) {
        throw new Error('解锁摘要的线路不一致，请重新读取');
      }
    }
  }
  return page;
}

// User-scoped Sub-Store connector. Secret inputs are write-only; tasks live on the server.
export interface SubStoreConfig {
  version: number;
  host: string;
  title: string;
  auth: boolean;
  login: string;
  has_password: boolean;
  auto: boolean;
  registered: boolean;
  verified: boolean;
  last_confirmed: string | null;
  next_check: string | null;
  source_version: number | null;
}
export interface SubStoreWrite {
  version: number;
  endpoint?: string;
  title: string;
  auth: boolean;
  login: string;
  password?: string;
  auto: boolean;
}
export interface SubStoreEvent {
  name: string;
  checkpoint: number;
  state: string;
  ms: number | null;
  http: number | null;
  detail: string | null;
}
export interface SubStoreAttempt {
  number: number;
  status: string;
  events: SubStoreEvent[];
}
export interface SubStoreRun {
  id: number;
  kind: 'sync' | 'verify' | 'inspect' | 'cleanup';
  status: string;
  trigger: string;
  actor: string;
  config_version: number;
  source_version: number | null;
  started_at: string;
  ended_at: string | null;
  duration_ms: number | null;
  parent: number | null;
  attempts: SubStoreAttempt[];
  error: string | null;
  output_count: number | null;
}
export interface SubStoreView {
  writable: boolean;
  version: number;
  config: SubStoreConfig | null;
  inactive: boolean;
  active: SubStoreRun | null;
  latest: SubStoreRun | null;
}
export interface SubStoreRunPage {
  runs: SubStoreRun[];
  next: number | null;
}
const subStorePath = (tenant: string, user: string) =>
  `/users/${encodeURIComponent(tenant)}/${encodeURIComponent(user)}/subscription-connectors/sub-store`;
export const fetchSubStore = (tenant: string, user: string, signal?: AbortSignal) =>
  api<SubStoreView>(subStorePath(tenant, user), '', { signal });
export const saveSubStore = (tenant: string, user: string, body: SubStoreWrite) =>
  req<SubStoreView>(subStorePath(tenant, user), { method: 'PUT', body: JSON.stringify(body) });
export const removeSubStore = (tenant: string, user: string) =>
  req<SubStoreView>(subStorePath(tenant, user), { method: 'DELETE' });
export const testSubStore = (tenant: string, user: string, body: SubStoreWrite) =>
  req<{ ok: boolean }>(`${subStorePath(tenant, user)}/test`, { method: 'POST', body: JSON.stringify(body) });
export const startSubStore = (tenant: string, user: string, kind: 'sync' | 'verify' | 'cleanup', parent?: number) =>
  req<{ id: number }>(`${subStorePath(tenant, user)}/${parent ? `runs/${parent}/retry` : kind}`, {
    method: 'POST',
    body: '{}',
  });
export type SubStoreRunScope = 'all' | 'errors' | 'ignored';
export const fetchSubStoreRuns = (
  tenant: string,
  user: string,
  before?: number,
  scope: SubStoreRunScope = 'all',
  signal?: AbortSignal,
) =>
  api<SubStoreRunPage>(`${subStorePath(tenant, user)}/runs?scope=${scope}${before ? `&before=${before}` : ''}`, '', {
    signal,
  });
export const fetchSubStoreRun = (tenant: string, user: string, id: number, signal?: AbortSignal) =>
  api<SubStoreRun>(`${subStorePath(tenant, user)}/runs/${id}`, '', { signal });
export const cancelSubStoreRun = (tenant: string, user: string, id: number) =>
  req<SubStoreRun>(`${subStorePath(tenant, user)}/runs/${id}`, { method: 'DELETE' });

export interface ClashRulesView {
  version: number;
  rules: import('./clash-rules').Rules;
  catalog: import('./clash-rules').RoutingCatalog;
  writable: boolean;
}
const clashRulesPath = (tenant: string, user: string) =>
  `/users/${encodeURIComponent(tenant)}/${encodeURIComponent(user)}/clash-rules`;
export const fetchClashRules = (tenant: string, user: string, signal?: AbortSignal) =>
  api<ClashRulesView>(clashRulesPath(tenant, user), '', { signal });
export const saveClashRules = (tenant: string, user: string, version: number, rules: ClashRulesView['rules']) =>
  api<ClashRulesView>(clashRulesPath(tenant, user), '', { method: 'PUT', body: JSON.stringify({ version, rules }) });
export const previewClashRules = (tenant: string, user: string, rules: ClashRulesView['rules'], signal?: AbortSignal) =>
  api<{ yaml: string }>(`${clashRulesPath(tenant, user)}/preview`, '', {
    method: 'POST',
    body: JSON.stringify(rules),
    signal,
  });

export interface ClashRuleHit {
  layer: 'custom' | 'module' | 'final';
  id: string;
  target: import('./clash-rules').Target;
  via: string;
}
export const probeClashRules = (
  tenant: string,
  user: string,
  rules: ClashRulesView['rules'],
  kind: 'domain' | 'ip' | 'process',
  value: string,
) =>
  api<ClashRuleHit>(`${clashRulesPath(tenant, user)}/probe`, '', {
    method: 'POST',
    body: JSON.stringify({ rules, kind, value }),
  });
