import { loader as shopScreenLoader } from "./api.screens.v1.shop";

export function loader({ request }: { request: Request }) {
  return shopScreenLoader({ request });
}
