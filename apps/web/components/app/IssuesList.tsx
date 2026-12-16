import Link from "next/link";
import { ISSUE_KIND, prLabel, when, type Issue } from "@/lib/account-format";

/** Problems the tests caught. Each links to the run details. */
export function IssuesList({ issues, showPr = true }: { issues: Issue[]; showPr?: boolean }) {
  return (
    <ul className="issues">
      {issues.map((i, n) => (
        <li key={`${i.runId}-${n}`}>
          <Link href={`/dashboard/runs/${i.runId}`} className="issues__item">
            <span className={`issues__kind issues__kind--${i.kind}`}>{ISSUE_KIND[i.kind]}</span>
            <span className="issues__title">{i.title}</span>
            <span className="issues__meta">
              {showPr && prLabel(i.repoFullName, i.prNumber)
                ? `${prLabel(i.repoFullName, i.prNumber)} · `
                : ""}
              {i.where} · {when(i.at)}
            </span>
          </Link>
        </li>
      ))}
    </ul>
  );
}
