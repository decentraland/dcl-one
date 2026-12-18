import { mediaResource } from "@/data/lib/shop/org-resource.server";

export const loader = ({ request }: { request: Request }) => mediaResource(request);
// The mannequin looks up its fixed outfit with a read-only POST, just as it does on Catalyst.
export const action = ({ request }: { request: Request }) => mediaResource(request);
