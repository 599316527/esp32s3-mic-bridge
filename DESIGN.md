# MicBridge · 音频控制台

This localhost control page sends audio to the ESP32-S3 over BLE and monitors
the board's USB microphone output. It uses local assets and system fonts so it
works without an internet connection.

## Spacing and layout

Layout: the document scrolls with the playlist and the playback banner sticks to the top. The banner groups brand and add, transport, then device and settings. Its groups wrap at phone widths. There is no inner playlist scroller.

## Tokens

Font: system sans-serif stack (`-apple-system`, `BlinkMacSystemFont`, `Segoe UI`, sans-serif).
Type: display 30px/1.2, section 24px/1.3, panel heading 20px/1.3, body 16px/1.5, phone body 17px/1.5, metadata 14px/1.5.
Spacing: 4, 8, 12, 16, 24, 32, 48, 64px. Controls: minimum 44px high; panel radius 16px; control and row radius 10px; pill radius 999px.
Reference palette: smoke blue #395d73, pine #2a5955, amber #f2b33d, apricot #f2aa6b, peach #f2c299. Amber marks primary actions, pine marks a connected device, and the logo uses smoke blue and amber.
Light: cream canvas #faf2e8, surface #fffaf4, text #273740, active row #f8e8d6, selection #f9e2cb, smoke-blue focus. The waveform uses ochre #a26617 for played audio and similar warm grays for loaded and unloaded audio.
Dark: smoke-blue canvas #202e38, surface #293a44, text #fff2e3, active row #31434d, selection #554232, apricot focus. The waveform uses amber for played audio and similar blue grays for loaded and unloaded audio.
Other size tokens: 1120px content width, 24px and 12px page gutters, 1px separators and 32px waveform height. Waveform bars are 2px wide and increase in count as space grows.
The theme follows the system. The controls use shadcn/ui Button, Popover, Input and Switch. They share visible keyboard focus and pressed and disabled states.

## Screen brief

Primary action: connect MicBridge, then add audio or play the prepared playlist.
Show track name, duration, reorder handle and the current track waveform. Place the 3–30 second preload input and loop switch in the settings popover. Show connection and recovery actions in the banner.

## Components and behavior

The header and browser tab share a rounded triangular logo with a waveform cutout.
The connection screen opens the playlist on success. The playlist stays open if
the device disconnects. Reconnect from the device button in the banner.
The connection and empty playlist screens each place a transparent spot
illustration above their primary action.
The list supports adding files and reordering by keyboard or drag handle. The
current track shows a waveform and a readout of played, loaded and total time
during preload and playback. Stop retains the playlist.

## States

| State | Visible result | Next action | Requests |
|---|---|---|---|
| Initial | Centered Bluetooth connection button | Connect | User-initiated device chooser |
| Playlist empty | Centered add button | Add files | Local file selection |
| Preloading | Current waveform and disabled play control | Stop or wait | BLE writes and acknowledged offsets |
| Ready | Selected duration loaded, or the whole shorter clip | Play or reorder | Local control |
| Playing or paused | Current waveform and transport controls | Play, pause or stop | Chunks with backpressure |
| Disconnected | Playlist retained and reconnect button shown | Reconnect | Known device GATT connection |

The page never requests browser microphone permission: USB recording belongs to
the target application. Closing the page can stop the BLE supply; an underrun
pauses the current track until the selected loading duration has loaded.

## Design state

Audience: the person setting up and checking the MicBridge USB microphone.
Journey: connect to MicBridge, choose an ordered playlist, set a loading duration
between 3 and 30 seconds, wait for that audio to load, then monitor the current waveform and USB capture. On recovery,
keep the error and next useful action beside playback status.
Before captures: `build/qa/before-desktop.png`,
`build/qa/before-step2-desktop.png`, `build/qa/before-mobile.png`, and
`build/qa/before-step2-mobile.png`. The original page uses a narrow single column;
its mobile controls wrap and its long instruction paragraph pushes live status
far below the playlist.
Accessibility constraints: WCAG 2.2 AA text and control contrast, visible keyboard
focus, 44px touch controls, logical reading order, system dark mode, and reflow
without horizontal scrolling. No accessibility debt is accepted by this brief.
