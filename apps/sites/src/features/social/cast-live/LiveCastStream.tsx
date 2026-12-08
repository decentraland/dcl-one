import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { getStreamInfo, getStreamerToken } from "@/data/lib/catalyst/cast";
import type { TrackContext } from "@/core/lib/telemetry/track";
import { usePageView } from "@/core/lib/telemetry/page-view";
import { delay } from "@/core/lib/stories/index";

import CastConsole, { type LiveBindings } from "../cast-stream/CastConsole";
import type {
  EndCastFn,
  GoLiveFn,
  RequestPermissionsFn,
  ResolveTokenFn,
  ShareScreenFn,
} from "../cast-stream/machine";
import { StreamerStage, useCastTracks } from "./CastStage";
import { CAST_STREAMER_TITLE, castPageView, type CastPageInfo } from "./page-view";
import { joinCast, probeDevices, type CastSession, type Publish } from "./session";
import {
  deviceError,
  isTransient,
  joinNotice,
  noticeAfterToggle,
  withRetries,
  type DeviceNotice,
} from "./streamer";

/** A rejoin after a lost room is tried again this many times, this far apart: the network that
 * dropped the room is often still coming back. */
const REJOIN_RETRIES = 4;
const REJOIN_RETRY_MS = 5_000;

/** The name a streamer who typed none is shown with. */
const DEFAULT_STREAMER_NAME = "Speaker";

/** A session's change feed as a binding: `onChange(session)` on every room event. */
function bindSession(session: CastSession | null, onChange: (s: CastSession) => void): () => void {
  return session ? session.subscribe(() => onChange(session)) : () => {};
}

/** `/cast/s/{streamingKey}`: publishes the camera, microphone and screen into the scene room. */
export default function LiveCastStream({
  trackCtx,
  streamingKey,
}: {
  trackCtx: TrackContext;
  streamingKey: string;
}) {
  const [session, setSession] = useState<CastSession | null>(null);
  const sessionRef = useRef<CastSession | null>(null);
  const devices = useRef<Publish>({ microphone: true, camera: true });
  /** The microphone and camera as last published, which a rejoin restores; null before a join. */
  const published = useRef<Publish | null>(null);
  const [deviceProblem, setDeviceProblem] = useState<DeviceNotice | null>(null);
  const busy = useRef(false);
  const [toggling, setToggling] = useState(false);
  const tracks = useCastTracks(session);
  const [info, setInfo] = useState<CastPageInfo | null>(null);
  usePageView(castPageView(CAST_STREAMER_TITLE, info));

  const resolveToken = useCallback<ResolveTokenFn>(async ({ token, signal }) => {
    const streamInfo = await getStreamInfo(token, { signal });
    setInfo(streamInfo);
    return { info: streamInfo };
  }, []);

  useEffect(
    () => () => {
      void sessionRef.current?.disconnect();
      sessionRef.current = null;
    },
    [],
  );

  /** Each device on its own: either one, or neither with a screen share, is enough to cast. */
  const requestPermissions = useCallback<RequestPermissionsFn>(async () => {
    devices.current = await probeDevices();
    // Devices chosen again: the next join is a first join, not a rejoin.
    published.current = null;
    const md = typeof navigator !== "undefined" ? navigator.mediaDevices : undefined;
    const canShare = typeof md?.getDisplayMedia === "function";
    return { granted: devices.current.microphone || devices.current.camera || canShare };
  }, []);

  const goLive = useCallback<GoLiveFn>(async ({ token, identity, signal }) => {
    // A rejoin publishes what was on when the room was lost, not a camera turned off since.
    const rejoin = published.current !== null;
    const publish = published.current ?? devices.current;
    // A notice from before this join is about a session that is gone.
    setDeviceProblem(null);
    const join = async () => {
      const credentials = await getStreamerToken(token, identity.trim() || DEFAULT_STREAMER_NAME, {
        signal,
      });
      const next = await joinCast(credentials, { publish, signal });
      // Lost again before anyone listens to it: this join failed.
      if (next.disconnected()) throw new Error("The connection was lost while joining");
      return { credentials, next };
    };
    // A refused request (a replaced or revoked link) is not tried again: it cannot succeed.
    const { credentials, next } = await withRetries(join, {
      retries: rejoin ? REJOIN_RETRIES : 0,
      wait: () => delay(REJOIN_RETRY_MS, signal).catch(() => {}),
      retryable: isTransient,
      signal,
    });
    if (signal?.aborted) {
      await next.disconnect();
      throw new DOMException("Join cancelled", "AbortError");
    }
    published.current = {
      microphone: next.isPublishing("microphone"),
      camera: next.isPublishing("camera"),
    };
    // After any join: a streamer who was only sharing their screen comes back with nothing on.
    setDeviceProblem(joinNotice(published.current, rejoin));
    sessionRef.current = next;
    setSession(next);
    return credentials;
  }, []);

  const shareScreen = useCallback<ShareScreenFn>(async () => {
    const s = sessionRef.current;
    const shared = s ? await s.setScreenShare(true) : false;
    // A share answers the notice about having neither device on.
    if (shared) setDeviceProblem((notice) => (notice?.about === "both" ? null : notice));
    return { published: shared };
  }, []);

  const endCast = useCallback<EndCastFn>(async () => {
    const s = sessionRef.current;
    sessionRef.current = null;
    published.current = null;
    await s?.disconnect();
  }, []);

  const stopShare = useCallback(() => {
    void sessionRef.current?.setScreenShare(false);
  }, []);

  const bindShareEnded = useCallback(
    (onEnded: () => void) => {
      let sharing = session?.isPublishing("screen_share") ?? false;
      return bindSession(session, (s) => {
        const now = s.isPublishing("screen_share");
        if (sharing && !now) onEnded();
        sharing = now;
      });
    },
    [session],
  );

  const bindConnectionLost = useCallback(
    (onLost: (removed: boolean) => void) => {
      const check = (s: CastSession) => {
        // Our own leave clears the ref first; anything else is a lost room.
        if (s.disconnected() && sessionRef.current === s) {
          sessionRef.current = null;
          onLost(s.removed());
        }
      };
      // The room may have been lost before this binding: later events would never say so.
      if (session) check(session);
      return bindSession(session, check);
    },
    [session],
  );

  const toggle = useCallback(async (source: "microphone" | "camera") => {
    const s = sessionRef.current;
    if (!s || busy.current) return;
    busy.current = true;
    setToggling(true);
    try {
      const on = !s.isPublishing(source);
      if (source === "microphone") await s.setMicrophone(on);
      else await s.setCamera(on);
      setDeviceProblem((notice) => noticeAfterToggle(notice, source, on));
      if (published.current) published.current = { ...published.current, [source]: on };
    } catch (error) {
      // The browser refused the device: say so, the button alone shows nothing.
      setDeviceProblem(deviceError(source, error));
    } finally {
      busy.current = false;
      setToggling(false);
    }
  }, []);

  const micOn = tracks.some((t) => t.local && t.source === "microphone" && !t.muted);
  const camOn = tracks.some((t) => t.local && t.source === "camera" && !t.muted);
  const audioBlocked = session ? !session.canPlaybackAudio() : false;
  // `tracks` changes on every room event, so this is read again on each of them.
  const reconnecting = session ? session.reconnecting() : false;

  const live = useMemo<LiveBindings>(
    () => ({
      goLive,
      stopShare,
      bindShareEnded,
      bindConnectionLost,
      stage: session ? (muted) => <StreamerStage tracks={tracks} muted={muted} /> : undefined,
      participants: session ? session.participantCount() : undefined,
      micOn,
      cameraOn: camOn,
      toggleMicrophone: () => void toggle("microphone"),
      toggleCamera: () => void toggle("camera"),
      devicesBusy: toggling,
      audioBlocked,
      enableAudio: () => void session?.startAudio(),
      reconnecting,
      deviceError: deviceProblem ?? undefined,
      dismissDeviceError: () => setDeviceProblem(null),
    }),
    [
      goLive,
      stopShare,
      bindShareEnded,
      bindConnectionLost,
      session,
      tracks,
      micOn,
      camOn,
      toggling,
      toggle,
      audioBlocked,
      reconnecting,
      deviceProblem,
    ],
  );

  return (
    <CastConsole
      trackCtx={trackCtx}
      token={streamingKey}
      resolveToken={resolveToken}
      requestPermissions={requestPermissions}
      shareScreen={shareScreen}
      endCast={endCast}
      live={live}
    />
  );
}
