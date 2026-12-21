import { useCallback, useEffect, useRef, useState } from "react";
import {
  RemoteVideoTrack,
  Room,
  RoomEvent,
  Track,
  type RemoteTrack,
} from "livekit-client";
import {
  endMobileShareSession,
  errorMessage,
  startMobileShareSession,
  type MobileShareSession,
} from "@/lib/mobile-share";

export type MobileShareStatus =
  /** No session. */
  | "idle"
  /** Minting tokens and connecting to LiveKit. */
  | "starting"
  /** Connected; showing the join link until the phone starts sharing. */
  | "waiting"
  /** Receiving the phone's screen. */
  | "live"
  | "error";

const isScreenVideo = (track: RemoteTrack) =>
  track.kind === Track.Kind.Video && track.source === Track.Source.ScreenShare;

/**
 * Owns the desktop side of a mobile screen share session: a receive-only
 * LiveKit room that the phone joins through the generated link.
 */
export const useMobileShare = () => {
  const [status, setStatus] = useState<MobileShareStatus>("idle");
  const [session, setSession] = useState<MobileShareSession | null>(null);
  const [videoTrack, setVideoTrack] = useState<RemoteVideoTrack | null>(null);
  const [phoneConnected, setPhoneConnected] = useState(false);
  const [error, setError] = useState("");
  const roomRef = useRef<Room | null>(null);
  const sessionRef = useRef<MobileShareSession | null>(null);

  const resetState = useCallback(() => {
    roomRef.current = null;
    sessionRef.current = null;
    setSession(null);
    setVideoTrack(null);
    setPhoneConnected(false);
  }, []);

  /** Leaves the room and, when `deleteRoom` is set, closes it for the phone too. */
  const teardown = useCallback(
    async (deleteRoom: boolean) => {
      const room = roomRef.current;
      const current = sessionRef.current;
      resetState();
      if (room) {
        room.removeAllListeners();
        await room.disconnect();
      }
      if (deleteRoom && current) {
        try {
          await endMobileShareSession(current.room);
        } catch (e) {
          // The phone still stops on its own when the desktop leaves the room.
          console.warn("Failed to delete mobile share room:", e);
        }
      }
    },
    [resetState]
  );

  const start = useCallback(async () => {
    await teardown(true);
    setError("");

    if (typeof RTCPeerConnection === "undefined") {
      setStatus("error");
      setError("This system's webview does not support WebRTC.");
      return;
    }

    setStatus("starting");
    try {
      const next = await startMobileShareSession();
      const room = new Room();
      roomRef.current = room;
      sessionRef.current = next;

      room
        .on(RoomEvent.TrackSubscribed, (track) => {
          if (!isScreenVideo(track)) return;
          setVideoTrack(track as RemoteVideoTrack);
          setPhoneConnected(true);
          setStatus("live");
        })
        .on(RoomEvent.TrackUnsubscribed, (track) => {
          if (!isScreenVideo(track)) return;
          setVideoTrack((current) => (current === track ? null : current));
          setStatus("waiting");
        })
        .on(RoomEvent.ParticipantConnected, () => setPhoneConnected(true))
        .on(RoomEvent.ParticipantDisconnected, () =>
          setPhoneConnected(room.remoteParticipants.size > 0)
        )
        .on(RoomEvent.Disconnected, () => {
          if (roomRef.current !== room) return;
          resetState();
          setStatus("error");
          setError("Disconnected from the LiveKit server.");
        });

      await room.connect(next.serverUrl, next.desktopToken, {
        autoSubscribe: true,
      });
      if (roomRef.current !== room) return; // Ended while connecting.
      setSession(next);
      setStatus("waiting");
    } catch (e) {
      await teardown(true);
      setStatus("error");
      setError(errorMessage(e));
    }
  }, [teardown, resetState]);

  const stop = useCallback(async () => {
    await teardown(true);
    setError("");
    setStatus("idle");
  }, [teardown]);

  // Close the room when the main window unloads.
  useEffect(() => {
    return () => {
      void teardown(true);
    };
  }, [teardown]);

  return {
    status,
    session,
    videoTrack,
    phoneConnected,
    error,
    start,
    stop,
  };
};

export type UseMobileShare = ReturnType<typeof useMobileShare>;
