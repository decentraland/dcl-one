import { useNavigation, useRevalidator } from "react-router";
import { Spinner } from "@dcl/one-ui";
import "./routepending.css";

/**
 * Inline in <head>: a click that leaves the app loads a whole document that useNavigation never sees, so this marks
 * <html> as loading. It starts marked (the server HTML paints before hydration); App clears it once hydrated, and
 * pageshow clears it for back/forward cache restores.
 */
export const NAV_PENDING_SCRIPT = `(function(){var d=document.documentElement,t;
function on(){d.setAttribute("data-nav-loading","");clearTimeout(t);t=setTimeout(off,15000)}
function off(){d.removeAttribute("data-nav-loading");clearTimeout(t)}
addEventListener("click",function(e){if(e.defaultPrevented||e.button||e.metaKey||e.ctrlKey||e.shiftKey||e.altKey)return;
var a=e.target&&e.target.closest&&e.target.closest("a[href]");if(!a||a.hasAttribute("download")||(a.target&&a.target!=="_self"))return;
var u=new URL(a.href,location.href);if(u.origin!==location.origin||!/^https?:$/.test(u.protocol))return;
if(u.pathname===location.pathname&&u.search===location.search)return;on()});
addEventListener("submit",function(e){if(!e.defaultPrevented)on()});
addEventListener("pageshow",function(e){if(e.persisted)off()});on()})()`;

export default function RoutePending() {
  const navigation = useNavigation();
  const revalidator = useRevalidator();
  const pending = navigation.state !== "idle" || revalidator.state !== "idle";
  if (!pending) return null;
  const label = navigation.state === "submitting" ? "Saving changes…"
    : navigation.state === "loading" ? "Loading page…" : "Refreshing content…";
  return <>
    <div className="nav-progress" aria-hidden />
    <div className="route-pending" role="status" aria-live="polite">
      <Spinner variant="light" aria-hidden />
      <span>{label}</span>
    </div>
  </>;
}
