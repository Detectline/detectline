import type { Metadata } from "next";
import { AnthropicKey, type ModelKeyView } from "@/components/app/AnthropicKey";
import { CostChart } from "@/components/app/CostChart";
import { MonthlyLimitForm } from "@/components/app/MonthlyLimitForm";
import { costUsd, getSummary, getUsage, usd } from "@/lib/account-data";
import { apiGet } from "@/lib/api";
import { getPermissions } from "@/lib/team";

export const metadata: Metadata = { title: "Usage · Detectline" };

export default async function UsagePage() {
  const [summary, usage, permissions, modelKey] = await Promise.all([
    getSummary(),
    getUsage(),
    getPermissions(),
    apiGet<ModelKeyView>("/me/team/model-key"),
  ]);
  const { runs, spentUsd } = summary.last30;
  return (
    <>
      <header className="page__head">
        <div>
          <h1>Usage</h1>
          <p>The Anthropic API key your tests run on and what they cost.</p>
        </div>
      </header>

      {modelKey && <AnthropicKey view={modelKey} />}

      <section className="tiles tiles--3">
        <div className="tile">
          <span className="tile__label">This month</span>
          <span className="tile__value">{costUsd(usage?.spentThisMonthUsd ?? 0)}</span>
          <span className="tile__sub">
            {usage?.monthlyLimitUsd != null
              ? `of a ${usd(usage.monthlyLimitUsd)} monthly limit`
              : "No monthly limit"}
          </span>
        </div>
        <div className="tile">
          <span className="tile__label">Last 30 days</span>
          <span className="tile__value">{costUsd(spentUsd)}</span>
          <span className="tile__sub">{runs ? `${runs} tests` : "No tests yet"}</span>
        </div>
        <div className="tile">
          <span className="tile__label">Per test</span>
          <span className="tile__value">{runs ? costUsd(spentUsd / runs) : "–"}</span>
          <span className="tile__sub">Average over the last 30 days</span>
        </div>
      </section>

      <section className="card">
        <CostChart series={summary.series} />
      </section>

      {usage && (
        <section className="card">
          <h2>Monthly spending limit</h2>
          {permissions.manageSpending ? (
            <MonthlyLimitForm limitUsd={usage.monthlyLimitUsd} spentUsd={usage.spentThisMonthUsd} />
          ) : (
            <p className="card__note">
              {usage.monthlyLimitUsd !== null
                ? `${usd(usage.spentThisMonthUsd)} of the team's ${usd(usage.monthlyLimitUsd)} monthly limit is used. Tests that would go over it don't start.`
                : "The team has no monthly spending limit. The team's owner can set one here."}
            </p>
          )}
        </section>
      )}
    </>
  );
}
