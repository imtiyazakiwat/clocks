# Clocks Share (Android)

Companion app that shares an Android phone's screen with the Clocks desktop app.
Video only, no audio. The desktop shows it in the panel opened with the `›`
button on the main bar. To share from a computer instead, see
[`web-share/`](../../web-share/README.md).

## How it works

1. Clocks on the desktop creates a fresh LiveKit room and signs two tokens
   locally (`src-tauri/src/mobile_share.rs`):
   - a viewer token for itself (subscribe only);
   - a phone token that can only publish a screen share track and expires
     after 5 hours if unused.
2. The phone token goes into a `clocks-share://join?u=<server>&t=<token>` link,
   shown as a QR code and a copyable link.
3. This app opens the link, explains what will be shared, and starts Android's
   screen capture consent dialog (`MediaProjection`). Nothing is captured
   until the user accepts both.
4. Video travels over WebRTC through your LiveKit server. Sharing stops when
   the user taps Stop (here or in the notification), when the desktop clicks
   End, or when the desktop leaves the room.

## Setup

1. **LiveKit server.** Create a project on [LiveKit Cloud](https://cloud.livekit.io)
   or self-host [livekit-server](https://github.com/livekit/livekit). You need
   the `wss://` URL, an API key and an API secret.
2. **Desktop.** Open Dev Space → Settings → Mobile Screen Share, enter the
   three values and click "Save and test". The secret is stored in the app data
   directory with owner-only permissions and never reaches the phone.
3. **Phone.** Build and install this app (below), then in Clocks click `>` or
   the two-column button →
   Generate link and scan the QR code with the app.

## Build

Requires JDK 17 and the Android SDK (API 35). The simplest route is to open
`mobile/android` in Android Studio, which also generates the Gradle wrapper,
and run the `app` configuration on a device.

From the command line, once Gradle is installed:

```sh
cd mobile/android
gradle wrapper          # first time only
./gradlew assembleDebug
adb install app/build/outputs/apk/debug/app-debug.apk
```

## Limits

- Android 7.0 (API 24) or newer. Android 14+ also lets the user share a single
  app instead of the whole screen from the system dialog.
- Custom-scheme links (`clocks-share://`) are not clickable in every chat app.
  Use "Scan QR code" or copy the link and tap "Paste link" in this app.
- Anyone holding an unused link can join within its 5-hour window. Generate
  a new link (or click End) if a link leaks.
