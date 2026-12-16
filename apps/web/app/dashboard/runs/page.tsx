import type { Metadata } from "next";
import { RunsFilter } from "@/components/app/RunsFilter";
import { getRuns } from "@/lib/account-data";

export const metadata: Metadata = { title: "Test runs · Detectline" };

export default async function RunsPage({
  searchParams,
}: {
  searchParams: Promise<{ filter?: string }>;
}) {
  const runs = await getRuns();
  const { filter } = await searchParams;
  return (
    <>
      <header className="page__head">
        <div>
          <h1>Test runs</h1>
          <p>Every approved run on your pull requests, newest first.</p>
        </div>
      </header>
      <section className="card">
        {runs.length ? (
          <RunsFilter runs={runs} initial={filter} />
        ) : (
          <p className="card__note">
            No test runs yet. Open a pull request in a connected repository: Detectline asks for
            approval once its preview is ready.
          </p>
        )}
      </section>
    </>
  );
}
