import { html, nothing } from "lit";
import { renderProviderBrandIcon } from "../../components/provider-icon.ts";
import { renderProviderUsageDetails } from "../../components/provider-usage.ts";
import { renderSettingsValue } from "../../components/settings-ui.ts";
import { t } from "../../i18n/index.ts";
import { formatCompactTokenCount, formatCost } from "../../lib/format.ts";
import type { ModelProviderCard } from "./data.ts";

function renderLocalCost(card: ModelProviderCard, costDays: number) {
  const cost = card.localCost;
  if (!cost || (cost.totalTokens === 0 && cost.totalCost === 0)) {
    return nothing;
  }
  return html`
    <div class="model-providers__local-cost">
      <div class="provider-usage-billing-row">
        <span>${t("modelProviders.localCost", { days: String(costDays) })}</span>
        <strong>${formatCost(cost.totalCost)}</strong>
      </div>
      <div class="model-providers__local-cost-detail">
        ${t("modelProviders.localCostDetail", {
          tokens: formatCompactTokenCount(cost.totalTokens),
          sessions: String(cost.sessionCount),
        })}
      </div>
    </div>
  `;
}

export function renderProviderUsageRow(card: ModelProviderCard) {
  const usage = card.usage;
  if (!usage) {
    return nothing;
  }
  return html`
    <div
      class="settings-row settings-row--stacked model-providers__supplemental-row"
      data-provider-usage-id=${card.id}
    >
      <div class="model-providers__head">
        <div class="model-providers__identity">
          ${renderProviderBrandIcon(card.id, { className: "model-providers__icon" })}
          <div class="settings-row__text">
            <span class="settings-row__title">${card.displayName}</span>
            <span class="settings-row__desc">${card.id}</span>
          </div>
        </div>
        <div class="settings-row__control">
          ${usage.plan ? renderSettingsValue(usage.plan) : nothing}
        </div>
      </div>
      <div class="model-providers__global-metrics">
        <div class="model-providers__global-metrics-title">${t("modelProviders.globalUsage")}</div>
        ${renderProviderUsageDetails(usage)}
      </div>
    </div>
  `;
}

export function renderLocalCostRow(card: ModelProviderCard, costDays: number) {
  const cost = card.localCost;
  if (!cost || (cost.totalTokens === 0 && cost.totalCost === 0)) {
    return nothing;
  }
  return html`
    <div
      class="settings-row settings-row--stacked model-providers__supplemental-row"
      data-provider-cost-id=${card.id}
    >
      <div class="model-providers__head">
        <div class="model-providers__identity">
          ${renderProviderBrandIcon(card.id, { className: "model-providers__icon" })}
          <div class="settings-row__text">
            <span class="settings-row__title">${card.displayName}</span>
            <span class="settings-row__desc">${card.id}</span>
          </div>
        </div>
      </div>
      ${renderLocalCost(card, costDays)}
    </div>
  `;
}
