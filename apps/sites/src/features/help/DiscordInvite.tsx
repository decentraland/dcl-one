import { Button, SitesLocaleContext } from "@dcl/one-ui";
import { useContext, useEffect, useRef, useState } from "react";
import styles from "./DiscordInvite.module.css";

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

const messages = {
  en: ["Verify you're human to join the Decentraland community on Discord.", "Join Discord", "We couldn't create your invite.", "Try again"],
  es: ["Verificá que sos una persona para unirte a la comunidad de Decentraland en Discord.", "Unirme a Discord", "No pudimos crear tu invitación.", "Reintentar"],
  fr: ["Confirmez que vous êtes humain pour rejoindre la communauté Decentraland sur Discord.", "Rejoindre Discord", "Impossible de créer votre invitation.", "Réessayer"],
  ja: ["Discord の Decentraland コミュニティに参加するには、人間であることを確認してください。", "Discord に参加", "招待を作成できませんでした。", "再試行"],
  ko: ["Discord의 Decentraland 커뮤니티에 참여하려면 사람임을 확인하세요.", "Discord 참여", "초대를 만들 수 없습니다.", "다시 시도"],
  zh: ["请完成人机验证以加入 Decentraland Discord 社区。", "加入 Discord", "无法创建邀请。", "重试"],
} as const;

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
  const locale = useContext(SitesLocaleContext)?.locale ?? "en";
  const [description, join, error, retry] = messages[locale];
  const [failed, setFailed] = useState(false);
  return (
    <main className={styles.page}>
      <h1>Decentraland Discord</h1>
      <p>{description}</p>
      {pending ? <Button disabled loading>{join}</Button>
        : invite ? <Button href={invite} target="_blank" rel="noopener noreferrer">{join}</Button>
        : !sitekey || failed ? <><p role="alert">{error}</p>{sitekey && <Button onClick={() => setFailed(false)}>{retry}</Button>}</>
        : <>
            {invite === null && <p role="alert">{error}</p>}
            <Challenge sitekey={sitekey} submit={submit} fail={() => setFailed(true)} />
          </>}
    </main>
  );
}
