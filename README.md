# MD Director

One screen to see and control the cinema's PTZ cameras: live picture, pan/tilt, zoom, focus,
focus peaking, zebra, presets with pictures, and exposure and colour settings. Works with mouse, touch and keyboard.

Built for and tested with two RGBlink PTZ cameras. Others may work if they support VISCA over
TCP (port 1259) and H.264 video over RTSP.

## Install on a Synology NAS

You need **Container Manager** (DSM 7.2 or later) and a NAS on the same network as the cameras.

1. In File Station, create a folder such as `docker/md-director` and copy this project into it.
2. Make sure `data/cameras.json` is there. If not, copy `config/cameras.example.json` to
   `data/cameras.json` and fill in the cameras' addresses.
3. In Container Manager, open **Project** and choose **Create**. Pick the folder as the path and use
   the existing `docker-compose.yml`. Then build and start it.
4. Open `http://<address of the NAS>:8420`.

If the Synology firewall is on, allow ports **8420 (TCP)** and **8555 (TCP and UDP)** from your
local network only.

To update, replace the project files but keep the `data` folder, then build the project again.

To use it like an app, open the page in Edge or Chrome and choose
**Apps > Install this site as an app** or **Create shortcut > Open as window**.

## Settings: `data/cameras.json`

| Field | Meaning |
|---|---|
| `id` | Short fixed name (a-z, 0-9, -). Presets belong to this id, so do not change it later. |
| `name` | The name on screen. |
| `host` | The camera's address. |
| `port` | Optional. Control port, 1259 by default. |
| `video` | Optional. Video address, `rtsp://<host>/live/av0` by default. |

Restart the project after changing it.

Presets are in `data/presets.json` and their pictures in `data/thumbnails`. Back up the `data`
folder to keep them. They are separate from the presets stored in the cameras, which the app never
overwrites.

## Security

The app has no login, and neither do the cameras' control and video ports: anyone on the same
network can use them. Keep both off the guest Wi-Fi, and never forward these ports to the internet.

## Development

Needs Node.js 22 or later and [go2rtc](https://github.com/AlexxIT/go2rtc). There are no npm packages to install.

```
GO2RTC_PATH=/path/to/go2rtc npm start
npm test
```

- `server/visca.js`: camera connection and message queue
- `server/camera.js`: movement, focus, settings and going to a preset
- `server/presets.js`: preset storage
- `server/video.js`: runs go2rtc for live video
- `public/`: the web page (`assist.js` draws the focus peaking and zebra)
