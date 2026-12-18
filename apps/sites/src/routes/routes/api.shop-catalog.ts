import { catalogResource } from "@/data/lib/shop/org-resource.server";

export const loader = ({ request }: { request: Request }) => catalogResource(request);
