import { redirect } from "next/navigation";

/** The old Billing page: links in older emails and apps land on Usage. */
export default function BillingRedirect() {
  redirect("/dashboard/usage");
}
