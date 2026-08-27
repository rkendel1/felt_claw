import { initialState, Task } from "@lit/task";
import type { ReactiveControllerHost } from "lit";
import type { SessionModelUsage } from "../../../../src/infra/session-cost-usage.types.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ProviderUsageRequestResult } from "../../lib/provider-usage-request.ts";
import { UsageRefreshPolicy } from "../usage/refresh-policy.ts";
import { loadModelProviderCost, loadModelProviderUsage, type ModelProvidersData } from "./load.ts";

type SupplementalGateway = {
  connected: boolean;
  client: GatewayBrowserClient | null;
  epoch: number;
  isCurrent: (params: { client: GatewayBrowserClient; epoch: number }) => boolean;
};

type SupplementalOptions = {
  getGateway: () => SupplementalGateway;
  getData: () => ModelProvidersData | null;
  getDataClient: () => GatewayBrowserClient | null;
  setData: (data: ModelProvidersData) => void;
  setDataClient: (client: GatewayBrowserClient | null) => void;
  refreshPolicy: UsageRefreshPolicy;
};

type ProviderUsageTaskResult = {
  client: GatewayBrowserClient;
  epoch: number;
  providerUsage: ProviderUsageRequestResult;
};

type LocalCostTaskResult = {
  client: GatewayBrowserClient;
  epoch: number;
  costByProvider: SessionModelUsage[];
};

export class ModelProviderSupplementalLoader {
  private providerUsageClient: GatewayBrowserClient | null = null;
  private localCostClient: GatewayBrowserClient | null = null;
  private localCostFailed = false;
  private readonly providerUsageTask: Task<
    [GatewayBrowserClient | null, number],
    ProviderUsageTaskResult
  >;
  private readonly localCostTask: Task<[GatewayBrowserClient | null, number], LocalCostTaskResult>;

  constructor(
    host: ReactiveControllerHost,
    private readonly options: SupplementalOptions,
  ) {
    this.providerUsageTask = new Task(host, {
      autoRun: false,
      task: ([client, epoch], { signal }) => {
        if (!client) {
          return initialState;
        }
        this.options.refreshPolicy.beginLoad();
        return loadModelProviderUsage(client, signal).then((providerUsage) => ({
          client,
          epoch,
          providerUsage,
        }));
      },
      onComplete: ({ client, epoch, providerUsage }) => {
        if (!this.isCurrent(client, epoch)) {
          return;
        }
        this.providerUsageClient = null;
        const data = this.options.getData();
        if (data && client === this.options.getDataClient()) {
          this.options.setData({ ...data, providerUsage });
        }
        this.options.refreshPolicy.markProviderUsage(providerUsage, Date.now(), epoch);
        this.options.refreshPolicy.flushPending();
      },
      onError: () => {
        this.providerUsageClient = null;
        this.options.refreshPolicy.flushPending();
      },
    });
    this.localCostTask = new Task(host, {
      autoRun: false,
      task: ([client, epoch]) =>
        client
          ? loadModelProviderCost(client).then((costByProvider) => ({
              client,
              epoch,
              costByProvider,
            }))
          : initialState,
      onComplete: ({ client, epoch, costByProvider }) => {
        if (!this.isCurrent(client, epoch)) {
          return;
        }
        this.localCostClient = null;
        this.localCostFailed = false;
        const data = this.options.getData();
        if (data && client === this.options.getDataClient()) {
          this.options.setData({ ...data, costByProvider });
        }
      },
      onError: () => {
        this.localCostClient = null;
        this.localCostFailed = true;
      },
    });
  }

  get providerUsageLoading(): boolean {
    return this.providerUsageClient !== null;
  }

  get localCostLoading(): boolean {
    return this.localCostClient !== null;
  }

  get localCostUnavailable(): boolean {
    return this.localCostFailed;
  }

  adoptCoreData(client: GatewayBrowserClient | null, data: ModelProvidersData): void {
    const previous = client === this.options.getDataClient() ? this.options.getData() : null;
    const next = {
      ...data,
      providerUsage: previous?.providerUsage ?? data.providerUsage,
      costByProvider: previous?.costByProvider ?? data.costByProvider,
    };
    this.options.setData(next);
    this.options.setDataClient(client);
    if (next.providerUsage) {
      this.options.refreshPolicy.markProviderUsage(
        next.providerUsage,
        data.updatedAt,
        this.options.getGateway().epoch,
      );
    }
    if (client) {
      this.ensureSupplementalData(client);
    }
  }

  invalidate(): void {
    this.options.refreshPolicy.interrupt();
    this.providerUsageClient = null;
    this.localCostClient = null;
    const epoch = this.options.getGateway().epoch;
    void this.providerUsageTask.run([null, epoch]);
    void this.localCostTask.run([null, epoch]);
  }

  reset(): void {
    this.localCostFailed = false;
  }

  refreshAll(): void {
    void this.refreshProviderUsage();
    void this.refreshLocalCost();
  }

  refreshProviderUsage(explicitClient?: GatewayBrowserClient): Promise<void> {
    const gateway = this.options.getGateway();
    const client = explicitClient ?? gateway.client;
    if (!gateway.connected || !client) {
      this.options.refreshPolicy.markLoadDeferred();
      return Promise.resolve();
    }
    this.providerUsageClient = client;
    return this.providerUsageTask.run([client, gateway.epoch]);
  }

  refreshLocalCost(explicitClient?: GatewayBrowserClient): Promise<void> {
    const gateway = this.options.getGateway();
    const client = explicitClient ?? gateway.client;
    if (!gateway.connected || !client) {
      return Promise.resolve();
    }
    this.localCostFailed = false;
    this.localCostClient = client;
    return this.localCostTask.run([client, gateway.epoch]);
  }

  private ensureSupplementalData(client: GatewayBrowserClient): void {
    const data = this.options.getData();
    if (!data?.providerUsage && !this.providerUsageClient) {
      void this.refreshProviderUsage(client);
    }
    if (!data?.costByProvider && !this.localCostClient) {
      void this.refreshLocalCost(client);
    }
  }

  private isCurrent(client: GatewayBrowserClient, epoch: number): boolean {
    return this.options.getGateway().isCurrent({ client, epoch });
  }
}
