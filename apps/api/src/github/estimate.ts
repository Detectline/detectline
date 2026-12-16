/**
 * Amount of an approval request: small dependency-free helpers (separate from approvals.ts so tests
 * can use them without opening the database and Redis).
 */
import type { RunDevice } from "@detectline/shared";

type Priced = { devices?: RunDevice[] | null; estimateUsd: number };

export const devicesOf = (a: Pick<Priced, "devices">): RunDevice[] =>
  a.devices?.length ? a.devices : ["desktop"];
/** Total held on approval: per-run estimate × number of devices. */
export const totalEstimate = (a: Priced) => a.estimateUsd * devicesOf(a).length;
