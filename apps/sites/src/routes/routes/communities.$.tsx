import { data } from "react-router";

export function loader() {
  throw data(null, { status: 404, statusText: "Not Found" });
}

export function meta() {
  return [{ title: "Page not found | Decentraland" }];
}

export default function CommunitiesNotFound() {
  return null;
}
