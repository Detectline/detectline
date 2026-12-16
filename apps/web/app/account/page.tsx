import { redirect } from "next/navigation";

// Old address: account settings now live inside the dashboard
export default function AccountPage() {
  redirect("/dashboard/settings");
}
