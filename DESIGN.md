# MicBridge · Audio Control Console

This control page sends audio to the ESP32-S3 over Bluetooth or USB and monitors
the board's USB microphone output. It uses local assets and system fonts so it
works without an internet connection.

## Spacing and layout

Layout: the document scrolls with the playlist and the playback banner sticks to the top. The banner groups brand and add, transport, then device and settings. Its groups wrap at phone widths. There is no inner playlist scroller.

Layout: the homepage centers the brand, short introduction, and Bluetooth and USB tabs.
The help accordion has an additional 24px top margin, keeping at least 48px
between it and the connection content even when its sections are expanded.
Each tab centers its own route preview above its connect action. The top-right
Help button opens a drawer on the right with its own scroll area and a visible close button.
The footer contains the flash action and latest firmware version.
Layout: the Bluetooth panel keeps its original 520px route illustration. A
44px Tabler ArrowsDiagonal button sits 8px from its top-right corner and opens
the existing shadcn Dialog. The dialog is at most 1280px wide, fitting viewport
width and height with page gutters and 12px inner padding. It has a 44px close
row, then a 16:9 transparent movie and 76px of playback controls. The frame has
no internal scrolling. The modal owns focus and locks page scroll while open.
The playlist banner shows the connected device's microphone sample rate, channel count, and firmware version, with an upgrade icon when needed.

## Tokens

Font: system sans-serif stack (`-apple-system`, `BlinkMacSystemFont`, `Segoe UI`, sans-serif).
Type: display 30px/1.2, section 24px/1.3, panel heading 20px/1.3, body 16px/1.5, phone body 17px/1.5, metadata 14px/1.5.
Spacing: 4, 8, 12, 16, 24, 32, 48, 64px. Controls: minimum 44px high; panel radius 16px; control and row radius 10px; pill radius 999px.
Reference palette: smoke blue #395d73, pine #2a5955, amber #f2b33d, apricot #f2aa6b, peach #f2c299. Amber marks primary actions, pine marks a connected device, and the logo uses smoke blue and amber.
Light: cream canvas #faf2e8, surface #fffaf4, text #273740, active row #f8e8d6, selection #f9e2cb, smoke-blue focus. The waveform uses ochre #a26617 for played audio and similar warm grays for loaded and unloaded audio.
Dark: smoke-blue canvas #202e38, surface #293a44, text #fff2e3, active row #31434d, selection #554232, apricot focus. The waveform uses amber for played audio and similar blue grays for loaded and unloaded audio.
Other size tokens: 1120px content width, 24px and 12px page gutters, 1px separators and 32px waveform height. Waveform bars are 2px wide and increase in count as space grows.
The theme follows the system. The controls use shadcn/ui Button, Popover and Switch. They share visible keyboard focus and pressed and disabled states.

## Screen brief

Primary action: connect MicBridge, then add audio or play the prepared playlist.
Show track name, duration, reorder handle and the current track waveform. Put the loop switch in the settings popover. Show connection and recovery actions in the banner.

The footer's flash button opens a dialog with a board selector and the selected
firmware version. YD-ESP32-S3 shows its COM-port illustration, StickS3 shows
download-mode instructions, and Pico shows BOOTSEL instructions. The dialog opens
the browser's serial or USB picker and shows the current stage, progress, result,
and retry action.

## Components and behavior

The header and browser tab share a rounded triangular logo with a waveform cutout.
The Help drawer explains the hardware, illustrates the replay testing use case,
and lists the setup steps, including which port to use. The homepage starts on
Bluetooth and uses two tabs to select Bluetooth or USB.
Each tab shows the audio route and its own connect action.
The illustration is one native button, including the visual expand control,
with a 28px icon, 4px padding and 60% opacity at rest. Hovering anywhere on the
illustration or focusing it by keyboard makes the control fully opaque.
The Bluetooth route illustration opens the MicBridge three-step animation on
request. The dialog has an accessible hidden title and a visible close icon.
Its movie background is transparent, projected shadows are disabled, and the top-left brand
is omitted. Play/Pause and the draggable range stay visible without a time
readout. Play once, stop at 30.68 seconds, and show a Replay button at the
movie's top-right; replay starts from zero. The language follows the web app.
Close, Escape (including inside the frame), or backdrop click removes the
frame and returns focus to the expand button. Reopening starts a fresh demo.
Dialog camera targets keep the entire phone, laptop, board and cable inside
the frame during all three steps, including the MacBook camera view. The
29-degree field of view makes devices about 25% larger than the earlier export.
The movie is exported to web/demo as bundled local JavaScript and HTML; the
web build copies these assets to dist/demo. No preview server or CDN is used.
Exported HTML and script URLs carry a content-derived version so an updated
movie does not reuse cached animation code.
Successful connection opens the playlist. The playlist stays open if
the device disconnects. Reconnect from the device button in the banner.
The USB connection and empty playlist screens place a transparent spot
illustration above their primary action; Bluetooth uses the local demo.
The list supports adding files and reordering by keyboard or drag handle. The
current track shows a waveform and a readout of played, loaded and total time
during preload and playback. Stop retains the playlist.

## States

| State | Visible result | Next action | Requests |
|---|---|---|---|
| Initial | Bluetooth route illustration, expand icon and connect action | Expand demo or connect | None |
| Demo dialog playing | Transparent setup animation and Pause/range controls | Pause, seek or close | Load local demo assets |
| Demo dialog paused | Frozen setup frame and Play/range controls | Play, seek or close | None |
| Demo timeline full | Frozen final scene, full range and top-right Replay | Replay, seek or close | None |
| Demo dialog closed | Original illustration, focus on expand | Expand demo or connect | Frame unloaded |
| USB tab selected | USB audio route and connect action | Connect to MicBridge | None |
| Connecting | Selected tab's action indicates progress | Wait or cancel in the browser chooser | Open the selected device and read status |
| Connection failed | Error below the selected tab | Retry or choose another tab | No background reconnect |
| Bundle version loading or unavailable | Firmware version pending or unavailable | Reload if unavailable | Read bundled version metadata |
| Older or unversioned compatible firmware | Device version or unknown, with upgrade icon | Keep using the device or use the flasher on the connection screen | Read firmware revision during connection |
| Firmware major mismatch | Incompatibility message with both versions | Use matching firmware and web app | Close the device connection before sending audio |
| Playlist empty | Centered add button | Add files | Local file selection |
| Preloading | Current waveform and disabled play control | Stop or wait | Audio writes and acknowledged offsets |
| Ready | Three seconds loaded, or the whole shorter clip | Play or reorder | Continue preloading until the device buffer is full or the whole track is loaded |
| Playing or paused | Current waveform and transport controls | Play, pause or stop | Chunks with backpressure |
| Disconnected | Playlist retained and reconnect button shown | Reconnect | Reopen the selected Bluetooth or USB device |
| Help open | Product, replay testing, and setup instructions | Close the drawer | None |
| Ready to flash | Board selector, firmware version, board-specific instructions and flash action | Select a board and open the device picker, or close | None until the user acts |
| Serial unavailable | Web Serial support message in the dialog | Close the dialog | None |
| Serial picker open | Waiting for a port | Select or cancel in the browser | Web Serial permission request |
| Preparing firmware | Loading or connecting status | Wait | Fetch bundled image and detect the board |
| Flashing | Write progress, then verification and restart | Wait | Write and verify flash, then reset |
| Firmware failed | Failure and recovery details in the dialog | Retry or close | None until retry |
| Firmware installed | Completion status in the dialog | Close the dialog and connect to MicBridge | None |

The page never requests browser microphone permission: USB recording belongs to
the target application. Closing the page can stop the audio supply; an underrun
pauses the current track until the selected loading duration has loaded.

## Design state

Audience: the person setting up and checking the MicBridge USB microphone.
Journey: connect to MicBridge, choose an ordered playlist, wait for three seconds
of audio to load or for the whole track if shorter, then monitor the current waveform and USB capture. On recovery,
keep the error and next useful action beside playback status.
Before captures: `build/qa/before-desktop.png`,
`build/qa/before-step2-desktop.png`, `build/qa/before-mobile.png`, and
`build/qa/before-step2-mobile.png`. The original page uses a narrow single column;
its mobile controls wrap and its long instruction paragraph pushes live status
far below the playlist.
Accessibility constraints: WCAG 2.2 AA text and control contrast, visible keyboard
focus, 44px touch controls, logical reading order, system dark mode, and reflow
without horizontal scrolling. No accessibility debt is accepted by this brief.

Demo dialog verification: `build/micbridge-intro/web-dialog/` contains zh/en,
light/dark, desktop 1440px and phone 390px captures. Browser checks cover the
original illustration and ArrowsDiagonal button, same-origin bundled assets,
locale, pause/resume, mouse dragging, keyboard seeking, automatic completion
and replay. Alpha samples verify the background and former wordmark region are
transparent; device bounds are sampled every 0.2 seconds with a 2% frame margin.
The modal fits each viewport, and its frame has no internal scrollbars. Its
hidden title, named controls and 44px targets remain accessible. Escape from
inside the iframe closes the modal, unloads it, and returns focus to expand;
the close button and backdrop also work. Build/type check and 14 web tests pass.
