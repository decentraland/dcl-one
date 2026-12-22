import { DiscordInvitePage } from "@dcl/one-ui";
import { useEffect, useRef, useState } from "react";

type Captcha = {
  render: (element: HTMLElement, options: {
    sitekey: string;
    callback: (token: string) => void;
    "error-callback": () => void;
    "expired-callback": () => void;
  }) => string;
  remove: (id: string) => void;
};

let loading: Promise<Captcha> | undefined;
function loadCaptcha() {
  return loading ??= new Promise<Captcha>((resolve, reject) => {
    const host = window as Window & { hcaptcha?: Captcha; onDiscordCaptchaReady?: () => void };
    if (host.hcaptcha) return resolve(host.hcaptcha);
    const script = document.createElement("script");
    script.src = "https://js.hcaptcha.com/1/api.js?render=explicit&onload=onDiscordCaptchaReady";
    const timer = setTimeout(fail, 15000);
    function fail() {
      clearTimeout(timer);
      delete host.onDiscordCaptchaReady;
      script.remove();
      loading = undefined;
      reject(new Error("Could not load hCaptcha"));
    }
    script.onerror = fail;
    host.onDiscordCaptchaReady = () => {
      if (!host.hcaptcha) return fail();
      clearTimeout(timer);
      delete host.onDiscordCaptchaReady;
      resolve(host.hcaptcha);
    };
    document.head.append(script);
  });
}

type Props = {
  sitekey: string | null;
  pending: boolean;
  invite?: string | null;
  submit: (token: string) => void;
};

function Challenge({ sitekey, submit, fail }: Pick<Props, "submit"> & { sitekey: string; fail: () => void }) {
  const element = useRef<HTMLDivElement>(null);
  const callbacks = useRef({ submit, fail });
  useEffect(() => { callbacks.current = { submit, fail }; }, [submit, fail]);
  useEffect(() => {
    let active = true;
    let remove: (() => void) | undefined;
    void loadCaptcha().then((captcha) => {
      if (!active || !element.current) return;
      const onError = () => { if (active) callbacks.current.fail(); };
      const id = captcha.render(element.current, {
        sitekey,
        callback: (token) => { if (active) callbacks.current.submit(token); },
        "error-callback": onError,
        "expired-callback": onError,
      });
      remove = () => captcha.remove(id);
    }).catch(() => { if (active) callbacks.current.fail(); });
    return () => { active = false; remove?.(); };
  }, [sitekey]);
  return <div ref={element} />;
}

export function DiscordInvite({ sitekey, pending, invite, submit }: Props) {
  const [failed, setFailed] = useState(false);
  return (
    <DiscordInvitePage
      pending={pending}
      invite={invite}
      onRetry={sitekey ? () => setFailed(false) : undefined}
      challenge={sitekey && !failed ? <Challenge sitekey={sitekey} submit={submit} fail={() => setFailed(true)} /> : null}
    />
  );
}
