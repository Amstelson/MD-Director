// Focus peaking: paints sharp edges red on a transparent canvas laid over the video.
// It compares how much the brightness changes over a short and a longer distance. A sharp edge
// changes fully within a pixel or two; a blurred one, however strong, needs more room.
const VERTEX = `
attribute vec2 corner;
varying vec2 uv;
void main() {
  uv = vec2(corner.x, 1.0 - corner.y);
  gl_Position = vec4(corner * 2.0 - 1.0, 0.0, 1.0);
}`;

const FRAGMENT = `
precision highp float;
varying vec2 uv;
uniform sampler2D frame;
uniform vec2 texel;      // one video pixel
uniform float footprint; // video pixels per screen pixel
uniform float threshold;

float luma(vec2 p) { return dot(texture2D(frame, p).rgb, vec3(0.299, 0.587, 0.114)); }

float sharpness(vec2 p) {
  vec2 x = vec2(texel.x, 0.0), y = vec2(0.0, texel.y);
  float left = luma(p - x), right = luma(p + x), up = luma(p - y), down = luma(p + y);
  float near = length(vec2(right - left, down - up));
  float far = length(vec2(luma(p + 3.0 * x) - luma(p - 3.0 * x), luma(p + 3.0 * y) - luma(p - 3.0 * y)));
  // Dark areas have weaker edges, so they need less difference to count.
  float needed = threshold * (0.35 + (left + right + up + down) / 4.0);
  return smoothstep(needed, needed * 1.6, near) * smoothstep(0.55, 0.75, near / max(far, 0.001));
}

void main() {
  // The picture is usually shown smaller than it is; look at all the pixels behind this one.
  vec2 spread = texel * footprint / 3.0;
  float best = 0.0;
  for (int i = -1; i <= 1; i++)
    for (int j = -1; j <= 1; j++)
      best = max(best, sharpness(uv + vec2(float(i), float(j)) * spread));
  gl_FragColor = vec4(best, 0.06 * best, 0.04 * best, best);
}`;

export const SENSITIVITY = { Low: 0.3, Medium: 0.17, High: 0.09 };

export class FocusPeaking {
  constructor(video, canvas) {
    this.video = video;
    this.canvas = canvas;
    this.on = false;
    this.threshold = SENSITIVITY.Medium;
    canvas.addEventListener('webglcontextlost', event => { event.preventDefault(); this.gl = null; });
    canvas.addEventListener('webglcontextrestored', () => { this.#setup(); });
  }

  // Returns false if this browser cannot do it.
  set(on) {
    if (on && !this.gl && !this.#setup()) return false;
    const starting = on && !this.on;
    this.on = on;
    this.canvas.hidden = !on;
    if (starting) {
      this.#draw();
      this.#schedule();
    }
    return true;
  }

  #schedule() {
    if (this.scheduled) return;
    this.scheduled = true;
    const next = () => {
      this.scheduled = false;
      if (!this.on) return;
      this.#draw();
      this.#schedule();
    };
    if (this.video.requestVideoFrameCallback) this.video.requestVideoFrameCallback(next);
    else requestAnimationFrame(next);
  }

  #setup() {
    const gl = this.canvas.getContext('webgl', { antialias: false, depth: false });
    if (!gl || gl.isContextLost()) return false;
    const program = gl.createProgram();
    for (const [type, source] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, FRAGMENT]]) {
      const shader = gl.createShader(type);
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      console.error('Focus peaking:', gl.getProgramInfoLog(program));
      return false;
    }
    gl.useProgram(program);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
    const corner = gl.getAttribLocation(program, 'corner');
    gl.enableVertexAttribArray(corner);
    gl.vertexAttribPointer(corner, 2, gl.FLOAT, false, 0, 0);
    gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
    for (const [name, value] of [['MIN_FILTER', gl.LINEAR], ['MAG_FILTER', gl.LINEAR], ['WRAP_S', gl.CLAMP_TO_EDGE], ['WRAP_T', gl.CLAMP_TO_EDGE]]) {
      gl.texParameteri(gl.TEXTURE_2D, gl[`TEXTURE_${name}`], value);
    }
    this.uniforms = Object.fromEntries(['texel', 'footprint', 'threshold'].map(n => [n, gl.getUniformLocation(program, n)]));
    this.gl = gl;
    return true;
  }

  #draw() {
    const { gl, video, canvas } = this;
    const { videoWidth: width, videoHeight: height } = video;
    if (!gl || !width || video.readyState < 2 || !canvas.clientWidth) return;
    // Draw at the size the picture has on screen, so thin lines stay visible.
    const scale = Math.min(1, devicePixelRatio * Math.min(canvas.clientWidth / width, canvas.clientHeight / height));
    const w = Math.max(1, Math.round(width * scale)), h = Math.max(1, Math.round(height * scale));
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    gl.viewport(0, 0, w, h);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, video);
    gl.uniform2f(this.uniforms.texel, 1 / width, 1 / height);
    gl.uniform1f(this.uniforms.footprint, 1 / scale);
    gl.uniform1f(this.uniforms.threshold, this.threshold);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }
}
