"use client";

/**
 * Flowing, ribbed-glass textured background (WebGL). palette: "brand" navy-blue brand tones, "holo"
 * the holographic background behind the logo (royal blue, lilac, pink; iridescent mint/cyan lines
 * and white highlights at band edges).
 * Pauses off screen; draws a single frame with reduced motion. Without WebGL the brand image from the CSS stays.
 * staticImage: the canvas is never set up, only the fallback image (static background) shows.
 */
import { useEffect, useRef } from "react";

const VERTEX = "attribute vec2 p;void main(){gl_Position=vec4(p,0.,1.);}";

const FRAGMENT = `
precision highp float;
uniform vec2 u_res;
uniform float u_time, u_light, u_flute, u_fade, u_holo;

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

  vec3 deep = mix(vec3(.01,.015,.06), vec3(.55,.61,1.), u_light);
  vec3 blue = mix(vec3(.12,.22,.85), vec3(.42,.50,1.), u_light);
  vec3 violet = mix(vec3(.18,.30,.95), vec3(.60,.42,1.), u_light);
  vec3 orchid = mix(vec3(.30,.55,1.), vec3(.95,.66,.92), u_light);
  vec3 cyan = mix(vec3(.45,.80,1.), vec3(.66,.90,1.), u_light);

  vec3 col = mix(deep, blue, smoothstep(.1, .9, a));
  col = mix(col, violet, smoothstep(.35, .95, b) * .85);
  col = mix(col, orchid, smoothstep(.45, .95, a * b * 1.25));
  col = mix(col, cyan, smoothstep(.5, 1., (1. - a) * c * 1.5) * .85);
  col += smoothstep(.72, 1., b * c) * mix(.28, .36, u_light);
  col *= 1. + strip * .13;

  if (u_holo > .5) {
    vec3 royal = vec3(.10,.14,.52);
    vec3 blue = vec3(.24,.36,.92);
    vec3 peri = vec3(.66,.70,1.);
    vec3 lilac = vec3(.80,.72,1.);
    vec3 pink = vec3(.96,.70,.93);
    vec3 mint = vec3(.72,1.,.96);
    col = mix(royal, blue, smoothstep(.05, .75, a));
    col = mix(col, peri, smoothstep(.3, .9, b) * .9);
    col = mix(col, lilac, smoothstep(.35, .95, a * b * 1.5) * .85);
    col = mix(col, pink, smoothstep(.4, .95, (1. - a) * b * 2.) * .85);
    // A thin iridescent edge at band transitions: pink-mint-blue order
    float edge = abs(b - .5);
    col = mix(col, mint, smoothstep(.06, .0, abs(edge - .3)) * .7);
    col = mix(col, pink, smoothstep(.05, .0, abs(edge - .36)) * .5);
    col += smoothstep(.7, 1., b * c) * .45;
    col *= 1. + strip * .13;
  }
  col += (hash(gl_FragCoord.xy) - .5) * .035;

  // Fading toward the edges happens here in the shader (not a CSS mask): Chrome sometimes skipped
  // the mask on a constantly changing WebGL canvas because of the backdrop-filter above it (demo box,
  // menu), and the navy parts that should fade showed for a frame.
  // y runs top to bottom (like a CSS gradient); values match the old masks in scenes.css
  float y = 1. - uv.y;
  float m = 1.;
  if (u_fade > 2.5) {
    // closing: linear-gradient(transparent, #000 60%)
    m = clamp(y / .6, 0., 1.);
  } else if (u_fade > 1.5) {
    // hero, phone/tablet: linear-gradient(transparent 26%, #000 48%, #000 82%, transparent)
    m = clamp((y - .26) / .22, 0., 1.) * clamp((1. - y) / .18, 0., 1.);
  } else if (u_fade > .5) {
    // hero, wide screen: radial-gradient(75% 62% at 88% 42%, #000 35%, transparent 100%)
    // intersected with linear-gradient(#000 72%, transparent)
    float d = length(vec2((uv.x - .88) / .75, (y - .42) / .62));
    m = (1. - clamp((d - .35) / .65, 0., 1.)) * (1. - clamp((y - .72) / .28, 0., 1.));
  }
  gl_FragColor = vec4(col * m, m);
}`;

/** Edge fade: hero, closing, or none (fully filled background). */
type Fade = "hero" | "closing";

export function Silk({
  className = "",
  flutes = 56,
  fade,
  palette = "brand",
  staticImage = false,
}: {
  className?: string;
  flutes?: number;
  fade?: Fade;
  palette?: "brand" | "holo";
  staticImage?: boolean;
}) {
  const ref = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    if (staticImage) return;
    const canvas = ref.current;
    const gl = canvas?.getContext("webgl", { antialias: false, powerPreference: "low-power" });
    if (!canvas || !gl) return;

    // Program and buffer: rebuilt when the context is lost and restored (webglcontextrestored)
    let uniforms: (WebGLUniformLocation | null)[] = [];
    const setup = (): boolean => {
      const program = gl.createProgram();
      for (const [type, source] of [
        [gl.VERTEX_SHADER, VERTEX],
        [gl.FRAGMENT_SHADER, FRAGMENT],
      ] as const) {
        const shader = gl.createShader(type);
        if (!shader) return false;
        gl.shaderSource(shader, source);
        gl.compileShader(shader);
        gl.attachShader(program, shader);
      }
      gl.linkProgram(program);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return false;
      gl.useProgram(program);
      gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
      const position = gl.getAttribLocation(program, "p");
      gl.enableVertexAttribArray(position);
      gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);
      uniforms = ["u_res", "u_time", "u_light", "u_flute", "u_fade", "u_holo"].map((n) =>
        gl.getUniformLocation(program, n),
      );
      return true;
    };
    if (!setup()) return;

    const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const wide = window.matchMedia("(min-width: 1024px)");
    const fadeMode = () => (fade === "closing" ? 3 : fade === "hero" ? (wide.matches ? 1 : 2) : 0);
    let frame = 0;
    let last = 0;
    let seconds = 20;
    let lost = false;
    let onScreen = true;

    const draw = () => {
      // Drawing on a lost context leaves an empty (transparent) frame: not marked ready, the image behind stays
      if (lost || gl.isContextLost()) return;
      const [res, time, light, flute, fadeAt, holo] = uniforms;
      gl.uniform2f(res!, canvas.width, canvas.height);
      gl.uniform1f(time!, seconds);
      gl.uniform1f(light!, document.documentElement.dataset.theme === "dark" ? 0 : 1);
      gl.uniform1f(flute!, Math.max(14, Math.round((flutes * canvas.clientWidth) / 1440)));
      gl.uniform1f(fadeAt!, fadeMode());
      gl.uniform1f(holo!, palette === "holo" ? 1 : 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      canvas.dataset.ready = "";
    };
    const loop = (now: number) => {
      frame = requestAnimationFrame(loop);
      if (now - last < 33) return;
      seconds += Math.min(0.1, (now - last) / 1000);
      last = now;
      draw();
    };
    const start = () => {
      cancelAnimationFrame(frame);
      if (onScreen && !still && !lost) frame = requestAnimationFrame(loop);
    };
    const resizer = new ResizeObserver(() => {
      canvas.width = Math.max(1, Math.round(canvas.clientWidth * 0.75));
      canvas.height = Math.max(1, Math.round(canvas.clientHeight * 0.75));
      gl.viewport(0, 0, canvas.width, canvas.height);
      draw();
    });
    const visibility = new IntersectionObserver(([entry]) => {
      onScreen = Boolean(entry?.isIntersecting);
      start();
    });
    const theme = new MutationObserver(draw);
    // The browser may drop the context because of GPU memory or the context limit. preventDefault lets
    // it come back; meanwhile the canvas is hidden and the static image behind shows
    const onLost = (e: Event) => {
      e.preventDefault();
      lost = true;
      cancelAnimationFrame(frame);
      delete canvas.dataset.ready;
    };
    const onRestored = () => {
      lost = false;
      if (!setup()) return;
      gl.viewport(0, 0, canvas.width, canvas.height);
      draw();
      start();
    };

    resizer.observe(canvas);
    visibility.observe(canvas);
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    canvas.addEventListener("webglcontextlost", onLost);
    canvas.addEventListener("webglcontextrestored", onRestored);
    return () => {
      cancelAnimationFrame(frame);
      resizer.disconnect();
      visibility.disconnect();
      theme.disconnect();
      canvas.removeEventListener("webglcontextlost", onLost);
      canvas.removeEventListener("webglcontextrestored", onRestored);
      // Release the context when leaving the page: when contexts piled up across navigations the browser
      // (limit of 16 in Chrome) could drop the oldest, i.e. the currently visible background
      gl.getExtension("WEBGL_lose_context")?.loseContext();
    };
  }, [flutes, fade, palette, staticImage]);

  return (
    <div className={`silk ${className}`} data-fade={fade} aria-hidden>
      {!staticImage && <canvas ref={ref} />}
    </div>
  );
}
