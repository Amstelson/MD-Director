// Keeps one camera's live picture running over WebRTC and reconnects on its own.
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export function connectVideo(video, negotiate, onStatus) {
  let pc;
  let lastFrame = 0;

  async function connect() {
    pc?.close();
    const current = pc = new RTCPeerConnection();
    current.addTransceiver('video', { direction: 'recvonly' });
    current.ontrack = event => {
      video.srcObject = new MediaStream([event.track]);
      // Ask the browser to show frames at once instead of smoothing them.
      if ('jitterBufferTarget' in event.receiver) event.receiver.jitterBufferTarget = 0;
      video.play().catch(() => {});
    };
    await current.setLocalDescription(await current.createOffer());
    await Promise.race([
      new Promise(resolve => {
        if (current.iceGatheringState === 'complete') return resolve();
        current.addEventListener('icegatheringstatechange', () => current.iceGatheringState === 'complete' && resolve());
      }),
      sleep(1000),
    ]);
    const { sdp } = await negotiate(current.localDescription.sdp);
    await current.setRemoteDescription({ type: 'answer', sdp });
  }

  (async () => {
    while (true) {
      onStatus('Connecting to the picture…');
      try {
        await connect();
        let time = video.currentTime;
        lastFrame = Date.now();
        while (pc.connectionState !== 'failed' && pc.connectionState !== 'closed') {
          await sleep(500);
          if (document.hidden) { lastFrame = Date.now(); continue; } // browsers pause hidden video
          if (video.currentTime !== time) {
            time = video.currentTime;
            lastFrame = Date.now();
            onStatus('');
          } else if (Date.now() - lastFrame > 6000) {
            break;
          }
        }
        onStatus('Picture lost. Reconnecting…');
      } catch (error) {
        onStatus(error.message);
      }
      pc?.close();
      await sleep(2000);
    }
  })();
}

export function grabFrame(video) {
  if (!video.videoWidth) return null;
  const canvas = document.createElement('canvas');
  canvas.width = 480;
  canvas.height = Math.round(480 * video.videoHeight / video.videoWidth);
  canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL('image/jpeg', 0.8);
}
