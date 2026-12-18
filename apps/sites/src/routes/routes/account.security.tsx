import { SecuritySettings } from "@/features/account/SecuritySettings";

export function meta() {
  return [{ title: "Security | Decentraland" }, { name: "robots", content: "noindex" }];
}

export default function AccountSecurity() {
  return <SecuritySettings />;
}
