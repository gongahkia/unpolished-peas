import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {debugFontAssetDiagnostic} from "../src/browser/debug_font.mjs";
import {createBrowserHost, ResourceKind, Status} from "../src/browser/host.mjs";

const debugFontFixture = JSON.parse(readFileSync(new URL("../src/fixtures/text/debug-5x7-v1.json", import.meta.url), "utf8"));
assert.throws(() => createBrowserHost({fontFixture: {...debugFontFixture, glyphs: debugFontFixture.glyphs.slice(1)}}), new RegExp(debugFontAssetDiagnostic));
await assert.rejects(createBrowserHost({fetch: async () => ({ok: false})}).loadDebugFontFixture("missing.json"), new RegExp(debugFontAssetDiagnostic));

class FakeWebGl2 {
  ARRAY_BUFFER = 1;
  DYNAMIC_DRAW = 2;
  STATIC_DRAW = 3;
  TEXTURE_2D = 3;
  TEXTURE_MIN_FILTER = 4;
  TEXTURE_MAG_FILTER = 5;
  TEXTURE_WRAP_S = 6;
  TEXTURE_WRAP_T = 7;
  NEAREST = 8;
  CLAMP_TO_EDGE = 9;
  LINEAR = 10;
  VERTEX_SHADER = 11;
  FRAGMENT_SHADER = 12;
  COMPILE_STATUS = 13;
  LINK_STATUS = 14;
  FLOAT = 15;
  BLEND = 16;
  SRC_ALPHA = 17;
  ONE_MINUS_SRC_ALPHA = 18;
  ONE = 19;
  TRIANGLES = 20;
  COLOR_BUFFER_BIT = 21;
  TEXTURE0 = 22;
  UNPACK_ALIGNMENT = 23;
  RGBA = 24;
  UNSIGNED_BYTE = 25;
  SCISSOR_TEST = 26;
  FRAMEBUFFER = 27;
  COLOR_ATTACHMENT0 = 28;
  FRAMEBUFFER_COMPLETE = 29;
  lost = false;
  drawingBufferReady = false;
  calls = [];
  next = 1;

  createBuffer() { return {kind: "buffer", id: this.next++}; }
  createTexture() { return {kind: "texture", id: this.next++}; }
  createProgram() { return {kind: "program", id: this.next++}; }
  createFramebuffer() { return {kind: "framebuffer", id: this.next++}; }
  createShader() { return {kind: "shader", id: this.next++}; }
  deleteBuffer(value) { this.calls.push(["deleteBuffer", value]); }
  deleteTexture(value) { this.calls.push(["deleteTexture", value]); }
  deleteProgram(value) { this.calls.push(["deleteProgram", value]); }
  deleteFramebuffer(value) { this.calls.push(["deleteFramebuffer", value]); }
  deleteShader(value) { this.calls.push(["deleteShader", value]); }
  bindBuffer(...args) { this.calls.push(["bindBuffer", ...args]); }
  bufferData(...args) { this.calls.push(["bufferData", ...args]); }
  bindTexture(...args) { this.calls.push(["bindTexture", ...args]); }
  texParameteri(...args) { this.calls.push(["texParameteri", ...args]); }
  shaderSource(...args) { this.calls.push(["shaderSource", ...args]); }
  compileShader(...args) { this.calls.push(["compileShader", ...args]); }
  getShaderParameter() { return true; }
  getShaderInfoLog() { return ""; }
  attachShader(...args) { this.calls.push(["attachShader", ...args]); }
  linkProgram(...args) { this.calls.push(["linkProgram", ...args]); }
  getProgramParameter() { return true; }
  getProgramInfoLog() { return ""; }
  useProgram(...args) { this.calls.push(["useProgram", ...args]); }
  enableVertexAttribArray(...args) { this.calls.push(["enableVertexAttribArray", ...args]); }
  vertexAttribPointer(...args) { this.calls.push(["vertexAttribPointer", ...args]); }
  enable(...args) { this.calls.push(["enable", ...args]); }
  blendFuncSeparate(...args) { this.calls.push(["blendFuncSeparate", ...args]); }
  drawArrays(...args) { this.calls.push(["drawArrays", ...args]); }
  clearColor(...args) { this.calls.push(["clearColor", ...args]); }
  clear(...args) { this.calls.push(["clear", ...args]); }
  flush(...args) { this.calls.push(["flush", ...args]); this.drawingBufferReady = true; }
  disable(...args) { this.calls.push(["disable", ...args]); }
  scissor(...args) { this.calls.push(["scissor", ...args]); }
  viewport(...args) { this.calls.push(["viewport", ...args]); }
  pixelStorei(...args) { this.calls.push(["pixelStorei", ...args]); }
  texImage2D(...args) { this.calls.push(["texImage2D", ...args]); }
  texSubImage2D(...args) { this.calls.push(["texSubImage2D", ...args]); }
  bindFramebuffer(...args) { this.calls.push(["bindFramebuffer", ...args]); }
  framebufferTexture2D(...args) { this.calls.push(["framebufferTexture2D", ...args]); }
  checkFramebufferStatus(...args) { this.calls.push(["checkFramebufferStatus", ...args]); return this.FRAMEBUFFER_COMPLETE; }
  activeTexture(...args) { this.calls.push(["activeTexture", ...args]); }
  getUniformLocation() { return 0; }
  uniform1i(...args) { this.calls.push(["uniform1i", ...args]); }
  uniform1f(...args) { this.calls.push(["uniform1f", ...args]); }
  uniform2f(...args) { this.calls.push(["uniform2f", ...args]); }
  uniform4i(...args) { this.calls.push(["uniform4i", ...args]); }
  vertexAttribDivisor(...args) { this.calls.push(["vertexAttribDivisor", ...args]); }
  drawArraysInstanced(...args) { this.calls.push(["drawArraysInstanced", ...args]); }
  isContextLost() { return this.lost; }
}

class FakeCanvas {
  width = 0;
  height = 0;
  listeners = new Map();
  gl = new FakeWebGl2();

  getContext(name) {
    assert.equal(name, "webgl2");
    return this.gl;
  }

  toDataURL() {
    return this.gl.drawingBufferReady ? "data:image/png;base64,AA==" : "data:,";
  }

  addEventListener(name, callback) {
    this.listeners.set(name, callback);
  }

  removeEventListener(name, callback) {
    if (this.listeners.get(name) === callback) this.listeners.delete(name);
  }

  dispatch(name, event = {preventDefault() { this.prevented = true; }}) {
    this.listeners.get(name)?.(event);
    return event;
  }
}

const scheduledFrames = new Map();
let nextFrame = 1;
const canvas = new FakeCanvas();
const documentListeners = new Map();
const documentRef = {
  activeElement: null,
  visibilityState: "visible",
  addEventListener(name, callback) { const callbacks = documentListeners.get(name) ?? new Set(); callbacks.add(callback); documentListeners.set(name, callbacks); },
  removeEventListener(name, callback) { documentListeners.get(name)?.delete(callback); },
};
const host = createBrowserHost({
  canvas,
  fontFixture: debugFontFixture,
  document: documentRef,
  requestAnimationFrame(callback) {
    const token = nextFrame;
    nextFrame += 1;
    scheduledFrames.set(token, callback);
    return token;
  },
  cancelAnimationFrame(token) {
    scheduledFrames.delete(token);
  },
});
assert.equal(host.abiVersion, 6);
const frameTimes = [];
const resizeCalls = [];
const pauses = [];
assert.equal(host.attachRuntime({
  up_browser_frame: (timestamp) => frameTimes.push(timestamp),
  up_browser_resize: (width, height) => resizeCalls.push([width, height]),
  up_browser_set_paused: (value) => pauses.push(value),
}), true);
assert.deepEqual(pauses, [0]);
documentRef.visibilityState = "hidden";
for (const callback of documentListeners.get("visibilitychange")) callback();
documentRef.visibilityState = "visible";
for (const callback of documentListeners.get("visibilitychange")) callback();
assert.deepEqual(pauses, [0, 1, 0]);
const env = host.imports.env;
assert.deepEqual(Object.keys(env).sort(), [
  "up_host_audio_state", "up_host_audio_submit", "up_host_cancel_frame", "up_host_diagnostic_emit",
  "up_host_gl_context_create", "up_host_gl_context_destroy", "up_host_gl_context_lost", "up_host_gl_resource_create", "up_host_gl_resource_destroy",
  "up_host_gl_clear", "up_host_gl_draw_rect", "up_host_gl_draw_line", "up_host_gl_draw_circle", "up_host_gl_draw_triangle", "up_host_gl_present",
  "up_host_gl_surface_draw", "up_host_gl_texture_upload", "up_host_gl_canvas_upload", "up_host_gl_draw_particles", "up_host_gl_material_begin", "up_host_gl_material_bind_texture", "up_host_gl_material_bind_uniform", "up_host_gl_material_draw", "up_host_gl_draw_sprite", "up_host_gl_flush_sprites", "up_host_gl_draw_text",
  "up_host_gl_push_clip", "up_host_gl_pop_clip", "up_host_gl_push_blend", "up_host_gl_pop_blend", "up_host_gl_set_camera",
  "up_host_input_poll", "up_host_input_read", "up_host_schedule_frame",
  "up_host_storage_read", "up_host_storage_remove", "up_host_storage_write", "up_host_teardown", "memory",
].sort());
assert.equal(env.up_host_gl_context_create(320, 180), Status.ok);
assert.equal(canvas.width, 320);
assert.equal(canvas.height, 180);
assert.deepEqual(host.lifecycle(), {phase: "active", generation: 0, recoveries: 0, scheduledFrames: 0});
const firstFrame = env.up_host_schedule_frame();
const firstCallback = scheduledFrames.get(firstFrame);
scheduledFrames.delete(firstFrame);
firstCallback(12.5);
assert.deepEqual(frameTimes, [12.5]);
const cancelledFrame = env.up_host_schedule_frame();
env.up_host_cancel_frame(cancelledFrame);
assert.equal(scheduledFrames.has(cancelledFrame), false);
assert.equal(env.up_host_gl_clear(0xff000000), Status.ok);
assert.equal(env.up_host_gl_draw_rect(1, 2, 3, 4, 0xff0000ff), Status.ok);
assert.equal(env.up_host_gl_draw_line(0, 0, 4, 3, 0xff0000ff), Status.ok);
assert.equal(env.up_host_gl_draw_circle(16, 16, 4, 0xff0000ff), Status.ok);
assert.equal(env.up_host_gl_draw_triangle(1, 1, 4, 1, 2, 3, 0xff0000ff), Status.ok);
assert.deepEqual(canvas.gl.calls.filter(([name]) => name === "drawArrays").map(([, , , count]) => count), [6, 6, 96, 3]);
assert.equal(env.up_host_gl_push_clip(8, 4, 16, 12), Status.ok);
assert.equal(env.up_host_gl_push_clip(12, 8, 16, 12), Status.ok);
assert.equal(env.up_host_gl_push_blend(1), Status.ok);
assert.equal(env.up_host_gl_draw_rect(0, 0, 32, 32, 0xffffffff), Status.ok);
assert.ok(canvas.gl.calls.some(([name, x, y, width, height]) => name === "scissor" && x === 12 && y === 164 && width === 12 && height === 8));
assert.ok(canvas.gl.calls.some(([name, , destination]) => name === "blendFuncSeparate" && destination === canvas.gl.ONE));
assert.equal(env.up_host_gl_pop_blend(), Status.ok);
assert.equal(env.up_host_gl_pop_clip(), Status.ok);
assert.equal(env.up_host_gl_pop_clip(), Status.ok);
assert.equal(env.up_host_gl_set_camera(1, 0, 0, 2, 0, 0, 0, 64, 32), Status.ok);
assert.equal(env.up_host_gl_draw_rect(0, 0, 1, 1, 0xffffffff), Status.ok);
const cameraVertices = canvas.gl.calls.filter(([name]) => name === "bufferData").at(-1)[2];
assert.ok(Math.abs(cameraVertices[0] + 0.8) < 0.0001);
assert.ok(Math.abs(cameraVertices[1] - (1 - 32 / 180)) < 0.0001);
assert.equal(env.up_host_gl_set_camera(0, 0, 0, 0, 0, 0, 0, 0, 0), Status.ok);
assert.deepEqual(host.framebufferToCanvas(500, 400, 1000, 800, 2), {x: 160, y: 90});
assert.equal(host.framebufferToCanvas(10, 10, 1000, 800, 2), null);
assert.equal(env.up_host_gl_present(0), Status.ok);
function assertFramebufferOrientation() {
  const vertices = canvas.gl.calls.filter(([name]) => name === "bufferData").at(-1)[2];
  for (let offset = 0; offset < vertices.length; offset += 8) {
    const y = vertices[offset + 1];
    const v = vertices[offset + 3];
    assert.equal(v, (y + 1) / 2, "framebuffer top and bottom must stay upright");
  }
}
assertFramebufferOrientation();
assert.ok(canvas.gl.calls.some(([name]) => name === "flush"));

const buffer = env.up_host_gl_resource_create(ResourceKind.buffer, 64);
const texture = env.up_host_gl_resource_create(ResourceKind.texture, 0);
const program = env.up_host_gl_resource_create(ResourceKind.program, 0);
const framebuffer = env.up_host_gl_resource_create(ResourceKind.framebuffer, 0);
assert.deepEqual([buffer, texture, program, framebuffer], [1, 2, 3, 4]);
assert.equal(host.resourceCount(), 4);
assert.ok(canvas.gl.calls.some(([name, , bytes]) => name === "bufferData" && bytes === 64));
new Uint8Array(host.memory.buffer, 32, 16).fill(255);
assert.equal(env.up_host_gl_texture_upload(texture, 2, 2, 32, 16, 1), Status.ok);
assert.equal(env.up_host_gl_surface_draw(texture, 3, 4, 7, 9, 0xff80ffff, 0), Status.ok);
assert.ok(canvas.gl.calls.some(([name, , x, y, width, height]) => name === "uniform4i" && x === 3 && y === 4 && width === 7 && height === 9));
assert.ok(canvas.gl.calls.some(([name, , source]) => name === "shaderSource" && source.includes("texelFetch")));
assert.equal(env.up_host_gl_surface_draw(texture, 0, 0, 65536, 1, 0xffffffff, 0), Status.invalidArgument);
assert.equal(env.up_host_gl_surface_draw(texture, 0, 0, 1, 1, 0xffffffff, 2), Status.invalidArgument);
const beforeSprites = canvas.gl.calls.filter(([name]) => name === "drawArrays").length;
assert.equal(env.up_host_gl_draw_sprite(texture, 0, 0, 1, 1, 4, 5, 8, 9, 0xffffffff, 1), Status.ok);
assert.equal(env.up_host_gl_draw_sprite(texture, 1, 1, 1, 1, 12, 5, 8, 9, 0xffffffff, 1), Status.ok);
assert.equal(env.up_host_gl_flush_sprites(), Status.ok);
assert.deepEqual(canvas.gl.calls.filter(([name]) => name === "drawArrays").slice(beforeSprites).map(([, , , count]) => count), [12]);
new Uint8Array(host.memory.buffer, 0, 5).set([65, 10, 0xc0, 0x80, 66]);
const beforeText = canvas.gl.calls.filter(([name]) => name === "drawArrays").length;
assert.equal(env.up_host_gl_draw_text(0, 5, 20, 20, 0xffffffff), Status.ok);
assert.equal(env.up_host_gl_flush_sprites(), Status.ok);
assert.deepEqual(canvas.gl.calls.filter(([name]) => name === "drawArrays").slice(beforeText).map(([, , , count]) => count), [18]);
new Uint8Array(host.memory.buffer, 32, 16)[0] = 37;
assert.equal(env.up_host_gl_texture_upload(texture, 2, 2, 32, 16, 0), Status.ok);
assert.equal(canvas.gl.calls.filter(([name]) => name === "texImage2D").length, 4);
assert.equal(canvas.gl.calls.filter(([name]) => name === "texSubImage2D").length, 1);
// Recovery owns a copy of the latest upload, independent of later Wasm writes.
new Uint8Array(host.memory.buffer, 32, 16)[0] = 99;
new Float32Array(host.memory.buffer, 96, 7).set([24, 16, 8, 1, .5, .25, 1]);
assert.equal(env.up_host_gl_draw_particles(96, 1, 1), Status.ok);
assert.deepEqual(canvas.gl.calls.filter(([name]) => name === "drawArraysInstanced").at(-1), ["drawArraysInstanced", canvas.gl.TRIANGLES, 0, 6, 1]);
assert.ok(canvas.gl.calls.some(([name, source, destination]) => name === "blendFuncSeparate" && source === canvas.gl.SRC_ALPHA && destination === canvas.gl.ONE));

const materialVertex = `#version 300 es
layout(location = 0) in vec2 position;
layout(location = 1) in vec2 uv;
layout(location = 2) in vec4 tint;
out vec2 out_uv;
out vec4 out_tint;
void main() { gl_Position = vec4(position, 0.0, 1.0); out_uv = uv; out_tint = tint; }`;
const materialFragment = `#version 300 es
precision mediump float;
uniform sampler2D source;
in vec2 out_uv;
in vec4 out_tint;
out vec4 fragment_color;
void main() { fragment_color = texture(source, out_uv) * out_tint; }`;
const materialWgsl = "@vertex fn main() {}";
const postWgsl = "@fragment fn main() {}";
const encoder = new TextEncoder();
function writeText(offset, value) { const bytes = encoder.encode(value); new Uint8Array(host.memory.buffer, offset, bytes.byteLength).set(bytes); return bytes.byteLength; }
const vertexLength = writeText(512, materialVertex);
const fragmentLength = writeText(2048, materialFragment);
const wgslVertexLength = writeText(4096, materialWgsl);
const wgslFragmentLength = writeText(4608, postWgsl);
new Uint8Array(host.memory.buffer, 8192, 16).fill(255);
const sourceNameLength = writeText(9000, "source");
const beforeMaterials = canvas.gl.calls.filter(([name]) => name === "drawArrays").length;
assert.equal(env.up_host_gl_material_begin(91, 1, 0, 512, vertexLength, 2048, fragmentLength, 4096, wgslVertexLength, 4608, wgslFragmentLength), Status.ok);
assert.equal(env.up_host_gl_material_bind_texture(9000, sourceNameLength, 2, 2, 8192, 16), Status.ok);
assert.equal(env.up_host_gl_material_draw(8, 8, 16, 16, 0xffffffff), Status.ok);
assert.equal(env.up_host_gl_material_begin(92, 1, 1, 512, vertexLength, 2048, fragmentLength, 4096, wgslVertexLength, 4608, wgslFragmentLength), Status.ok);
assert.equal(env.up_host_gl_material_draw(0, 0, 320, 180, 0xffffffff), Status.ok);
assertFramebufferOrientation();
assert.deepEqual(canvas.gl.calls.filter(([name]) => name === "drawArrays").slice(beforeMaterials).map(([, , , count]) => count), [6, 6]);
assert.ok(canvas.gl.calls.some(([name, , source]) => name === "shaderSource" && source === materialFragment));

// A compositor can discard the default WebGL buffer between presentation and
// a screenshot request. Capture must restore the retained frame first.
canvas.gl.drawingBufferReady = false;
assert.equal(canvas.toDataURL(), "data:,");
assert.equal(host.captureFrame(), "data:image/png;base64,AA==");
assert.equal(host.artifacts().find(({name}) => name === "screenshot.png").data, "data:image/png;base64,AA==");

const lost = canvas.dispatch("webglcontextlost");
assert.equal(lost.prevented, true);
assert.equal(env.up_host_gl_context_lost(), 1);
assert.equal(host.captureFrame(), null);
assert.equal(host.resourceCount(), 4);
assert.equal(env.up_host_gl_resource_create(ResourceKind.buffer, 1), 0);
canvas.dispatch("webglcontextrestored");
assert.equal(env.up_host_gl_context_lost(), 0);
assert.deepEqual(host.lifecycle(), {phase: "recovered", generation: 1, recoveries: 1, scheduledFrames: 1});
assert.deepEqual(resizeCalls, [[320, 180]]);
assert.equal(canvas.gl.calls.filter(([name]) => name === "texImage2D").length, 9);
assert.equal(canvas.gl.calls.filter(([name]) => name === "texSubImage2D").length, 1);
assert.equal(canvas.gl.calls.filter(call => call[0] === "texImage2D" && call[4] === 2 && call[5] === 2).at(-1).at(-1)[0], 37);
env.up_host_gl_resource_destroy(ResourceKind.texture, texture);
assert.equal(host.resourceCount(), 3);
assert.ok(canvas.gl.calls.some(([name]) => name === "deleteTexture"));
new Uint8Array(host.memory.buffer, 64, 16).fill(255);
assert.equal(env.up_host_gl_canvas_upload(2, 2, 64, 16), Status.ok);
assert.equal(env.up_host_gl_canvas_upload(2, 2, 64, 15), Status.invalidArgument);
assert.equal(env.up_host_gl_present(0), Status.ok);
assert.ok(canvas.gl.calls.some(([name]) => name === "drawArrays"));
env.up_host_teardown();
assert.equal(canvas.listeners.size, 0);
assert.equal(scheduledFrames.size, 0);

// Browsers can lose a live WebGL context when its drawing buffer is reset.
// Repeating initialization at the same size must leave that buffer intact.
const stableCanvas = new FakeCanvas();
let liveContext = false;
let stableWidth = 320;
let stableHeight = 180;
Object.defineProperties(stableCanvas, {
  width: {
    get: () => stableWidth,
    set(value) { if (liveContext && value === stableWidth) stableCanvas.gl.lost = true; stableWidth = value; },
  },
  height: {
    get: () => stableHeight,
    set(value) { if (liveContext && value === stableHeight) stableCanvas.gl.lost = true; stableHeight = value; },
  },
});
stableCanvas.getContext = () => { liveContext = true; return stableCanvas.gl; };
const stableHost = createBrowserHost({canvas: stableCanvas, fontFixture: debugFontFixture});
assert.equal(stableHost.imports.env.up_host_gl_context_create(320, 180), Status.ok);
assert.equal(stableHost.imports.env.up_host_gl_context_create(320, 180), Status.ok);
assert.equal(stableHost.imports.env.up_host_gl_context_lost(), 0);
stableHost.imports.env.up_host_teardown();

const safariCanvas = new FakeCanvas();
const safariGl = safariCanvas.gl;
const bottomUpPixels = [0, 0, 255, 255, 255, 0, 0, 255];
Object.assign(safariGl, {
  drawingBufferWidth: 1,
  drawingBufferHeight: 2,
  READ_FRAMEBUFFER: 30,
  READ_FRAMEBUFFER_BINDING: 31,
  getParameter: () => null,
  readPixels: (_x, _y, _width, _height, _format, _type, pixels) => pixels.set(bottomUpPixels),
});
safariCanvas.toDataURL = () => { throw new Error("WebGL canvas encoding is unavailable"); };
const screenshotCanvas = {
  getContext: () => ({
    createImageData: () => ({data: new Uint8ClampedArray(8)}),
    putImageData: (image) => assert.deepEqual([...image.data], [255, 0, 0, 255, 0, 0, 255, 255]),
  }),
  toDataURL: () => "data:image/png;base64,AA==",
};
const safariHost = createBrowserHost({
  canvas: safariCanvas,
  document: {createElement: () => screenshotCanvas},
  navigator: {userAgent: "Version/26.0 Safari/605.1.15"},
  fontFixture: debugFontFixture,
});
assert.equal(safariHost.imports.env.up_host_gl_context_create(1, 2), Status.ok);
assert.equal(safariHost.captureFrame(), "data:image/png;base64,AA==");
safariHost.imports.env.up_host_teardown();

// Console adapters commonly stringify arguments (including our real-browser
// instrumentation). Structured fields must not make the default sink throw.
const consoleLines = [];
const stringifyingConsole = Object.fromEntries(["info", "warn", "error"].map((level) => [level, (...args) => consoleLines.push(args.map(String).join(" "))]));
const failedCanvas = new FakeCanvas();
failedCanvas.gl.getShaderParameter = () => false;
failedCanvas.gl.getShaderInfoLog = () => "original shader failure";
const loggedHost = createBrowserHost({canvas: failedCanvas, fontFixture: debugFontFixture, logging: {level: "debug", sessionId: 7}, console: stringifyingConsole});
assert.equal(loggedHost.imports.env.up_host_gl_context_create(4, 4), Status.ok);
assert.notEqual(loggedHost.imports.env.up_host_gl_draw_rect(0, 0, 2, 2, 0xffffffff), Status.ok);
const loggedFiles = Object.fromEntries(loggedHost.artifacts().map(({name, data}) => [name, data]));
assert.ok(consoleLines.some((line) => line.includes("original shader failure")));
assert.equal(JSON.parse(loggedFiles["logging.json"]).events.sink_errors, 0);
assert.ok(loggedFiles["events.jsonl"].includes("original shader failure"));
loggedHost.imports.env.up_host_gl_context_destroy();
