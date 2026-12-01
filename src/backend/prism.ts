import type {
  PluginContext,
  PluginHostSummary,
} from "@termix-ssh/plugin-sdk/backend";
import type {
  NutanixCluster,
  NutanixConfig,
  NutanixHost,
  NutanixNodeVmOverview,
  NutanixStatusResponse,
  NutanixStorageContainer,
  NutanixSummary,
  NutanixVm,
  NutanixVmTelemetry,
} from "./types.js";

const CACHE_TTL_MS = 15_000;
const REQUEST_TIMEOUT_MS = 15_000;
export const VALID_VM_UUID_RE = /^[a-zA-Z0-9-]{1,64}$/;
const ERROR_BODY_LOG_CHARS = 500;

const VM_GROUP_ATTRIBUTES = [
  "hypervisor_cpu_usage_ppm",
  "hypervisor.cpu_ready_time_ppm",
  "memory_usage_ppm",
  "guest.memory_usage_ppm",
  "controller_num_iops",
  "controller_io_bandwidth_kBps",
  "controller_avg_io_latency_usecs",
  "controller_user_bytes",
  "hypervisor_num_received_bytes",
  "hypervisor_num_transmitted_bytes",
];

// Prism data only. Links to Termix hosts depend on who asks (ctx.hosts lists the actor's hosts),
// so they are added per request and never cached or shared between users.
interface PrismSnapshot {
  fetchedAt: string;
  clusters: NutanixCluster[];
  hosts: Array<Omit<NutanixHost, "vmOverview">>;
  containers: NutanixStorageContainer[];
  vms: NutanixVm[];
  singleHostFallback: boolean;
  summary: NutanixSummary;
}

interface CacheEntry {
  key: string;
  expiresAt: number;
  data: PrismSnapshot;
}

let cachedStatus: CacheEntry | null = null;

export function clearInventoryCache(): void {
  cachedStatus = null;
}

export function normalizeBaseUrl(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw.trim().replace(/\/+$/, "");
}

export async function readConfig(ctx: PluginContext): Promise<NutanixConfig> {
  const [prismUrl, peUrl, username, password, allowInsecureTls, defaultFolder] =
    await Promise.all([
      ctx.settings.get<string>("prismUrl"),
      ctx.settings.get<string>("peUrl"),
      ctx.settings.get<string>("username"),
      ctx.settings.get<string>("password"),
      ctx.settings.get<boolean>("allowInsecureTls"),
      ctx.settings.get<string>("defaultFolder"),
    ]);

  return {
    prismUrl: normalizeBaseUrl(prismUrl),
    peUrl: normalizeBaseUrl(peUrl),
    username: typeof username === "string" ? username.trim() : "",
    password: typeof password === "string" ? password : "",
    allowInsecureTls: Boolean(allowInsecureTls),
    defaultFolder:
      typeof defaultFolder === "string" && defaultFolder.trim()
        ? defaultFolder.trim()
        : "Nutanix VMs",
  };
}

export function isConfigured(config: NutanixConfig): boolean {
  return Boolean(config.prismUrl && config.username && config.password);
}

function emptySummary(): NutanixSummary {
  return {
    clusterCount: 0,
    hostCount: 0,
    containerCount: 0,
    vmCount: 0,
    runningVms: 0,
    stoppedVms: 0,
    totalCpuCores: 0,
    cpuUsagePct: null,
    totalMemoryBytes: 0,
    usedMemoryBytes: 0,
    totalStorageBytes: 0,
    usedStorageBytes: 0,
  };
}

export function emptyStatus(config: NutanixConfig): NutanixStatusResponse {
  return {
    configured: false,
    prismUrl: config.prismUrl,
    peUrl: config.peUrl,
    fetchedAt: new Date().toISOString(),
    summary: emptySummary(),
    clusters: [],
    hosts: [],
    containers: [],
    vms: [],
  };
}

export async function prismRequest<T = Record<string, unknown>>(
  ctx: PluginContext,
  baseUrl: string,
  config: NutanixConfig,
  method: string,
  pathname: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new Error(`Invalid Nutanix endpoint URL: ${baseUrl}`);
  }

  // Basic auth over plain HTTP would send the Prism password in clear text.
  if (parsed.protocol !== "https:") {
    throw new Error(
      `Nutanix endpoint must use https:// (got ${parsed.protocol.replace(":", "")})`,
    );
  }

  const credentials = Buffer.from(
    `${config.username}:${config.password}`,
  ).toString("base64");

  const headers: Record<string, string> = {
    Authorization: `Basic ${credentials}`,
    Accept: "application/json",
  };
  let encodedBody: string | undefined;
  if (body !== undefined) {
    encodedBody = JSON.stringify(body);
    headers["Content-Type"] = "application/json";
  }

  if (signal?.aborted) {
    throw new Error("Request aborted");
  }

  const response = await ctx.fetch(`${baseUrl}${pathname}`, {
    method,
    headers,
    body: encodedBody,
    timeoutMs: REQUEST_TIMEOUT_MS,
    allowPrivateHosts: [parsed.hostname],
    ...(config.allowInsecureTls ? { tls: { rejectUnauthorized: false } } : {}),
  });

  if (signal?.aborted) {
    throw new Error("Request aborted");
  }

  if (!response.ok) {
    // The body can hold Prism internals; keep it in the server log, not in the reply to the user.
    const errText = await response.text().catch(() => "");
    if (errText) {
      ctx.log.warn(
        `Nutanix API ${method} ${pathname} HTTP ${response.status}: ${errText.slice(0, ERROR_BODY_LOG_CHARS)}`,
      );
    }
    throw new Error(
      `Nutanix API ${method} ${pathname} failed with HTTP ${response.status}`,
    );
  }

  const rawText = await response.text();
  if (!rawText) return {} as T;
  try {
    return JSON.parse(rawText) as T;
  } catch {
    throw new Error(`Nutanix API ${method} ${pathname} returned invalid JSON`);
  }
}

function toNumber(value: unknown, fallback = 0): number {
  const num = Number(value);
  return Number.isFinite(num) ? num : fallback;
}

function toNullableMetric(value: unknown): number | null {
  if (value === undefined || value === null || value === "") return null;
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return null;
  return num;
}

function ppmToPct(value: unknown): number | null {
  const num = toNullableMetric(value);
  if (num === null) return null;
  return Math.round((num / 10_000) * 10) / 10;
}

function toString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type PrismEntity = Record<string, any>;

function asArray<T = PrismEntity>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

function parseGroupStatsByUuid(
  groupsResponse: PrismEntity | null | undefined,
): Map<string, Record<string, string>> {
  const result = new Map<string, Record<string, string>>();
  const groupResults = asArray<PrismEntity>(groupsResponse?.group_results);
  for (const group of groupResults) {
    for (const entity of asArray<PrismEntity>(group.entity_results)) {
      const uuid = toString(entity.entity_id);
      if (!uuid) continue;
      const metrics: Record<string, string> = {};
      for (const item of asArray<PrismEntity>(entity.data)) {
        const key = toString(item.name);
        const val = item.values?.[0]?.values?.[0];
        if (key && val !== undefined && val !== null) {
          metrics[key] = String(val);
        }
      }
      result.set(uuid, metrics);
    }
  }
  return result;
}

function computeVmDiskCapacity(res: PrismEntity, peVm?: PrismEntity): number {
  let bytes = 0;
  for (const disk of asArray<PrismEntity>(res.disk_list)) {
    const devType = toString(disk.device_properties?.device_type).toUpperCase();
    if (devType && devType !== "DISK") continue;
    const diskBytes = toNumber(disk.disk_size_bytes);
    if (diskBytes > 0) {
      bytes += diskBytes;
    } else {
      const diskMib = toNumber(disk.disk_size_mib);
      if (diskMib > 0) bytes += diskMib * 1024 * 1024;
    }
  }
  if (bytes > 0) return bytes;
  return toNumber(peVm?.diskCapacityInBytes);
}

function buildVmTelemetry(
  powerState: string,
  memoryMb: number,
  res: PrismEntity,
  pcStats: Record<string, string> | undefined,
  peVm: PrismEntity | undefined,
): NutanixVmTelemetry {
  const peStats = (peVm?.stats ?? {}) as Record<string, unknown>;
  const readMetric = (key: string) => pcStats?.[key] ?? peStats[key];
  const diskCapacityBytes = computeVmDiskCapacity(res, peVm);
  const diskUsedBytes = toNullableMetric(readMetric("controller_user_bytes"));
  const diskUsagePct =
    diskCapacityBytes > 0 && diskUsedBytes !== null
      ? Math.min(
          100,
          Math.round((diskUsedBytes / diskCapacityBytes) * 1000) / 10,
        )
      : null;

  if (powerState === "OFF") {
    return {
      cpuUsagePct: 0,
      cpuReadyPct: 0,
      memoryUsagePct: 0,
      hostMemoryUsagePct: 0,
      guestMemoryUsagePct: 0,
      memoryUsedMb: 0,
      diskCapacityBytes,
      diskUsedBytes,
      diskUsagePct,
      iops: 0,
      ioBandwidthKbps: 0,
      ioLatencyUs: null,
      rxBytes: null,
      txBytes: null,
    };
  }

  const cpuUsagePct = ppmToPct(readMetric("hypervisor_cpu_usage_ppm"));
  const cpuReadyPct = ppmToPct(readMetric("hypervisor.cpu_ready_time_ppm"));
  const hostMemoryUsagePct = ppmToPct(readMetric("memory_usage_ppm"));
  const guestMemoryUsagePct = ppmToPct(readMetric("guest.memory_usage_ppm"));
  const memoryUsagePct = guestMemoryUsagePct ?? hostMemoryUsagePct;
  const memoryUsedMb =
    memoryUsagePct !== null && memoryMb > 0
      ? Math.round((memoryMb * memoryUsagePct) / 100)
      : null;

  return {
    cpuUsagePct,
    cpuReadyPct,
    memoryUsagePct,
    hostMemoryUsagePct,
    guestMemoryUsagePct,
    memoryUsedMb,
    diskCapacityBytes,
    diskUsedBytes,
    diskUsagePct,
    iops: toNullableMetric(readMetric("controller_num_iops")),
    ioBandwidthKbps: toNullableMetric(
      readMetric("controller_io_bandwidth_kBps"),
    ),
    ioLatencyUs: toNullableMetric(
      readMetric("controller_avg_io_latency_usecs"),
    ),
    rxBytes: toNullableMetric(readMetric("hypervisor_num_received_bytes")),
    txBytes: toNullableMetric(readMetric("hypervisor_num_transmitted_bytes")),
  };
}

function matchTermixHost(
  vmName: string,
  ipList: string[],
  hostsByIp: Map<string, PluginHostSummary>,
  hostsByName: Map<string, PluginHostSummary>,
): PluginHostSummary | undefined {
  for (const ip of ipList) {
    const match = hostsByIp.get(ip);
    if (match) return match;
  }
  return hostsByName.get(vmName.toLowerCase());
}

function buildNodeVmOverview(
  host: {
    uuid: string;
    name: string;
    hypervisorAddress: string;
    numVms: number;
  },
  vms: NutanixVm[],
  singleHostFallback: boolean,
): NutanixNodeVmOverview {
  const matched = vms.filter((vm) => {
    if (vm.hostUuid && host.uuid && vm.hostUuid === host.uuid) return true;
    if (
      host.hypervisorAddress &&
      vm.hostName &&
      vm.hostName === host.hypervisorAddress
    ) {
      return true;
    }
    if (vm.hostName && host.name && vm.hostName === host.name) return true;
    if (singleHostFallback && !vm.hostUuid && !vm.hostName) return true;
    return false;
  });

  const sorted = [...matched].sort((a, b) => {
    if (a.powerState === "ON" && b.powerState !== "ON") return -1;
    if (a.powerState !== "ON" && b.powerState === "ON") return 1;
    return a.name.localeCompare(b.name);
  });

  let running = 0;
  let linkedToTermix = 0;
  let allocatedVcpus = 0;
  let allocatedMemoryMb = 0;
  for (const vm of sorted) {
    if (vm.powerState === "ON") running += 1;
    if (vm.linkedHostId !== null) linkedToTermix += 1;
    allocatedVcpus += vm.numVcpus;
    allocatedMemoryMb += vm.memoryMb;
  }

  const total = sorted.length > 0 ? sorted.length : host.numVms;
  return {
    total,
    running,
    stopped: Math.max(0, total - running),
    linkedToTermix,
    allocatedVcpus,
    allocatedMemoryMb,
    vms: sorted.map((vm) => ({
      uuid: vm.uuid,
      name: vm.name,
      powerState: vm.powerState,
      numVcpus: vm.numVcpus,
      memoryMb: vm.memoryMb,
      primaryIp: vm.primaryIp,
      linkedHostId: vm.linkedHostId,
      telemetry: vm.telemetry,
    })),
  };
}

export async function collectInventory(
  ctx: PluginContext,
  options?: { force?: boolean; signal?: AbortSignal },
): Promise<NutanixStatusResponse> {
  const config = await readConfig(ctx);
  if (!isConfigured(config)) {
    return emptyStatus(config);
  }

  const cacheKey = `${config.prismUrl}|${config.peUrl}|${config.username}`;
  let snapshot: PrismSnapshot;
  if (
    !options?.force &&
    cachedStatus &&
    cachedStatus.key === cacheKey &&
    cachedStatus.expiresAt > Date.now()
  ) {
    snapshot = cachedStatus.data;
  } else {
    snapshot = await fetchPrismSnapshot(ctx, config, options?.signal);
    cachedStatus = {
      key: cacheKey,
      expiresAt: Date.now() + CACHE_TTL_MS,
      data: snapshot,
    };
  }

  const termixHosts = await ctx.hosts
    .list()
    .catch(() => [] as PluginHostSummary[]);
  return linkSnapshot(config, snapshot, termixHosts);
}

function linkSnapshot(
  config: NutanixConfig,
  snapshot: PrismSnapshot,
  termixHosts: PluginHostSummary[],
): NutanixStatusResponse {
  const hostsByIp = new Map<string, PluginHostSummary>();
  const hostsByName = new Map<string, PluginHostSummary>();
  for (const host of termixHosts) {
    if (host.ip) hostsByIp.set(host.ip.trim(), host);
    if (host.name) hostsByName.set(host.name.trim().toLowerCase(), host);
  }

  const vms: NutanixVm[] = snapshot.vms.map((vm) => {
    const linked = matchTermixHost(vm.name, vm.ipList, hostsByIp, hostsByName);
    return {
      ...vm,
      linkedHostId: linked ? linked.id : null,
      linkedHostName: linked ? linked.name : null,
    };
  });

  const hosts: NutanixHost[] = snapshot.hosts.map((host) => ({
    ...host,
    vmOverview: buildNodeVmOverview(
      {
        uuid: host.uuid,
        name: host.name,
        hypervisorAddress: host.hypervisorAddress,
        numVms: host.numVms,
      },
      vms,
      snapshot.singleHostFallback,
    ),
  }));

  return {
    configured: true,
    prismUrl: config.prismUrl,
    peUrl: config.peUrl,
    fetchedAt: snapshot.fetchedAt,
    summary: snapshot.summary,
    clusters: snapshot.clusters,
    hosts,
    containers: snapshot.containers,
    vms,
  };
}

async function fetchPrismSnapshot(
  ctx: PluginContext,
  config: NutanixConfig,
  signal?: AbortSignal,
): Promise<PrismSnapshot> {
  const options = { signal };

  const v3ListBody = (length: number) => ({
    kind: undefined,
    length,
  });

  const groupsBody = {
    entity_type: "vm",
    group_member_count: 500,
    group_member_attributes: VM_GROUP_ATTRIBUTES.map((attribute) => ({
      attribute,
    })),
  };

  const [clustersRes, hostsRes, vmsRes, vmGroupsRes] = await Promise.all([
    prismRequest<{ entities?: PrismEntity[] }>(
      ctx,
      config.prismUrl,
      config,
      "POST",
      "/api/nutanix/v3/clusters/list",
      v3ListBody(100),
      options?.signal,
    ),
    prismRequest<{ entities?: PrismEntity[] }>(
      ctx,
      config.prismUrl,
      config,
      "POST",
      "/api/nutanix/v3/hosts/list",
      v3ListBody(200),
      options?.signal,
    ),
    prismRequest<{ entities?: PrismEntity[] }>(
      ctx,
      config.prismUrl,
      config,
      "POST",
      "/api/nutanix/v3/vms/list",
      v3ListBody(500),
      options?.signal,
    ),
    prismRequest<PrismEntity>(
      ctx,
      config.prismUrl,
      config,
      "POST",
      "/api/nutanix/v3/groups",
      groupsBody,
      options?.signal,
    ).catch(() => null),
  ]);

  let peHostsRaw: PrismEntity[] = [];
  let peContainersRaw: PrismEntity[] = [];
  let peVmsRaw: PrismEntity[] = [];
  if (config.peUrl) {
    const [peHostsResult, peContainersResult, peVmsResult] =
      await Promise.allSettled([
        prismRequest<{ entities?: PrismEntity[] }>(
          ctx,
          config.peUrl,
          config,
          "GET",
          "/PrismGateway/services/rest/v2.0/hosts/",
          undefined,
          options?.signal,
        ),
        prismRequest<{ entities?: PrismEntity[] }>(
          ctx,
          config.peUrl,
          config,
          "GET",
          "/PrismGateway/services/rest/v2.0/storage_containers/",
          undefined,
          options?.signal,
        ),
        prismRequest<{ entities?: PrismEntity[] }>(
          ctx,
          config.peUrl,
          config,
          "GET",
          "/PrismGateway/services/rest/v1/vms/",
          undefined,
          options?.signal,
        ),
      ]);
    if (peHostsResult.status === "fulfilled") {
      peHostsRaw = asArray(peHostsResult.value.entities);
    }
    if (peContainersResult.status === "fulfilled") {
      peContainersRaw = asArray(peContainersResult.value.entities);
    }
    if (peVmsResult.status === "fulfilled") {
      peVmsRaw = asArray(peVmsResult.value.entities);
    }
  }

  const vmGroupStatsByUuid = parseGroupStatsByUuid(vmGroupsRes);
  const peVmByUuid = new Map<string, PrismEntity>();
  for (const peVm of peVmsRaw) {
    const uuid = toString(peVm.uuid);
    if (uuid) peVmByUuid.set(uuid, peVm);
  }

  const clusterNameByUuid = new Map<string, string>();
  const clusters: NutanixCluster[] = asArray<PrismEntity>(clustersRes.entities)
    .filter((entity) => {
      const services = asArray<string>(
        entity.status?.resources?.config?.service_list ??
          entity.spec?.resources?.config?.service_list,
      );
      return !services.includes("PRISM_CENTRAL");
    })
    .map((entity) => {
      const uuid = toString(entity.metadata?.uuid);
      const name = toString(
        entity.status?.name ?? entity.spec?.name,
        uuid || "Cluster",
      );
      if (uuid) clusterNameByUuid.set(uuid, name);
      const res = entity.status?.resources ?? entity.spec?.resources ?? {};
      const network = res.network ?? {};
      const nodes = asArray(res.nodes?.hypervisor_server_list);
      const services = asArray<string>(res.config?.service_list);
      return {
        uuid,
        name,
        aosVersion: toString(res.config?.software_map?.NOS?.version, "unknown"),
        externalIp: toString(network.external_ip),
        nodeCount: nodes.length,
        services,
      };
    });

  let runningVms = 0;
  let stoppedVms = 0;

  const vms: NutanixVm[] = asArray<PrismEntity>(vmsRes.entities).map(
    (entity) => {
      const uuid = toString(entity.metadata?.uuid);
      const res = entity.status?.resources ?? entity.spec?.resources ?? {};
      const name = toString(entity.status?.name ?? entity.spec?.name, uuid);
      const powerState = toString(res.power_state, "UNKNOWN").toUpperCase();
      if (powerState === "ON") runningVms += 1;
      else if (powerState === "OFF") stoppedVms += 1;

      const ipList: string[] = [];
      for (const nic of asArray<PrismEntity>(res.nic_list)) {
        for (const endpoint of asArray<PrismEntity>(nic.ip_endpoint_list)) {
          const ip = toString(endpoint.ip).trim();
          if (ip && !ipList.includes(ip)) ipList.push(ip);
        }
      }

      const numSockets = toNumber(res.num_sockets, 1);
      const vcpusPerSocket = toNumber(res.num_vcpus_per_socket, 1);
      const memoryMb = toNumber(res.memory_size_mib);
      const clusterUuid = toString(
        entity.status?.cluster_reference?.uuid ??
          entity.spec?.cluster_reference?.uuid,
      );
      const telemetry = buildVmTelemetry(
        powerState,
        memoryMb,
        res,
        vmGroupStatsByUuid.get(uuid),
        peVmByUuid.get(uuid),
      );

      return {
        uuid,
        name,
        description: toString(
          entity.status?.description ?? entity.spec?.description,
        ),
        clusterName:
          toString(entity.status?.cluster_reference?.name) ||
          clusterNameByUuid.get(clusterUuid) ||
          "",
        hostUuid: toString(res.host_reference?.uuid),
        hostName: toString(res.host_reference?.name),
        powerState,
        numVcpus: Math.max(1, numSockets * vcpusPerSocket),
        memoryMb,
        ipList,
        primaryIp: ipList.find((ip) => ip.includes(".")) ?? ipList[0] ?? null,
        linkedHostId: null,
        linkedHostName: null,
        telemetry,
      };
    },
  );

  const peHostByUuid = new Map<string, PrismEntity>();
  for (const peHost of peHostsRaw) {
    const uuid = toString(peHost.uuid);
    if (uuid) peHostByUuid.set(uuid, peHost);
  }

  let totalCpuCores = 0;
  const cpuPctValues: number[] = [];
  let totalMemoryBytes = 0;
  let usedMemoryBytes = 0;
  let hostDiskTotalBytes = 0;
  let hostDiskUsedBytes = 0;

  const rawHostsList = asArray<PrismEntity>(hostsRes.entities);
  const singleHostFallback = rawHostsList.length === 1;

  const hosts: Array<Omit<NutanixHost, "vmOverview">> = rawHostsList.map(
    (entity) => {
      const uuid = toString(entity.metadata?.uuid);
      const res = entity.status?.resources ?? entity.spec?.resources ?? {};
      const peHost = peHostByUuid.get(uuid);
      const peStats = peHost?.stats ?? {};
      const peUsage = peHost?.usage_stats ?? {};
      const clusterUuid = toString(
        entity.status?.cluster_reference?.uuid ??
          entity.spec?.cluster_reference?.uuid ??
          peHost?.cluster_uuid,
      );

      const numCpuCores = toNumber(peHost?.num_cpu_cores ?? res.num_cpu_cores);
      const numCpuSockets = toNumber(
        peHost?.num_cpu_sockets ?? res.num_cpu_sockets,
      );
      const cpuCapacityHz = toNumber(
        peHost?.cpu_capacity_in_hz ?? res.cpu_capacity_hz,
      );

      const cpuUsagePct = ppmToPct(
        peStats["hypervisor_cpu_usage_ppm"] ??
          peUsage["hypervisor_cpu_usage_ppm"],
      );
      const memoryUsagePct = ppmToPct(
        peStats["hypervisor_memory_usage_ppm"] ??
          peUsage["hypervisor_memory_usage_ppm"],
      );

      const memoryBytes = toNumber(
        peHost?.memory_capacity_in_bytes ??
          toNumber(res.memory_capacity_mib) * 1024 * 1024,
      );
      const memoryUsedBytes =
        memoryUsagePct !== null && memoryBytes > 0
          ? Math.round((memoryBytes * memoryUsagePct) / 100)
          : 0;

      const diskCapacityBytes = toNumber(peUsage["storage.capacity_bytes"]);
      const diskUsedBytes = toNumber(peUsage["storage.usage_bytes"]);
      const diskFreeBytes = toNumber(
        peUsage["storage.free_bytes"],
        Math.max(0, diskCapacityBytes - diskUsedBytes),
      );
      const diskUsagePct =
        diskCapacityBytes > 0
          ? Math.round((diskUsedBytes / diskCapacityBytes) * 1000) / 10
          : null;

      totalCpuCores += numCpuCores;
      if (cpuUsagePct !== null) cpuPctValues.push(cpuUsagePct);
      totalMemoryBytes += memoryBytes;
      usedMemoryBytes += memoryUsedBytes;
      hostDiskTotalBytes += diskCapacityBytes;
      hostDiskUsedBytes += diskUsedBytes;

      const name = toString(
        entity.status?.name ?? entity.spec?.name ?? peHost?.name,
        uuid,
      );
      const hypervisorAddress = toString(
        peHost?.hypervisor_address ?? res.hypervisor?.ip,
      );
      const numVms = toNumber(peHost?.num_vms ?? res.hypervisor?.num_vms);

      return {
        uuid,
        name,
        clusterName:
          toString(entity.status?.cluster_reference?.name) ||
          clusterNameByUuid.get(clusterUuid) ||
          "",
        hypervisorAddress,
        controllerIp: toString(
          peHost?.controller_vm_backplane_ip ?? res.controller_vm?.ip,
        ),
        hypervisorVersion: toString(
          peHost?.hypervisor_full_name ??
            res.hypervisor?.hypervisor_full_name ??
            res.hypervisor?.type,
          "AHV",
        ),
        numCpuCores,
        numCpuSockets,
        cpuCapacityHz,
        memoryBytes,
        memoryUsedBytes,
        cpuUsagePct,
        memoryUsagePct,
        diskCapacityBytes,
        diskUsedBytes,
        diskFreeBytes,
        diskUsagePct,
        iops: toNumber(peStats["controller_num_iops"]),
        ioBandwidthKbps: toNumber(peStats["controller_io_bandwidth_kBps"]),
        numVms,
        serial: toString(peHost?.serial ?? res.serial_number),
        state: toString(peHost?.state ?? res.host_type, "NORMAL"),
      };
    },
  );

  let containerStorageTotalBytes = 0;
  let containerStorageUsedBytes = 0;

  const containers: NutanixStorageContainer[] = peContainersRaw.map((item) => {
    const stats = item.usage_stats ?? {};
    const capacityBytes = toNumber(
      stats["storage.user_capacity_bytes"] ?? item.max_capacity,
    );
    const usedBytes = toNumber(stats["storage.user_usage_bytes"]);
    const freeBytes = toNumber(
      stats["storage.user_free_bytes"],
      Math.max(0, capacityBytes - usedBytes),
    );
    const usagePct =
      capacityBytes > 0
        ? Math.round((usedBytes / capacityBytes) * 1000) / 10
        : null;

    containerStorageTotalBytes += capacityBytes;
    containerStorageUsedBytes += usedBytes;

    return {
      uuid: toString(item.storage_container_uuid ?? item.id),
      name: toString(item.name, "Container"),
      clusterUuid: toString(item.cluster_uuid),
      replicationFactor: toNumber(item.replication_factor, 2),
      compressionEnabled: Boolean(item.compression_enabled),
      capacityBytes,
      usedBytes,
      freeBytes,
      usagePct,
    };
  });

  const avgCpuUsagePct =
    cpuPctValues.length > 0
      ? Math.round(
          (cpuPctValues.reduce((sum, val) => sum + val, 0) /
            cpuPctValues.length) *
            10,
        ) / 10
      : null;

  const totalStorageBytes =
    hostDiskTotalBytes > 0 ? hostDiskTotalBytes : containerStorageTotalBytes;
  const usedStorageBytes =
    hostDiskTotalBytes > 0 ? hostDiskUsedBytes : containerStorageUsedBytes;

  return {
    fetchedAt: new Date().toISOString(),
    singleHostFallback,
    summary: {
      clusterCount: clusters.length,
      hostCount: hosts.length,
      containerCount: containers.length,
      vmCount: vms.length,
      runningVms,
      stoppedVms,
      totalCpuCores,
      cpuUsagePct: avgCpuUsagePct,
      totalMemoryBytes,
      usedMemoryBytes,
      totalStorageBytes,
      usedStorageBytes,
    },
    clusters,
    hosts,
    containers,
    vms,
  };
}

export async function setVmPowerState(
  ctx: PluginContext,
  uuid: string,
  state: "ON" | "OFF",
  signal?: AbortSignal,
  request?: unknown,
): Promise<{ uuid: string; name: string; state: "ON" | "OFF" }> {
  if (!VALID_VM_UUID_RE.test(uuid)) {
    throw new Error("Invalid Nutanix VM UUID");
  }
  const config = await readConfig(ctx);
  if (!isConfigured(config)) {
    throw new Error("Nutanix Prism Central is not configured");
  }

  const current = await prismRequest<PrismEntity>(
    ctx,
    config.prismUrl,
    config,
    "GET",
    `/api/nutanix/v3/vms/${encodeURIComponent(uuid)}`,
    undefined,
    signal,
  );

  const vmName = toString(current.status?.name ?? current.spec?.name, uuid);
  const nextSpec = structuredClone(current.spec ?? {});
  nextSpec.resources = {
    ...(nextSpec.resources ?? {}),
    power_state: state,
  };

  const payload = {
    api_version: current.api_version ?? "3.1",
    metadata: current.metadata ?? { kind: "vm", uuid },
    spec: nextSpec,
  };

  try {
    await prismRequest(
      ctx,
      config.prismUrl,
      config,
      "PUT",
      `/api/nutanix/v3/vms/${encodeURIComponent(uuid)}`,
      payload,
      signal,
    );
  } catch (err) {
    await ctx.audit
      .record({
        action: "nutanix.vm.power",
        resourceType: "nutanix_vm",
        resourceId: uuid,
        resourceName: vmName,
        details: JSON.stringify({ state }),
        success: false,
        request,
      })
      .catch(() => undefined);
    throw err;
  }

  clearInventoryCache();

  await ctx.audit.record({
    action: "nutanix.vm.power",
    resourceType: "nutanix_vm",
    resourceId: uuid,
    resourceName: vmName,
    details: JSON.stringify({ state }),
    success: true,
    request,
  });

  return { uuid, name: vmName, state };
}
