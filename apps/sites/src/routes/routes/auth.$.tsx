import { redirect } from "react-router";

export function loader() {
  throw redirect("/auth/login");
}

export default function AuthFallback() {
  return null;
}
