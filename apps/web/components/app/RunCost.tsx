/**
 * The test page's cost card: what the test spent on the team's Anthropic API key, the model and
 * how many steps it took. While the test runs, its estimate is shown (it counts against the
 * monthly limits until the real cost is known).
 */
import { costUsd, modelName, type RunDetail } from "@/lib/account-format";

export function RunCost({ run }: { run: RunDetail }) {
  const running = run.status === "queued" || run.status === "running";
  if (!running && run.costUsd === null) return null;

  return (
    <section className="card runcost" aria-labelledby="runcost-title">
      <div className="card__head">
        <h2 id="runcost-title">API cost</h2>
        <span className="runcost__total">
          {running
            ? run.estimateUsd !== null
              ? `~${costUsd(run.estimateUsd)}`
              : "Running"
            : costUsd(run.costUsd ?? 0)}
        </span>
      </div>
      {running ? (
        <p className="card__note card__note--top">
          The estimate counts against your monthly limits while the test runs. When it ends, what it
          actually cost on your Anthropic key counts instead.
        </p>
      ) : (
        <dl className="runcost__rows">
          <div>
            <dt>
              Model
              <small>Billed by Anthropic to your API key</small>
            </dt>
            <dd>
              <b className="runcost__plain">{modelName(run.modelTier)}</b>
            </dd>
          </div>
          <div>
            <dt>
              Steps
              <small>Actions and checks the agent ran</small>
            </dt>
            <dd>
              <b className="runcost__plain">{run.steps.length}</b>
            </dd>
          </div>
        </dl>
      )}
    </section>
  );
}
