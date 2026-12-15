// Runs go2rtc, which passes the cameras' H.264 streams to browsers over WebRTC without re-encoding.
import { spawn } from 'node:child_process';

export function startVideo(cameras) {
  const apiPort = Number(process.env.GO2RTC_API_PORT ?? 1984);
  const rtcPort = Number(process.env.WEBRTC_PORT ?? 8555);
  const config = {
    api: { listen: `127.0.0.1:${apiPort}` },
    rtsp: { listen: '' },
    webrtc: { listen: `:${rtcPort}`, ice_servers: [] },
    streams: Object.fromEntries(cameras.map(c => [c.id, c.video ?? `rtsp://${c.host}/live/av0`])),
  };
  let child;
  let stopped = false;

  const run = () => {
    child = spawn(process.env.GO2RTC_PATH ?? 'go2rtc', ['-config', JSON.stringify(config)], { stdio: 'inherit' });
    let restarting = false;
    const restart = reason => {
      if (stopped || restarting) return;
      restarting = true;
      console.error(`go2rtc stopped (${reason}), restarting`);
      setTimeout(run, 3000);
    };
    child.on('error', error => restart(error.message));
    child.on('exit', code => restart(`exit code ${code}`));
  };
  run();

  return {
    async answer(id, sdp) {
      let response;
      try {
        response = await fetch(`http://127.0.0.1:${apiPort}/api/webrtc?src=${encodeURIComponent(id)}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/sdp' },
          body: String(sdp),
          signal: AbortSignal.timeout(10000),
        });
      } catch {
        throw Object.assign(new Error('Video service is not responding'), { status: 503 });
      }
      const text = await response.text();
      if (!response.ok) throw Object.assign(new Error(`No video: ${text.trim().slice(0, 200)}`), { status: 502 });
      return { sdp: text };
    },
    stop() {
      stopped = true;
      child?.kill();
    },
  };
}
