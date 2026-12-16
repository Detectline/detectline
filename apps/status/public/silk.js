// Flowing background in brand colors: the same as the main site's Silk component (apps/web).
// Without WebGL the CSS brand image stays; with reduced motion a single frame is drawn.
const VERTEX = "attribute vec2 p;void main(){gl_Position=vec4(p,0.,1.);}";

const FRAGMENT = `
precision highp float;
uniform vec2 u_res;
uniform float u_time, u_light, u_flute;

float hash(vec2 p){return fract(sin(dot(p,vec2(12.9898,78.233)))*43758.5453);}

void main(){
  vec2 uv = gl_FragCoord.xy / u_res;
  float asp = u_res.x / u_res.y;
  float strip = fract(uv.x * u_flute) - .5;
  vec2 p = vec2((uv.x + strip * .045) * asp, uv.y) * 1.15;
  float t = u_time * .16;
  for (float i = 1.; i < 5.; i++) {
    p.x += .52 / i * sin(i * 1.6 * p.y + t + i * 1.3);
    p.y += .46 / i * cos(i * 1.45 * p.x - t * .8 + i);
  }
  float a = .5 + .5 * sin(p.x * 1.5 + p.y * .9);
  float b = .5 + .5 * cos(p.y * 1.9 - p.x * .7 + 1.2);
  float c = .5 + .5 * sin(p.x * .8 - p.y * 1.7 + t * .6);

  vec3 deep = mix(vec3(.075,.10,.42), vec3(.55,.61,1.), u_light);
  vec3 blue = mix(vec3(.22,.30,.95), vec3(.42,.50,1.), u_light);
  vec3 violet = vec3(.60,.42,1.);
  vec3 orchid = mix(vec3(.86,.48,.85), vec3(.95,.66,.92), u_light);
  vec3 cyan = mix(vec3(.36,.74,1.), vec3(.66,.90,1.), u_light);

  vec3 col = mix(deep, blue, smoothstep(.1, .9, a));
  col = mix(col, violet, smoothstep(.35, .95, b) * .85);
  col = mix(col, orchid, smoothstep(.45, .95, a * b * 1.25));
  col = mix(col, cyan, smoothstep(.5, 1., (1. - a) * c * 1.5) * .85);
  col += smoothstep(.72, 1., b * c) * mix(.28, .36, u_light);
  col *= 1. + strip * .13;
  col += (hash(gl_FragCoord.xy) - .5) * .035;
  gl_FragColor = vec4(col, 1.);
}`;

function silk(canvas) {
  const gl = canvas?.getContext("webgl", { antialias: false, powerPreference: "low-power" });
  if (!gl) return;

  const program = gl.createProgram();
  for (const [type, source] of [
    [gl.VERTEX_SHADER, VERTEX],
    [gl.FRAGMENT_SHADER, FRAGMENT],
  ]) {
    const shader = gl.createShader(type);
    if (!shader) return;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return;
  gl.useProgram(program);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  const position = gl.getAttribLocation(program, "p");
  gl.enableVertexAttribArray(position);
  gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);
  const at = (name) => gl.getUniformLocation(program, name);
  const [res, time, light, flute] = ["u_res", "u_time", "u_light", "u_flute"].map(at);

  const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  let frame = 0;
  let last = 0;
  let seconds = 20;

  const draw = () => {
    gl.uniform2f(res, canvas.width, canvas.height);
    gl.uniform1f(time, seconds);
    gl.uniform1f(light, 0); // the page is always dark
    gl.uniform1f(flute, Math.max(14, Math.round((56 * canvas.clientWidth) / 1440)));
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    canvas.dataset.ready = "";
  };
  const loop = (now) => {
    frame = requestAnimationFrame(loop);
    if (now - last < 33) return;
    seconds += Math.min(0.1, (now - last) / 1000);
    last = now;
    draw();
  };
  const resizer = new ResizeObserver(() => {
    canvas.width = Math.max(1, Math.round(canvas.clientWidth * 0.75));
    canvas.height = Math.max(1, Math.round(canvas.clientHeight * 0.75));
    gl.viewport(0, 0, canvas.width, canvas.height);
    draw();
  });
  const visibility = new IntersectionObserver(([entry]) => {
    cancelAnimationFrame(frame);
    if (entry.isIntersecting && !still) frame = requestAnimationFrame(loop);
  });
  const onLost = () => {
    cancelAnimationFrame(frame);
    delete canvas.dataset.ready;
  };

  resizer.observe(canvas);
  visibility.observe(canvas);
  canvas.addEventListener("webglcontextlost", onLost);
}

silk(document.querySelector(".silk canvas"));
